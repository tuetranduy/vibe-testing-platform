import { RunOptionsSchema, SuggestionSetDraftSchema, type SuggestionSetDraft } from "@platform/contracts";
import { createRealStages, withAutonomousDiscovery, type StageContext } from "@platform/testing-engine";
import { Registry } from "prom-client";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiscoveryDeps, createEngines, createRecoveryScout, type EngineConfig } from "./engine";
import { createWorkerMetrics } from "./metrics";

vi.mock("@platform/testing-engine", async (original) => {
  const actual = await original<typeof import("@platform/testing-engine")>();
  return { ...actual, createRealStages: vi.fn(actual.createRealStages) };
});

const fixtureUrl = "http://127.0.0.1:4599/";
const draft = SuggestionSetDraftSchema.parse({ pages: [{ url: fixtureUrl, title: "Fixture", status: "READ" }], suggestions: [{
  id: "S-1", title: "Open the catalog", requirement: "A visitor can open the catalog.", why: "Seen.",
  needs: { secrets: [], testData: [] }, destructive: false,
}] });
const survey = async (): Promise<SuggestionSetDraft> => draft;
const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return logger; } } as never;

function context(): StageContext {
  return {
    runId: "run_engine", tenantId: "t_default",
    request: {
      targetUrl: fixtureUrl, environment: "staging", requirement: "", browser: "chromium", testData: {}, secretNames: [],
      options: RunOptionsSchema.parse({ autonomousDiscovery: true }),
    },
    deadlineAt: new Date(Date.now() + 180_000), now: () => new Date(),
    signal: new AbortController().signal,
    budgetSignal: (ms: number) => AbortSignal.timeout(ms),
    boundary: async () => {}, redact: (value: unknown) => value, publish: vi.fn(async () => {}),
    budgets: { explorationMs: 1, rerunMs: 1 }, secrets: { names: [], get: () => undefined }, addCleanup: () => {}, llm: null,
  } as StageContext;
}

const metricValue = async (registry: Registry, name: string) => (await registry.getSingleMetric(name)?.get())?.values ?? [];

