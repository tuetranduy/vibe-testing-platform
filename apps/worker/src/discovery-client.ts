import { execFile } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { DiscoveryInputSchema, DiscoveryResultSchema, MAX_RECOVERY_REQUEST_BYTES, RecoveryResultSchema, RecoveryScoutInputSchema } from "@platform/contracts";
import { DiscoveryPortError, recoveryJobLine, type AutonomousDiscoveryPort, type RecoveryScoutPort } from "@platform/testing-engine";
import { z } from "zod";

const MAX_OUTPUT_BYTES = 256 * 1024;
const BROKER_COOLDOWN_MS = 15_000;
const AgentStepsSchema = z.number().int().nonnegative();

/** A job the launcher and the job service run: discovery, or the recovery scout. */
interface JobKind<Request extends { runId: string; schemaVersion: string }, Result extends { runId: string }> {
  path: string;
  input: z.ZodType<Request>;
  result: z.ZodType<Result>;
  /** The line the launcher reads on stdin. */
  stdin(request: Request): string;
}
const DISCOVERY = {
  path: "/internal/v1/discoveries", input: DiscoveryInputSchema, result: DiscoveryResultSchema,
  stdin: (request) => JSON.stringify(request) + "\n",
} satisfies JobKind<z.infer<typeof DiscoveryInputSchema>, z.infer<typeof DiscoveryResultSchema>>;
const RECOVERY = {
  path: "/internal/v1/recoveries", input: RecoveryScoutInputSchema, result: RecoveryResultSchema,
  stdin: recoveryJobLine,
} satisfies JobKind<z.infer<typeof RecoveryScoutInputSchema>, z.infer<typeof RecoveryResultSchema>>;

type JobContext = Parameters<AutonomousDiscoveryPort["discover"]>[1];

/** The executor fits its requests to the limit; one over it anyway is refused here, before it is sent. */
function recoveryRequest(input: unknown) {
  const parsed = RecoveryScoutInputSchema.safeParse(input);
  if (!parsed.success) throw new DiscoveryPortError("invalid_result", "Invalid recovery request", true);
  const request = parsed.data;
  if (Buffer.byteLength(recoveryJobLine(request), "utf8") > MAX_RECOVERY_REQUEST_BYTES) {
    throw new DiscoveryPortError("unavailable", "The recovery request exceeds the 16 KB job limit", true);
  }
  return request;
}

const MAX_ISSUES = 8;

/**
 * Why a reply broke the schema, for the fallback warning (KI-103): each issue's path, code and bound, never the value
 * or Zod's message (which can quote it): "result.candidates.0.title: too_big (max 80)".
 */
export function issueSummary(error: z.ZodError): string[] {
  return error.issues.slice(0, MAX_ISSUES).map((issue) => {
    const path = issue.path.map(String).join(".") || "(root)";
    const bound = issue.code === "too_big" ? ` (max ${String(issue.maximum)})` : issue.code === "too_small" ? ` (min ${String(issue.minimum)})` : "";
    return `${path}: ${issue.code}${bound}`;
  });
}

function validateResult<Result extends { runId: string }>(schema: z.ZodType<Result>, value: unknown, runId: string): Result {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new DiscoveryPortError("invalid_result", "Browser Use discovery returned an invalid result", false, issueSummary(parsed.error));
  if (parsed.data.runId !== runId) throw new DiscoveryPortError("invalid_result", "Browser Use discovery returned a mismatched run");
  return parsed.data;
}

/**
 * The canonical string the job service verifies (apps/browser-use-discovery/src/discovery_service/service.py):
 * the signature covers the method, path, time, a single-use nonce, the idempotency key and the body's SHA-256.
 */
export function discoverySignature(
  token: string, method: string, path: string, timestamp: string, nonce: string, idempotencyKey: string, body: string,
): string {
  const digest = createHash("sha256").update(body).digest("hex");
  return createHmac("sha256", token)
    .update(`v2\n${method}\n${path}\n${timestamp}\n${nonce}\n${idempotencyKey}\n${digest}`)
    .digest("hex");
}

