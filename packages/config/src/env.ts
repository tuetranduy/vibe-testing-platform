import os from "node:os";
import path from "node:path";
import { DEFAULT_RECOVERY_SECONDS, DiscoveryFixtureUrlSchema, MAX_DISCOVERY_SECONDS } from "@platform/contracts";
import { z } from "zod";

const intWithDefault = (def: number, min = 1, max = 1_000_000) =>
  z.coerce.number().int().min(min).max(max).default(def);

/** An optional variable that is unset when empty: compose passes an unset `${VAR:-}` as "" (Ruling R54). */
const emptyAsUnset = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === "" ? undefined : v), schema.optional());

const LLM_PROVIDERS = ["fake", "anthropic", "gemini", "deepseek", "openai"] as const;

/** The model used when LLM_MODEL is unset: Gemini's for gemini, DeepSeek's for deepseek, otherwise Claude's (the fake engine ignores it). */
export function defaultLlmModel(provider: (typeof LLM_PROVIDERS)[number]): string {
  if (provider === "gemini") return "gemini-3.8-flash";
  if (provider === "deepseek") return "deepseek-flash";
  return "claude-sonnet-5";
}

/** The LLM settings: part of the full environment, and all that `loadLiveLlmEnv` reads. */
const LlmFields = z.object({
  LLM_PROVIDER: z.enum(LLM_PROVIDERS),
  /** Model id for the configured provider (see @platform/llm pricing for known ids); unset: `defaultLlmModel`. */
  LLM_MODEL: emptyAsUnset(z.string().min(1)),
  ANTHROPIC_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  /** Reasoning level of the environment's model choice, any provider (ahead of GEMINI_THINKING_LEVEL); unset: the model's default. */
  LLM_REASONING: emptyAsUnset(z.enum(["minimal", "low", "medium", "high"])),
  /** Gemini's thinking level (thinking tokens count against a call's output limit); unset: the model's default. */
  GEMINI_THINKING_LEVEL: emptyAsUnset(z.enum(["minimal", "low", "medium", "high"])),
  DEEPSEEK_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  /**
   * A model of any real provider to send a run's requests to once its own model gives up (2026-11-19, LlmClient
   * `fallback`); unset: none. Used only when its provider has a key (saved in Settings or here).
   */
  LLM_FALLBACK_MODEL: emptyAsUnset(z.string().min(1)),
});
type LlmFields = z.output<typeof LlmFields>;

const PROVIDER_KEYS = {
  fake: null,
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  openai: "OPENAI_API_KEY",
} as const;
/** The keys a run may use from the environment: its provider comes from its model choice, so any of them. */
const MODEL_PROVIDER_KEYS = ["ANTHROPIC_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY"] as const;
/** Model ids of each real provider: another's (e.g. a leftover LLM_MODEL) would fail at the first call. */
const MODEL_PREFIXES = { anthropic: "claude-", gemini: "gemini-", deepseek: "deepseek-" } as const;

/** The real provider a model id belongs to, by its prefix; null for an id of no known provider. */
export function providerOfModel(model: string): keyof typeof MODEL_PREFIXES | null {
  const found = Object.entries(MODEL_PREFIXES).find(([, prefix]) => model.startsWith(prefix));
  return found ? (found[0] as keyof typeof MODEL_PREFIXES) : null;
}

/**
 * Provider keys are optional (Settings may hold them), but a key that is set must be usable as an HTTP
 * header value (the runtime's error for an invalid one quotes it, so it is checked here, where the message
 * never includes values). LLM_MODEL must be the provider's own. openai still needs its key (and is then
 * refused by resolveEnvLlmChoice: not built in V1).
 */
