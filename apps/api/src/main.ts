import { createLogger, createRunLogSink, discoveryAdmission, loadEnvOrExit, redisTlsOptions, resolveEnvLlmChoice } from "@platform/config";
import { RunLogRepository, createDb, ensureTenant, runMigrations } from "@platform/db";
import { DEFAULT_REAPER_CONFIG, RunEventHub, createRevisionQueue, createRunQueue, createScheduleSync, startReaper } from "@platform/event-bus";
import { defaultResolver } from "@platform/security";
import { createArtifactStorage } from "@platform/storage";
import { Redis } from "ioredis";
import { buildApp } from "./app";
import type { ApiDeps } from "./deps";
import { createApiMetrics } from "./metrics";
import { createCancelSignal } from "./services/cancel-signal";
import { startScheduleWorker } from "./services/schedule-worker";
import { UserService, redisLoginThrottle } from "./services/user-service";
import { redisTokenThrottle } from "./auth/principal";

const env = loadEnvOrExit();
// Stdout JSON lines, and every run's lines in run_logs too (admin run logs) once the database is up.
let runLogRepo: RunLogRepository | null = null;
let runLogDropped: ((reason: string, n: number) => void) | null = null;
let lastRunLogError = 0;
const runLogSink = createRunLogSink({
  component: "api",
  maxLinesPerRun: env.RUN_LOG_MAX_LINES,
  write: async (lines) => {
    if (runLogRepo) await runLogRepo.appendMany(lines);
  },
  onDrop: (reason, n) => runLogDropped?.(reason, n),
  onWriteError: (err) => {
    if (Date.now() - lastRunLogError < 60_000) return;
    lastRunLogError = Date.now();
    log.warn({ err }, "run log lines could not be stored; they are on stdout only");
  },
});
const log = createLogger({ component: "api", level: env.LOG_LEVEL, sink: runLogSink.accept });

async function retry(fn: () => Promise<void>, what: string, attempts = 30): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts) throw err;
      log.warn({ err, attempt: i, attempts }, `${what} not ready`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

const handle = createDb(env.DATABASE_URL);
if (process.env.RUN_MIGRATIONS_ON_START !== "false") await runMigrations(handle.db);
await ensureTenant(handle.db, env.DEFAULT_TENANT_ID);
runLogRepo = new RunLogRepository(handle.db);

const tls = redisTlsOptions(env);
const redis = new Redis(env.REDIS_URL, { ...tls, maxRetriesPerRequest: 3 });

if (env.BOOTSTRAP_ADMIN_EMAIL && env.BOOTSTRAP_ADMIN_PASSWORD) {
  const created = await new UserService({ db: handle.db, config: { auth: { sessionTtlHours: env.SESSION_TTL_HOURS } } }).bootstrapAdmin(
    env.DEFAULT_TENANT_ID,
    env.BOOTSTRAP_ADMIN_EMAIL,
    env.BOOTSTRAP_ADMIN_PASSWORD,
  );
  if (created) log.info({ tenantId: env.DEFAULT_TENANT_ID }, "bootstrap administrator created");
}
const subscriber = new Redis(env.REDIS_URL, { ...tls, maxRetriesPerRequest: null });
const queueConnection = new Redis(env.REDIS_URL, { ...tls, maxRetriesPerRequest: null });
const queue = createRunQueue(queueConnection);
const revisions = createRevisionQueue(queueConnection);
const schedules = createScheduleSync(queueConnection);

const storage = createArtifactStorage(env);
await retry(() => storage.ensureReady(), "artifact storage");

const metrics = createApiMetrics({ queue });
runLogDropped = (reason, n) => metrics.runLogDropped.inc({ reason }, n);

const deps: ApiDeps = {
  config: {
    apiToken: env.API_TOKEN,
    defaultTenantId: env.DEFAULT_TENANT_ID,
    maxActiveRunsPerTenant: env.MAX_ACTIVE_RUNS_PER_TENANT,
    privateAllowlist: env.TARGET_PRIVATE_ALLOWLIST,
    discovery: discoveryAdmission(env),
    verifiedDiscoverySites: env.BROWSER_USE_DISCOVERY_VERIFIED_SITES === "on" && Boolean(env.BROWSER_USE_DISCOVERY_FIXTURE_URL),
    recoveryAvailable: env.BROWSER_USE_RECOVERY === "on",
    liveDiscoveryInteraction: env.BROWSER_USE_DISCOVERY_VERIFIED_SITES === "on" && env.BROWSER_USE_DISCOVERY_LIVE_INTERACTION === "on" &&
      Boolean(env.BROWSER_USE_DISCOVERY_FIXTURE_URL),
    secretsKey: env.secretsKey,
    artifactUrlTtlSeconds: 300,
    sseHeartbeatMs: 20_000,
    llm: {
      envChoice: resolveEnvLlmChoice(env),
      envKeys: {
        anthropic: Boolean(env.ANTHROPIC_API_KEY?.trim()),
        gemini: Boolean(env.GEMINI_API_KEY?.trim()),
        deepseek: Boolean(env.DEEPSEEK_API_KEY?.trim()),
      },
      fakeAllowed: env.NODE_ENV !== "production",
    },
    auth: { sessionTtlHours: env.SESSION_TTL_HOURS },
    scheduleMinIntervalMinutes: env.SCHEDULE_MIN_INTERVAL_MINUTES,
    runLogRetentionDays: env.RUN_LOG_RETENTION_DAYS,
  },
  logger: log,
  schedules,
  loginThrottle: redisLoginThrottle(redis),
  tokenThrottle: redisTokenThrottle(redis),
  db: handle.db,
  redis,
  assistanceRedis: redis,
  discoveryRollout: redis,
  hub: new RunEventHub(subscriber),
  queue,
  revisions,
  storage,
  cancelSignal: createCancelSignal(redis),
  resolve: defaultResolver,
  metrics,
};

const app = await buildApp(
  deps,
  { logger: { level: env.LOG_LEVEL, redact: ["req.headers.authorization", "req.headers.cookie", 'req.headers["x-session-token"]', 'req.headers["x-api-token"]'] } },
);

// The reaper runs here as well as in the workers (one of them per tick), so a run whose only worker
// crashed is still ended ERRORED / WORKER_LOST while no worker is up (Section 6: within 2 minutes).
const reaper = await startReaper(
  {
    config: { ...DEFAULT_REAPER_CONFIG, confirmationTtlHours: env.CONFIRMATION_TTL_HOURS },
    db: handle.db,
    redis,
    queue,
    logger: log,
    metrics,
  },
  { connection: queueConnection },
);

// Suite schedules (V1.2 F3) fire here, so a firing creates its suite run like the endpoint does; every API
// process consumes the queue and BullMQ gives each firing to one of them.
const scheduleWorker = await startScheduleWorker(deps, { connection: queueConnection, logger: log });

const shutdown = async () => {
  await app.close();
  await scheduleWorker.close();
  await schedules.close();
  await reaper.close();
  await queue.close();
  await revisions.close();
  redis.disconnect();
  subscriber.disconnect();
  queueConnection.disconnect();
  await runLogSink.close();
  await handle.close();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

await app.listen({ port: env.API_PORT, host: "0.0.0.0" });