/** The launcher owns the isolated container. Its stdin/stdout carry one request and one response. */
export interface BrowserUseLauncherOptions {
  /**
   * Admin run logs: bounded JSON diagnostics lines from the launcher for this run. Their contract
   * keeps page text, model output and agent code out of them.
   */
  onDiagnostic?: (line: Record<string, unknown>) => void;
}

export function createBrowserUseDiscoveryClient(launcher: string, options: BrowserUseLauncherOptions = {}): AutonomousDiscoveryPort & RecoveryScoutPort {
  async function run<Request extends { runId: string; schemaVersion: string }, Result extends { runId: string }>(
    kind: JobKind<Request, Result>, request: Request, { signal, onProgress }: JobContext,
  ): Promise<Result> {
    let publishing = Promise.resolve();
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(launcher, [], {
        signal,
        maxBuffer: MAX_OUTPUT_BYTES,
        env: { PATH: process.env.PATH },
        encoding: "utf8",
      }, (error, stdout) => {
        // The child error can contain raw stdout or stderr. Keep it out of worker logs.
        if (error) reject(new DiscoveryPortError("unavailable", "Browser Use discovery launcher failed", child.pid === undefined));
        else resolve(stdout);
      });
      if (child.stderr && (onProgress || options.onDiagnostic)) {
        createInterface({ input: child.stderr }).on("line", (line) => {
          if (line.length > (kind.path === RECOVERY.path ? 2048 : 512) || signal.aborted) return;
          let value: Record<string, unknown>;
          try { value = JSON.parse(line); } catch { return; }
          if (!value || typeof value !== "object" || value.runId !== request.runId) return;
          try { options.onDiagnostic?.(value); } catch { /* a log line is never the job's problem */ }
          if (value.event !== "discovery.progress" || !onProgress) return;
          const progress = AgentStepsSchema.safeParse(value.agentSteps);
          if (progress.success && progress.data > 0) publishing = publishing.then(() => onProgress(progress.data)).catch(() => {});
        });
      }
      child.stdin?.on("error", () => {
        // The launcher may exit before reading stdin. Its completion drives fallback.
      });
      child.stdin?.end(kind.stdin(request));
    });
    await publishing;
    signal.throwIfAborted();
    let json: unknown;
    try {
      json = JSON.parse(output);
    } catch {
      throw new DiscoveryPortError("invalid_result", "Browser Use discovery returned invalid JSON");
    }
    return validateResult(kind.result, json, request.runId);
  }
  return {
    async discover(input, context) {
      context.signal.throwIfAborted();
      return run(DISCOVERY, DISCOVERY.input.parse(input), context);
    },
    async scout(input, context) {
      context.signal.throwIfAborted();
      return run(RECOVERY, recoveryRequest(input), context);
    },
  };
}

async function readJob<Result>(response: Response, result: z.ZodType<Result>) {
  const reader = response.body?.getReader();
  if (!reader) throw new DiscoveryPortError("invalid_result", "Browser Use discovery did not return a body");
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_OUTPUT_BYTES) throw new DiscoveryPortError("invalid_result", "Browser Use discovery response exceeded its limit");
      chunks.push(value);
    }
    let json: unknown;
    try {
      json = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new DiscoveryPortError("invalid_result", "Browser Use discovery returned invalid JSON");
    }
    const job = z.strictObject({ jobId: z.string(), agentSteps: AgentStepsSchema, result: result.optional() }).safeParse(json);
    if (!job.success) throw new DiscoveryPortError("invalid_result", "Browser Use discovery returned an invalid job", false, issueSummary(job.error));
    return job.data;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export interface DiscoveryServiceClientOptions {
  /** A job the worker abandoned could not be confirmed cancelled (the broker still ends it at its own budget). */
  onCleanupError?: () => void;
}