function checkLlmSettings(env: LlmFields, ctx: z.core.$RefinementCtx<LlmFields>): void {
  for (const keyVar of MODEL_PROVIDER_KEYS) {
    const key = env[keyVar];
    if (key && !/^[\x21-\x7e]+$/.test(key.trim())) {
      ctx.addIssue({ code: "custom", path: [keyVar], message: "must be one line of printable ASCII without spaces" });
    }
  }
  if (env.LLM_FALLBACK_MODEL && !providerOfModel(env.LLM_FALLBACK_MODEL)) {
    ctx.addIssue({ code: "custom", path: ["LLM_FALLBACK_MODEL"], message: `${env.LLM_FALLBACK_MODEL} is not a model of a supported provider (claude-…, gemini-…, deepseek-…)` });
  }
  if (env.LLM_PROVIDER === "openai") {
    if (!env.OPENAI_API_KEY) ctx.addIssue({ code: "custom", path: ["OPENAI_API_KEY"], message: "is required when LLM_PROVIDER=openai" });
    return;
  }
  if (env.LLM_PROVIDER === "fake") return;
  if (Object.entries(MODEL_PREFIXES).some(([p, prefix]) => p !== env.LLM_PROVIDER && env.LLM_MODEL?.startsWith(prefix))) {
    ctx.addIssue({
      code: "custom",
      path: ["LLM_MODEL"],
      message: `${env.LLM_MODEL} is not a ${env.LLM_PROVIDER} model (leave LLM_MODEL empty for ${defaultLlmModel(env.LLM_PROVIDER)})`,
    });
  }
}

const withDefaultModel = <T extends LlmFields>(env: T) => ({ ...env, LLM_MODEL: env.LLM_MODEL ?? defaultLlmModel(env.LLM_PROVIDER) });