describe("the worker's Browser Use wiring", () => {
  it("records an admitted run as BLOCKED / not_configured on a worker without a transport, without a duration", async () => {
    const registry = new Registry();
    const metrics = createWorkerMetrics(registry);
    // Admission (the non-secret fixture URL) without any transport: the API could admit, this worker cannot run it.
    const deps = createDiscoveryDeps({ BROWSER_USE_DISCOVERY_FIXTURE_URL: fixtureUrl, DEFAULT_TENANT_ID: "t_default" }, { logger, metrics });
    expect(deps.port).toBeUndefined();
    const ctx = context();
    await expect(withAutonomousDiscovery(survey, deps)(ctx)).resolves.toBe(draft);
    expect(vi.mocked(ctx.publish).mock.calls.map(([event]) => event.type)).toEqual(["discovery.failed"]);
    expect(await metricValue(registry, "discovery_jobs_total")).toEqual([
      expect.objectContaining({ value: 1, labels: { status: "BLOCKED", reason: "not_configured" } }),
    ]);
    // Only attempted jobs are timed: the histogram stays empty.
    const durations = (await metricValue(registry, "discovery_duration_seconds")) as { metricName?: string; value: number }[];
    expect(durations.find((sample) => sample.metricName === "discovery_duration_seconds_count")?.value).toBe(0);
  });

  it("closes admission without the tenant flag, even with a transport configured", async () => {
    const registry = new Registry();
    const metrics = createWorkerMetrics(registry);
    const redis = { get: vi.fn(async () => null), eval: vi.fn(async () => 1) };
    const deps = createDiscoveryDeps({
      BROWSER_USE_DISCOVERY_FIXTURE_URL: fixtureUrl, DEFAULT_TENANT_ID: "t_default",
      BROWSER_USE_DISCOVERY_SERVICE_URL: "http://127.0.0.1:4600", BROWSER_USE_DISCOVERY_SERVICE_TOKEN: "x".repeat(32),
    }, { logger, metrics, discoveryRollout: redis });
    expect(deps.port).toBeDefined();
    const ctx = context();
    await withAutonomousDiscovery(survey, deps)(ctx);
    expect(redis.eval).not.toHaveBeenCalled(); // a disabled tenant spends no quota
    expect(await metricValue(registry, "discovery_jobs_total")).toEqual([
      expect.objectContaining({ labels: { status: "BLOCKED", reason: "tenant_disabled" } }),
    ]);
  });

  it("counts an exhausted tenant quota as BUSY, which the failure alert excludes", async () => {
    const registry = new Registry();
    const metrics = createWorkerMetrics(registry);
    const redis = { get: vi.fn(async () => "1"), eval: vi.fn(async () => 99) };
    const deps = createDiscoveryDeps({
      BROWSER_USE_DISCOVERY_FIXTURE_URL: fixtureUrl, DEFAULT_TENANT_ID: "t_default",
      BROWSER_USE_DISCOVERY_SERVICE_URL: "http://127.0.0.1:4600", BROWSER_USE_DISCOVERY_SERVICE_TOKEN: "x".repeat(32),
      BROWSER_USE_DISCOVERY_TENANT_HOURLY_LIMIT: 20,
    }, { logger, metrics, discoveryRollout: redis });
    await withAutonomousDiscovery(survey, deps)(context());
    expect(await metricValue(registry, "discovery_jobs_total")).toEqual([
      expect.objectContaining({ labels: { status: "BUSY", reason: "tenant_quota" } }),
    ]);
  });

  it("records the agent container's peak memory and counts in-flight calls only while a job runs", async () => {
    const registry = new Registry();
    const metrics = createWorkerMetrics(registry);
    const redis = { get: vi.fn(async () => "1"), eval: vi.fn(async () => 1) };
    const deps = createDiscoveryDeps({
      BROWSER_USE_DISCOVERY_FIXTURE_URL: fixtureUrl, DEFAULT_TENANT_ID: "t_default",
      BROWSER_USE_DISCOVERY_SERVICE_URL: "http://127.0.0.1:4600", BROWSER_USE_DISCOVERY_SERVICE_TOKEN: "x".repeat(32),
    }, { logger, metrics, discoveryRollout: redis });
    const active = async () => (await metricValue(registry, "discovery_active_jobs"))[0]?.value;
    let during: number | undefined;
    vi.stubGlobal("fetch", vi.fn(async () => {
      during = await active();
      return Response.json({ jobId: "run_engine", agentSteps: 2, result: {
        schemaVersion: "discovery.v1", runId: "run_engine", status: "PARTIAL", reason: "no_valid_candidates", candidates: [],
        statistics: { agentSteps: 2, modelRequests: 2, durationMs: 4000, inputTokens: 0, outputTokens: 0, modelCostUsd: 0, protocolViolations: 0, peakMemoryBytes: 600 * 1024 ** 2,
          blockedDestinations: 5, blockedByReason: { not_allowlisted: 2, connect_denied: 3 } },
      } }, { status: 202 });
    }));
    try {
      await withAutonomousDiscovery(survey, deps)(context());
    } finally {
      vi.unstubAllGlobals();
    }
    expect(during).toBe(1);
    expect(await active()).toBe(0);
    const memory = (await metricValue(registry, "discovery_worker_memory_bytes")) as { metricName?: string; value: number; labels: { le?: number | string } }[];
    expect(memory.find((sample) => sample.metricName === "discovery_worker_memory_bytes_count")?.value).toBe(1);
    expect(memory.find((sample) => sample.metricName === "discovery_worker_memory_bytes_bucket" && sample.labels.le === 768 * 1024 ** 2)?.value).toBe(1);
    expect(memory.find((sample) => sample.metricName === "discovery_worker_memory_bytes_bucket" && sample.labels.le === 512 * 1024 ** 2)?.value).toBe(0);
    expect(await metricValue(registry, "discovery_blocked_destinations_total")).toEqual([
      expect.objectContaining({ value: 2, labels: { reason: "not_allowlisted" } }),
      expect.objectContaining({ value: 3, labels: { reason: "connect_denied" } }),
    ]);
  });
});