/** Polls the local trusted broker with single-use, body-bound request signatures and bounded I/O. */
export function createDiscoveryServiceClient(origin: string, token: string, options: DiscoveryServiceClientOptions = {}): AutonomousDiscoveryPort & RecoveryScoutPort {
  function send(method: string, path: string, signal: AbortSignal, init?: { body: string; key: string }) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const signature = discoverySignature(token, method, path, timestamp, nonce, init?.key ?? "", init?.body ?? "");
    return fetch(new URL(path, origin), {
      method,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      redirect: "error",
      headers: {
        authorization: `Bearer ${timestamp}.${nonce}.${signature}`,
        ...(init && { "content-type": "application/json", "idempotency-key": init.key }),
      },
      body: init?.body,
    });
  }

  /** Each kind of job has its own cooldown: a failing recovery scout does not hold discovery back. */
  function jobs<Request extends { runId: string; schemaVersion: string }, Result extends { runId: string }>(
    kind: JobKind<Request, Result>, parse: (input: unknown) => Request,
  ) {
    let failedRequests = 0;
    let unavailableUntil = 0;
    return async (input: unknown, { signal, onProgress }: JobContext): Promise<Result> => {
      signal.throwIfAborted();
      if (Date.now() < unavailableUntil) throw new DiscoveryPortError("unavailable", "Browser Use discovery broker is cooling down", true);
      const request = parse(input);
      const jobPath = `${kind.path}/${request.runId}`;
      const create = { body: JSON.stringify(request), key: `${request.runId}:${request.schemaVersion}` };
      let completed = false;
      let shouldCancel = true;
      let busy = false;
      let accepted = false;
      let steps = 0;
      try {
        // One bounded retry on a transport error; the idempotency key makes a duplicate submit return the same job.
        let response = await send("POST", kind.path, signal, create).catch(() => send("POST", kind.path, signal, create));
        if (response.status !== 202) {
          shouldCancel = response.status >= 500;
          busy = response.status === 429;
          await response.body?.cancel();
          const refused = [400, 401, 403, 404, 413, 422].includes(response.status);
          throw busy
            ? new DiscoveryPortError("busy", "Browser Use discovery broker is busy")
            : new DiscoveryPortError("unavailable", "Browser Use discovery job was unavailable", refused);
        }
        accepted = true;
        for (;;) {
          const job = await readJob(response, kind.result);
          if (job.jobId !== request.runId) throw new DiscoveryPortError("invalid_result", "Browser Use discovery returned a mismatched job");
          if (job.agentSteps > steps) {
            steps = job.agentSteps;
            await onProgress?.(steps);
          }
          if (job.result) {
            const result = validateResult(kind.result, job.result, request.runId);
            completed = true;
            failedRequests = 0;
            return result;
          }
          await delay(750, undefined, { signal });
          response = await send("GET", jobPath, signal);
          if (!response.ok) {
            await response.body?.cancel();
            throw new DiscoveryPortError("unavailable", "Browser Use discovery status was unavailable");
          }
        }
      } catch (error) {
        if (!signal.aborted && !busy && ++failedRequests >= 2) {
          unavailableUntil = Date.now() + BROKER_COOLDOWN_MS;
          failedRequests = 0;
        }
        throw error;
      } finally {
        if (!completed && shouldCancel) {
          // Separate signal: the stage's signal has usually already fired. Send cleanup
          // without delaying the normal survey, even if the broker is unavailable.
          void send("DELETE", jobPath, AbortSignal.timeout(5000))
            .then(async (response) => {
              await response.body?.cancel();
              // 404: the job already expired or never started. Anything else unexpected is a cleanup error.
              if (accepted && !response.ok && response.status !== 404) options.onCleanupError?.();
            })
            .catch(() => { if (accepted) options.onCleanupError?.(); });
        }
      }
    };
  }

  return { discover: jobs(DISCOVERY, (input) => DISCOVERY.input.parse(input)), scout: jobs(RECOVERY, recoveryRequest) };
}