/** An absolute directory other than the filesystem root (it is created, and runs below it are deleted). */
const absoluteDir = z
  .string()
  .min(1)
  .refine((v) => path.isAbsolute(v) && path.resolve(v) !== path.parse(path.resolve(v)).root, "must be an absolute directory (not /)");

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]),
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.string().min(1),
    /**
     * The CA that signed a self-hosted Redis's TLS certificate (rediss:// with a self-signed certificate): PEM, or
     * the PEM base64-encoded on one line. Unset: the system CAs (a managed Redis) or no TLS (redis://).
     */
    REDIS_TLS_CA: emptyAsUnset(z.string()),
    ARTIFACT_STORAGE_TYPE: z.enum(["local", "s3"]),
    ARTIFACT_BUCKET: z.string().min(1),
    ARTIFACT_LOCAL_DIR: z.string().default("./.artifacts"),
    S3_ENDPOINT: z.string().optional(),
    /**
     * Endpoint that signed artifact URLs are presigned against, when S3_ENDPOINT isn't reachable
     * from the browser (compose: S3_ENDPOINT=http://s3:9000, S3_PUBLIC_ENDPOINT=http://localhost:9000).
     */
    S3_PUBLIC_ENDPOINT: emptyAsUnset(
      z.string().refine((v) => /^https?:\/\/[^/\s]+/i.test(v) && URL.canParse(v), "must be an http(s) URL"),
    ),
    S3_REGION: z.string().default("us-east-1"),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_FORCE_PATH_STYLE: z
      .enum(["true", "false"])
      .default("true")
      .transform((v) => v === "true"),
    ...LlmFields.shape,
    BROWSER_MODE: z.literal("local"),
    API_TOKEN: z.string().min(16, "API_TOKEN must be at least 16 characters"),
    DEFAULT_TENANT_ID: z.string().min(1),
    SECRETS_ENCRYPTION_KEY: z.string().min(1),
    MAX_ACTIVE_RUNS_PER_TENANT: intWithDefault(3),
    CONFIRMATION_TTL_HOURS: intWithDefault(24),
    /** A web session's fixed lifetime (V1.1 F1). */
    SESSION_TTL_HOURS: intWithDefault(12, 1, 24 * 30),
    /** The first administrator, created at API start while the tenant has no user (both or neither). */
    BOOTSTRAP_ADMIN_EMAIL: emptyAsUnset(z.string().trim().min(3).max(254)),
    BOOTSTRAP_ADMIN_PASSWORD: emptyAsUnset(z.string().min(10, "must be at least 10 characters").max(200)),
    ANALYSIS_TIMEOUT_SECONDS: intWithDefault(120),
    /** A blank requirement's survey (explore the site, suggest tests): its hard deadline. Page loading stops at 60 % of it. */
    SURVEY_TIMEOUT_SECONDS: intWithDefault(180),
    /**
     * The disposable fixture pilot. API admission is non-secret: the fixture URL and the tenant allowlist. Only the
     * worker sets a transport (the launcher path, or the job service URL with its signing token).
     */
    BROWSER_USE_DISCOVERY_LAUNCHER: emptyAsUnset(z.string().refine(path.isAbsolute, "must be an absolute executable path")),
    BROWSER_USE_DISCOVERY_FIXTURE_URL: emptyAsUnset(DiscoveryFixtureUrlSchema),
    BROWSER_USE_DISCOVERY_VERIFIED_SITES: emptyAsUnset(z.enum(["on", "off"])),
    /**
     * Live interaction on public HTTPS sites: the broker's agent works on the real site through its job's
     * inspecting egress proxy, including form submissions. Needs VERIFIED_SITES.
     */
    BROWSER_USE_DISCOVERY_LIVE_INTERACTION: emptyAsUnset(z.enum(["on", "off"])),
    BROWSER_USE_DISCOVERY_SERVICE_URL: emptyAsUnset(z.url().transform((url) => new URL(url)).refine(
      (url) => url.href === `${url.origin}/` && (url.protocol === "https:" ||
        // Loopback, or a single-label service name on a private container network (no dots: never a public host).
        (url.protocol === "http:" && (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
          /^[a-z][a-z0-9-]{0,62}$/.test(url.hostname)))),
      "must be an HTTPS origin, a local HTTP origin or an HTTP container service name",
    ).transform((url) => url.origin)),
    BROWSER_USE_DISCOVERY_SERVICE_TOKEN: emptyAsUnset(z.string().min(32)),
    BROWSER_USE_DISCOVERY_TENANTS: emptyAsUnset(z.string().transform((value) => value.split(",").map((id) => id.trim()).filter(Boolean))),
    /** Browser Use attempts per tenant per hour (worker): the single-job broker stays available to other tenants. */
    BROWSER_USE_DISCOVERY_TENANT_HOURLY_LIMIT: intWithDefault(20, 1, 1000),
    /**
     * Production only: the operator's explicit opt-in to the disposable fixture pilot. Without it, production refuses
     * every Browser Use variable. The pilot stays fixture-only (an exact HTTP fixture URL, a network-less agent).
     */
    BROWSER_USE_DISCOVERY_PRODUCTION: emptyAsUnset(z.literal("fixture-pilot")),
    /** The broker's total job slots, shared fairly across tenants and worker replicas (worker). */
    BROWSER_USE_DISCOVERY_CAPACITY: intWithDefault(1, 1, 16),
    /** The recovery scout (worker): Browser Use looks for a way past a stuck step, for tenants whose own flag is on. */
    BROWSER_USE_RECOVERY: emptyAsUnset(z.enum(["on", "off"])),
    /** The most one scout may take. */
    BROWSER_USE_RECOVERY_SECONDS: intWithDefault(DEFAULT_RECOVERY_SECONDS, 10, MAX_DISCOVERY_SECONDS),
    WORKER_CONCURRENCY: intWithDefault(2),
    /** A suite schedule's least time between two runs (V1.2 F3). */
    SCHEDULE_MIN_INTERVAL_MINUTES: intWithDefault(15, 1, 24 * 60),
    ARTIFACT_RETENTION_DAYS: intWithDefault(30),
    SECRET_ARTIFACT_RETENTION_DAYS: intWithDefault(7),
    /** Admin run logs: how long run log lines and model-call prompts/responses are kept. */
    RUN_LOG_RETENTION_DAYS: intWithDefault(14),
    /** Admin run logs: lines kept per run per process; past it only warn and above. */
    RUN_LOG_MAX_LINES: intWithDefault(20000),
    API_PORT: intWithDefault(3001, 1, 65535),
    /** The worker's Prometheus endpoint (`GET /metrics`); 0 disables it. */
    WORKER_METRICS_PORT: intWithDefault(9464, 0, 65535),
    API_URL: z.string().default("http://localhost:3001"),
    LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
    /**
     * Playwright rerun (Ruling R32): per-run workspaces are `<dir>/<runId>/`, deleted and recreated
     * for each rerun and removed after its evidence is uploaded. `/work/runs` in the Docker image.
     */
    RUNNER_WORKSPACE_DIR: absoluteDir.default(path.join(os.tmpdir(), "platform-runs")),
    /**
     * The `node_modules` directory that holds `@playwright/test` (the runner image's pre-installed
     * one); each workspace's `node_modules` links to it. Default: resolved at runtime from the
     * worker's own `@playwright/test` install.
     */
    RUNNER_NODE_MODULES_DIR: absoluteDir.optional(),
    /**
     * The runner service (KI-029): reruns run in the runner container (`http://runner:3100` in compose), which
     * shares RUNNER_WORKSPACE_DIR with the worker and has no route to the database, Redis or storage. Unset:
     * the worker runs the Playwright CLI as a child process of its own.
     */
    RUNNER_URL: z.string().url().optional(),
    /** Shared by the worker and the runner service; at least 16 characters. Required with RUNNER_URL. */
    RUNNER_TOKEN: z.string().min(16).optional(),
    TARGET_PRIVATE_ALLOWLIST: z
      .string()
      .optional()
      .transform((v) =>
        (v ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
  })
  .superRefine((env, ctx) => {
    const discoveryTransport = env.BROWSER_USE_DISCOVERY_LAUNCHER || env.BROWSER_USE_DISCOVERY_SERVICE_URL;
    if (env.NODE_ENV === "production" && env.BROWSER_USE_DISCOVERY_PRODUCTION !== "fixture-pilot") {
      // Name each variable that is set: without the explicit opt-in the pilot is for development and test only.
      for (const name of [
        "BROWSER_USE_DISCOVERY_FIXTURE_URL", "BROWSER_USE_DISCOVERY_TENANTS", "BROWSER_USE_DISCOVERY_LAUNCHER",
        "BROWSER_USE_DISCOVERY_SERVICE_URL", "BROWSER_USE_DISCOVERY_SERVICE_TOKEN",
      ] as const) {
        if (env[name] !== undefined) {
          ctx.addIssue({
            code: "custom", path: [name],
            message: "the disposable Browser Use discovery pilot needs BROWSER_USE_DISCOVERY_PRODUCTION=fixture-pilot in production",
          });
        }
      }
      if (env.BROWSER_USE_DISCOVERY_VERIFIED_SITES === "on") {
        ctx.addIssue({ code: "custom", path: ["BROWSER_USE_DISCOVERY_VERIFIED_SITES"],
          message: "verified discovery requires the isolated Browser Use broker in production" });
      }
      if (env.BROWSER_USE_DISCOVERY_LIVE_INTERACTION === "on") {
        ctx.addIssue({ code: "custom", path: ["BROWSER_USE_DISCOVERY_LIVE_INTERACTION"],
          message: "live interaction requires the isolated Browser Use broker in production" });
      }
    }
    if (env.BROWSER_USE_DISCOVERY_LIVE_INTERACTION === "on" && env.BROWSER_USE_DISCOVERY_VERIFIED_SITES !== "on") {
      ctx.addIssue({ code: "custom", path: ["BROWSER_USE_DISCOVERY_LIVE_INTERACTION"], message: "live interaction needs BROWSER_USE_DISCOVERY_VERIFIED_SITES=on" });
    }
    if (env.NODE_ENV === "production" && env.BROWSER_USE_DISCOVERY_LAUNCHER) {
      ctx.addIssue({ code: "custom", path: ["BROWSER_USE_DISCOVERY_LAUNCHER"], message: "production uses the signed job service, not the one-shot launcher" });
    }
    if (discoveryTransport && !env.BROWSER_USE_DISCOVERY_FIXTURE_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["BROWSER_USE_DISCOVERY_FIXTURE_URL"],
        message: "a discovery transport needs the disposable fixture URL it may explore",
      });
    }
    if (env.BROWSER_USE_RECOVERY === "on" && !discoveryTransport) {
      ctx.addIssue({ code: "custom", path: ["BROWSER_USE_RECOVERY"], message: "the recovery scout needs BROWSER_USE_DISCOVERY_LAUNCHER or BROWSER_USE_DISCOVERY_SERVICE_URL" });
    }
    if (env.BROWSER_USE_DISCOVERY_LAUNCHER && env.BROWSER_USE_DISCOVERY_SERVICE_URL) {
      ctx.addIssue({ code: "custom", path: ["BROWSER_USE_DISCOVERY_SERVICE_URL"], message: "configure one discovery transport" });
    }
    if (env.BROWSER_USE_DISCOVERY_SERVICE_URL && !env.BROWSER_USE_DISCOVERY_SERVICE_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["BROWSER_USE_DISCOVERY_SERVICE_TOKEN"], message: "required with a discovery service URL" });
    }
    if (env.BROWSER_USE_DISCOVERY_SERVICE_TOKEN && !env.BROWSER_USE_DISCOVERY_SERVICE_URL) {
      ctx.addIssue({
        code: "custom",
        path: ["BROWSER_USE_DISCOVERY_SERVICE_URL"],
        message: "the signing token belongs only with the worker's discovery service URL",
      });
    }
    if (env.RUNNER_URL && !env.RUNNER_TOKEN) {
      ctx.addIssue({ code: "custom", path: ["RUNNER_TOKEN"], message: "is required with RUNNER_URL (the runner service's shared token)" });
    }
    if (env.NODE_ENV === "production" && env.RUNNER_TOKEN && KNOWN_DEV_RUNNER_TOKENS.includes(env.RUNNER_TOKEN)) {
      ctx.addIssue({ code: "custom", path: ["RUNNER_TOKEN"], message: "is the development default; set a random token for production" });
    }
    const key = decodeKey(env.SECRETS_ENCRYPTION_KEY);
    if (!key) {
      ctx.addIssue({
        code: "custom",
        path: ["SECRETS_ENCRYPTION_KEY"],
        message: "must be base64 that decodes to exactly 32 bytes",
      });
    }
    if (env.NODE_ENV === "production" && key && isWeakKey(key)) {
      ctx.addIssue({
        code: "custom",
        path: ["SECRETS_ENCRYPTION_KEY"],
        message: "looks like a placeholder (e.g. the all-zero example key); generate 32 random bytes for production",
      });
    }
    if (env.NODE_ENV === "production" && KNOWN_DEV_API_TOKENS.includes(env.API_TOKEN)) {
      ctx.addIssue({ code: "custom", path: ["API_TOKEN"], message: "is the development default; set a random token for production" });
    }
    if ((env.BOOTSTRAP_ADMIN_EMAIL === undefined) !== (env.BOOTSTRAP_ADMIN_PASSWORD === undefined)) {
      ctx.addIssue({ code: "custom", path: ["BOOTSTRAP_ADMIN_PASSWORD"], message: "set BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD together" });
    }
    if (env.NODE_ENV === "production" && env.BOOTSTRAP_ADMIN_PASSWORD && KNOWN_DEV_PASSWORDS.includes(env.BOOTSTRAP_ADMIN_PASSWORD)) {
      ctx.addIssue({ code: "custom", path: ["BOOTSTRAP_ADMIN_PASSWORD"], message: "is the development default; choose a password for production" });
    }
    if (env.NODE_ENV === "production" && env.TARGET_PRIVATE_ALLOWLIST.length > 0) {
      // One exception: the opted-in fixture pilot may reach its own disposable fixture, and nothing else.
      const fixture = env.BROWSER_USE_DISCOVERY_PRODUCTION === "fixture-pilot" && env.BROWSER_USE_DISCOVERY_FIXTURE_URL
        ? new URL(env.BROWSER_USE_DISCOVERY_FIXTURE_URL).host
        : null;
      if (!fixture || env.TARGET_PRIVATE_ALLOWLIST.some((entry) => entry !== fixture)) {
        ctx.addIssue({
          code: "custom",
          path: ["TARGET_PRIVATE_ALLOWLIST"],
          message: "is not allowed in production (except the opted-in Browser Use fixture's own host:port)",
        });
      }
    }
    if (env.NODE_ENV === "production" && env.LLM_PROVIDER === "fake") {
      ctx.addIssue({ code: "custom", path: ["LLM_PROVIDER"], message: "fake provider is not allowed in production" });
    }
    if (env.ARTIFACT_STORAGE_TYPE === "s3") {
      for (const k of ["S3_ENDPOINT", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"] as const) {
        if (!env[k]) ctx.addIssue({ code: "custom", path: [k], message: "is required when ARTIFACT_STORAGE_TYPE=s3" });
      }
    }
    checkLlmSettings(env, ctx);
  })
  .transform((env) => ({ ...withDefaultModel(env), secretsKey: decodeKey(env.SECRETS_ENCRYPTION_KEY)! }));