describe("the worker's recovery scout wiring", () => {
  const transport = { BROWSER_USE_DISCOVERY_SERVICE_URL: "http://127.0.0.1:4600", BROWSER_USE_DISCOVERY_SERVICE_TOKEN: "x".repeat(32) };
  const config: EngineConfig = { BROWSER_USE_RECOVERY: "on", BROWSER_USE_DISCOVERY_FIXTURE_URL: fixtureUrl, DEFAULT_TENANT_ID: "t_default", ...transport };
  const live: EngineConfig = { BROWSER_USE_DISCOVERY_VERIFIED_SITES: "on", BROWSER_USE_DISCOVERY_LIVE_INTERACTION: "on" };
  const at = (targetUrl: string): StageContext => {
    const ctx = context();
    return { ...ctx, request: { ...ctx.request, targetUrl } };
  };
  /** A Redis that counts attempts, grants slots (unless `slots` is 0) and holds one tenant's recovery flag. */
  const fakeRedis = (opts: { flags?: string[]; slots?: number } = {}) => {
    const counters = new Map<string, number>();
    const evals: string[] = [];
    return {
      counters, evals,
      get: vi.fn(async (key: string) => (opts.flags?.includes(key) ? "1" : null)),
      eval: vi.fn(async (script: string, _n: number, key: string) => {
        if (script.includes("'INCR'")) { counters.set(key, (counters.get(key) ?? 0) + 1); return counters.get(key); }
        if (script.includes("'DECR'")) { counters.set(key, (counters.get(key) ?? 0) - 1); return counters.get(key); }
        evals.push(script.includes("'ZADD'") ? "admit" : "release");
        return script.includes("'ZADD'") ? opts.slots ?? 1 : 1;
      }),
    };
  };
  const wire = (cfg: EngineConfig, deps: Record<string, unknown> = {}) => createRecoveryScout(cfg, { logger, ...deps } as never);
  const input = {
    schemaVersion: "recovery.v1" as const, runId: "run_engine-r1", startUrl: fixtureUrl, session: { cookies: [], origins: [] }, goal: "Buy a grill from the shop.",
    done: [], failed: { description: "Click 'Continue'", error: "Not found" }, remaining: [], values: [],
  };
  const result = {
    schemaVersion: "recovery.v1", runId: input.runId, status: "COMPLETED", reason: "ok", route: { outcome: "not_found", steps: [], reason: "no_route" },
    statistics: { agentSteps: 2, modelRequests: 2, durationMs: 4000, inputTokens: 1, outputTokens: 1, modelCostUsd: 0.5, protocolViolations: 0 },
  };
  afterEach(() => void vi.unstubAllGlobals());

  it("recoveryScout is wired only with BROWSER_USE_RECOVERY=on and a transport", () => {
    expect(wire(config)(context())).toMatchObject({ allowanceSeconds: 180, live: false, reachable: true });
    expect(wire({ ...config, BROWSER_USE_RECOVERY_SECONDS: 60 })(context())?.allowanceSeconds).toBe(60);
    expect(wire({ ...config, BROWSER_USE_RECOVERY: "off" })(context())).toBeNull();
    expect(wire({ ...config, BROWSER_USE_RECOVERY: undefined })(context())).toBeNull();
    // The engines hand it to the explore stage.
    for (const [cfg, wired] of [[config, true], [{ ...config, BROWSER_USE_RECOVERY: "off" as const }, false]] as const) {
      createEngines(cfg, { db: {} as never, storage: {} as never, logger });
      const { exploration } = vi.mocked(createRealStages).mock.lastCall![0] as { exploration: { recoveryScout(ctx: StageContext): unknown } };
      expect(exploration.recoveryScout(context()) !== null).toBe(wired);
    }
  });

  it("BROWSER_USE_RECOVERY=on without a transport stops the worker at start-up", () => {
    const none = { ...config, BROWSER_USE_DISCOVERY_SERVICE_URL: undefined, BROWSER_USE_DISCOVERY_SERVICE_TOKEN: undefined };
    const start = (cfg: EngineConfig) => () => createEngines(cfg, { db: {} as never, storage: {} as never, logger });
    expect(start(none)).toThrow(/BROWSER_USE_RECOVERY=on needs BROWSER_USE_DISCOVERY_LAUNCHER or BROWSER_USE_DISCOVERY_SERVICE_URL/);
    expect(start({ ...none, BROWSER_USE_RECOVERY: "off" })).not.toThrow();
    expect(start({ ...none, BROWSER_USE_DISCOVERY_LAUNCHER: "/opt/launcher" })).not.toThrow();
  });

  it("quotaOk shares the tenant hourly counter with discovery", async () => {
    const redis = fakeRedis();
    const cfg = { ...config, BROWSER_USE_DISCOVERY_TENANT_HOURLY_LIMIT: 2 };
    const scout = wire(cfg, { discoveryRollout: redis })(context())!;
    const discovery = createDiscoveryDeps(cfg, { logger, discoveryRollout: redis as never });
    expect(await discovery.reserve!("t_default")).toBe(true);
    expect(await scout.quotaOk()).toBe(true);
    expect(await scout.quotaOk()).toBe(false);
    expect(await discovery.reserve!("t_default")).toBe(false);
    expect([...redis.counters.keys()]).toEqual([expect.stringMatching(/^browser-use:attempts:t_default:/)]);
    // Without Redis there is no flag and no quota: closed.
    expect(await wire(cfg)(context())!.quotaOk()).toBe(false);
    expect(await wire(cfg)(context())!.enabled()).toBe(false);
  });

  it("the recovery deps return null for a tenant whose flag is off, including verified-site runs", async () => {
    // The flag is read inside the executor (`enabled`), which then starts no scout and publishes nothing.
    const discoveryOnly = fakeRedis({ flags: ["browser-use:enabled:t_default"] });
    for (const ctx of [context(), at("https://shop.example.com/")]) {
      expect(await wire({ ...config, ...live }, { discoveryRollout: discoveryOnly })(ctx)!.enabled()).toBe(false);
    }
    const on = fakeRedis({ flags: ["browser-use:recovery:t_default"] });
    expect(await wire({ ...config, ...live }, { discoveryRollout: on })(at("https://shop.example.com/"))!.enabled()).toBe(true);
    expect(await wire({ ...config, ...live }, { discoveryRollout: on })({ ...context(), tenantId: "t_other" })!.enabled()).toBe(false);
  });

  it("live is true only when verified sites and live interaction are both on and the target is https", () => {
    const of = (cfg: EngineConfig, url: string) => {
      const { live, reachable } = wire({ ...config, ...cfg })(at(url))!;
      return { live, reachable };
    };
    const no = { live: false, reachable: false };
    expect(of(live, "https://shop.example.com/cart?id=1")).toEqual({ live: true, reachable: true });
    expect(of({ BROWSER_USE_DISCOVERY_VERIFIED_SITES: "on" }, "https://shop.example.com/")).toEqual(no);
    expect(of({ BROWSER_USE_DISCOVERY_LIVE_INTERACTION: "on" }, "https://shop.example.com/")).toEqual(no);
    expect(of(live, "http://shop.example.com/")).toEqual(no);
    expect(of(live, `${fixtureUrl}catalog`)).toEqual({ live: false, reachable: true });
    expect(of({}, "http://127.0.0.1:4600/")).toEqual(no);
    // Only public sites on the default port (spec 4.1): anything else is skipped as unsupported_target.
    for (const url of ["https://shop.example.com:8443/", "https://10.0.0.5/", "https://[::1]/", "https://localhost/", "https://staging/", "https://shop.internal/", "https://shop.local/"]) {
      expect(of(live, url), url).toEqual(no);
    }
  });

  it("model() is the run's own model, or null for the job service's", async () => {
    const model = { provider: "anthropic", model: "claude-test", apiKey: "sk-test-12345678" };
    const discoveryModel = vi.fn(async () => model);
    expect(await wire(config, { discoveryModel })(context())!.model()).toEqual(model);
    expect(discoveryModel).toHaveBeenCalledWith("t_default", context().request);
    expect(await wire(config)(context())!.model()).toBeNull();
    const failing = wire(config, { discoveryModel: async () => { throw new Error("no key"); } })(context())!;
    await expect(failing.model()).rejects.toThrow("no key"); // the executor reports it
  });

  it("counts scouts by outcome and in flight, and holds a broker slot like discovery's jobs", async () => {
    const registry = new Registry();
    const redis = fakeRedis();
    const scout = wire(config, { metrics: createWorkerMetrics(registry), discoveryRollout: redis })(context())!;
    const active = async () => (await metricValue(registry, "recovery_active_jobs"))[0]?.value;
    let during: number | undefined;
    vi.stubGlobal("fetch", vi.fn(async () => {
      during = await active();
      return Response.json({ jobId: input.runId, agentSteps: 2, result }, { status: 202 });
    }));
    const signal = AbortSignal.timeout(5000);
    await expect(scout.port.scout(input, { signal })).resolves.toEqual(result);
    expect([during, await active()]).toEqual([1, 0]);
    expect(redis.evals).toEqual(["admit", "release"]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429 })));
    await expect(scout.port.scout(input, { signal })).rejects.toMatchObject({ failure: "busy" });
    expect(await metricValue(registry, "recovery_jobs_total")).toEqual([
      expect.objectContaining({ value: 1, labels: { status: "COMPLETED", reason: "ok" } }),
      expect.objectContaining({ value: 1, labels: { status: "BUSY", reason: "broker_busy" } }),
    ]);
    expect((await metricValue(registry, "recovery_model_cost_usd_total"))[0]?.value).toBe(0.5);
    expect((await metricValue(registry, "discovery_jobs_total"))).toEqual([]);
  });

  it("without a free broker slot the scout is busy, sends nothing and gets its attempt back", async () => {
    const redis = fakeRedis({ slots: 0 });
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const scout = wire(config, { discoveryRollout: redis })(context())!;
    expect(await scout.quotaOk()).toBe(true);
    await expect(scout.port.scout(input, { signal: AbortSignal.timeout(5000) })).rejects.toMatchObject({ name: "DiscoveryPortError", failure: "busy" });
    expect(fetch).not.toHaveBeenCalled();
    expect([...redis.counters.values()]).toEqual([0]);
  });

  it("launcher diagnostics of a scout job are logged under its run", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "recovery-launcher-test-"));
    try {
      const file = path.join(dir, "launcher");
      const line = JSON.stringify({ event: "recovery.summary", runId: input.runId, cookiesSent: 1 });
      writeFileSync(file, `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on("end",()=>{process.stderr.write(${JSON.stringify(`${line}\n`)});process.stdout.write(${JSON.stringify(JSON.stringify(result))});});\n`, { mode: 0o700 });
      const info = vi.fn();
      const scout = createRecoveryScout(
        { ...config, BROWSER_USE_DISCOVERY_SERVICE_URL: undefined, BROWSER_USE_DISCOVERY_SERVICE_TOKEN: undefined, BROWSER_USE_DISCOVERY_LAUNCHER: file },
        { logger: { info } as never, discoveryRollout: fakeRedis() as never },
      )(context())!;
      await scout.port.scout(input, { signal: AbortSignal.timeout(5000) });
      // run_logs keeps only lines whose runId is a stored run: the job's own id would be dropped.
      expect(info).toHaveBeenCalledWith({ runId: "run_engine", source: "browser_use", diagnostic: JSON.parse(line) }, "recovery.summary");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