export type Env = z.output<typeof EnvSchema>;

const LlmEnvSchema = LlmFields.superRefine(checkLlmSettings).transform(withDefaultModel);

export type LiveLlmEnv = Omit<z.output<typeof LlmEnvSchema>, "LLM_PROVIDER"> & { LLM_PROVIDER: LiveLlmProvider };
type LiveLlmProvider = "anthropic" | "gemini" | "deepseek";

/** The runner token in the compose file: never valid in production. */
export const KNOWN_DEV_RUNNER_TOKENS: readonly string[] = ["dev-runner-token-change-me"];
/** API tokens shipped in `.env.example` and the compose file: never valid in production. */
export const KNOWN_DEV_API_TOKENS: readonly string[] = ["dev-api-token-change-me-please"];
/** The bootstrap admin password in `.env.example` and the compose file: never valid in production. */
export const KNOWN_DEV_PASSWORDS: readonly string[] = ["admin-password-change-me"];

/**
 * A key that is not 32 random bytes: the all-zero example key, any repeated byte, or anything with
 * fewer than 16 distinct byte values (a random key has about 30; fewer than 16 has odds below 1e-15).
 */
function isWeakKey(key: Buffer): boolean {
  return new Set(key).size < 16;
}

function decodeKey(value: string): Buffer | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const buf = Buffer.from(value, "base64");
  return buf.length === 32 ? buf : null;
}

export class EnvValidationError extends Error {
  constructor(public readonly issues: { key: string; message: string }[]) {
    super(`Invalid environment configuration:\n${issues.map((i) => `  - ${i.key}: ${i.message}`).join("\n")}`);
    this.name = "EnvValidationError";
  }
}

function parse<T extends z.ZodType>(schema: T, source: Record<string, string | undefined>): z.output<T> {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((i) => ({ key: String(i.path[0] ?? "(root)"), message: i.message }));
    throw new EnvValidationError(issues);
  }
  return result.data;
}

/** Parse and validate the environment. Throws EnvValidationError listing every bad key. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  return parse(EnvSchema, source);
}

/**
 * The LLM settings of the tools that need a real model and no database (evals, `@live` tests, the
 * live E2E gate), validated as `loadEnv` does. LLM_PROVIDER picks anthropic, gemini or deepseek; unset or
 * `fake` (a shell set up for the fake worker) means anthropic, as before Gemini existed. When the
 * provider's API key is unset, returns its variable instead (the tools explain or skip); any other
 * problem throws EnvValidationError.
 */
export function loadLiveLlmEnv(
  source: Record<string, string | undefined> = process.env,
): LiveLlmEnv | { missingKey: (typeof PROVIDER_KEYS)[LiveLlmProvider] } {
  const requested = source.LLM_PROVIDER || "fake";
  const provider = requested === "fake" ? "anthropic" : requested;
  if (provider !== "anthropic" && provider !== "gemini" && provider !== "deepseek") {
    throw new EnvValidationError([
      { key: "LLM_PROVIDER", message: `must be anthropic, gemini or deepseek here (unset or fake: anthropic), not ${requested}` },
    ]);
  }
  const keyVar = PROVIDER_KEYS[provider];
  if (!source[keyVar]) return { missingKey: keyVar };
  return parse(LlmEnvSchema, { ...source, LLM_PROVIDER: provider }) as LiveLlmEnv;
}

/** For process entrypoints: load env or print the bad keys and exit(1). */
export function loadEnvOrExit(source: Record<string, string | undefined> = process.env): Env {
  try {
    return loadEnv(source);
  } catch (err) {
    if (err instanceof EnvValidationError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
}
