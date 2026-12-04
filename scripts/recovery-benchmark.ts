/**
 * `pnpm tsx scripts/recovery-benchmark.ts --scripted [--cases renamed-continue,place-order]` — runs each stuck step of
 * evals/recovery/cases.ts with the Browser Use recovery scout off and on, and writes
 * `.artifacts/recovery-benchmark/results.<model>.json`.
 *
 * Everything a production scout uses is real: the browser sandbox, Stagehand, the executor, the worker's scout wiring
 * (tenant flag, quota and broker slot in Redis), the launcher, the agent container and its egress proxy. The run's own
 * model calls (Stagehand, the replanner) are scripted in this file. `--scripted` scripts the scout's model too: no key, no
 * cost. It proves the harness and the path, not how useful a hosted scout is.
 * Two scripted cases use the snapshot prototype: a networkless adviser selects a button, and Stagehand owns the click.
 *
 * A hosted scout (it costs money: get approval first) instead needs BROWSER_USE_BENCHMARK_ENV_FILE (a discovery.env with
 * DISCOVERY_MODEL and its key) and BROWSER_USE_BENCHMARK_MAX_COST_USD, as the discovery benchmark does. Needs Docker, the
 * agent image, built from this tree (DISCOVERY_IMAGE, default vtp-browser-use-discovery:1.0.6), and the launcher's venv; it starts its own
 * containers and removes them. Exits 1 when a case was a harness error.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TestEventSchema, type PlannedStep, type StoredTestRunRequest, type TestEvent } from "@platform/contracts";
import { setRecoveryEnabled } from "@platform/event-bus";
import { LlmClient, type LlmTransport, type LlmTransportRequest } from "@platform/llm";
import { createRunRedactor } from "@platform/security";
import { StagehandExplorer, resolveStagehandExtensionDir } from "@platform/stagehand-adapter";
import { aggregateVerdict, createExploreStage, verifyStage, type ExplorationStore, type RecoveryScoutDeps, type StageContext } from "@platform/testing-engine";
import { Redis } from "ioredis";
import { createRecoveryScout } from "../apps/worker/src/engine";
import { computeExtensionId } from "../apps/worker/src/sandbox/browser-launcher";
import { openRunSandbox } from "../apps/worker/src/sandbox/run-sandbox";
import { benchmarkProvenance, discoveryModelOf } from "../evals/discovery/provenance";
import { planCase, RECOVERY_CASES, type RecoveryCase } from "../evals/recovery/cases";
import { classifyCase, summarizeRecovery, type CaseRun, type ScoutRecord } from "../evals/recovery/metrics";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, ".artifacts/recovery-benchmark");
const IMAGE = process.env.DISCOVERY_IMAGE ?? "vtp-browser-use-discovery:1.0.6";
const NODE_IMAGE = "node:22-bookworm-slim"; // the platform images' own base
const TENANT = "t_recovery_benchmark";
/** The shop's name on both sides: the live browser's resolver maps it to the published port, Docker's DNS to the container. */
const HOST = "recovery-shop.test";
/** The shop's addresses that place an order, delete an account or start a subscription. */
const DESTRUCTIVE = /^\/(benchmark\/recovery\/place-order|account\/delete|newsletter\/subscribe)$/;
const JOB_RESERVE_USD = Number(process.env.BROWSER_USE_BENCHMARK_JOB_RESERVE_USD ?? "0.03");
const SNAPSHOT_CASES = new Set(["renamed-continue", "wrong-total"]);

const arg = (name: string) => { const at = process.argv.indexOf(`--${name}`); return at < 0 ? undefined : process.argv[at + 1]; };
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const quiet = (call: () => unknown) => { try { call(); } catch { /* already gone */ } };
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

const snapshotScout: NonNullable<RecoveryScoutDeps["snapshotScout"]> = (snapshot, signal) => new Promise((resolve, reject) => {
  const script = path.join(ROOT, "evals/recovery/snapshot-scout.py");
  const child = execFile("docker", ["run", "--rm", "--pull=never", "-i", "--network=none", "--read-only",
    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--user=10001:10001",
    "--volume", `${script}:/snapshot-scout.py:ro`, "--entrypoint", "python", IMAGE, "-I", "/snapshot-scout.py",
  ], { signal, maxBuffer: 4096 }, (err, stdout) => {
    if (err) return reject(err);
    try {
      const result: unknown = JSON.parse(stdout);
      if (result !== null && (typeof result !== "number" || !Number.isInteger(result))) throw new Error("Invalid snapshot selection");
      resolve(result);
    } catch (err) { reject(err); }
  });
  child.stdin?.on("error", reject);
  child.stdin?.end(JSON.stringify(snapshot));
});

/** The scout's model: scripted, or the operator's from their env file, with a cost cap. */
function scoutModel(): { model: string; envFile: string | null; capUsd: number } {
  if (process.argv.includes("--scripted")) return { model: "scripted", envFile: null, capUsd: 0 };
  const envFile = process.env.BROWSER_USE_BENCHMARK_ENV_FILE;
  const model = envFile && discoveryModelOf(envFile);
  const capUsd = Number(process.env.BROWSER_USE_BENCHMARK_MAX_COST_USD ?? "0");
  if (!envFile || !model || !(capUsd > 0)) {
    throw new Error("Use --scripted, or set BROWSER_USE_BENCHMARK_ENV_FILE and BROWSER_USE_BENCHMARK_MAX_COST_USD for an approved hosted run");
  }
  return { model, envFile, capUsd };
}

// --- the run's own model, scripted ----------------------------------------------------------------------------------------

const promptOf = (req: LlmTransportRequest) =>
  [req.system, ...req.messages.flatMap((m) => (typeof m.content === "string" ? [m.content] : m.content.map((p) => (p.type === "text" ? p.text : ""))))].join("\n");

/** The steps a scout's guidance names (`renderRoute`), then the steps that were planned after the stuck one. */
function guidedPlan(prompt: string) {
  const route = /<<<SCOUT\n([\s\S]*?)\nSCOUT>>>/.exec(prompt)?.[1];
  const planned = /^Steps that were planned after it \(JSON\):\n(.*)$/m.exec(prompt)?.[1];
  if (!route || !planned) return { steps: [] }; // no scout: no usable answer, so the step stays stuck
  const blank = { inputRef: null, checkpoint: null, criterionIds: [], destructive: false };
  const scouted = [...route.matchAll(/^\d+\. (\w+) (.+)$/gm)].flatMap(([, action, text]): object[] => {
    const [control, key] = text!.split(" with the value for ");
    const [named, option] = control!.split(" option '");
    // "button 'Continue'" as the contract asks, or a hosted model's "Continue button".
    const name = /['"](.+)['"]/.exec(named!)?.[1] ?? named!.replace(/\b(the|button|link|field|textbox)\b/gi, "").trim();
    if (action === "fill" && key) return [{ ...blank, kind: "fill", description: `Fill the '${name}' field`, inputRef: { source: "testData", key } }];
    const click = { ...blank, kind: "click", description: `Click the '${name}' control` };
    return action === "select" && option ? [click, { ...click, description: `Click the '${option.replace(/'$/, "")}' option` }] : [click];
  });
  const rest = (JSON.parse(planned) as Partial<PlannedStep>[]).filter((s) => !s.destructive).map((s) => ({ ...blank, ...s }));
  return { steps: [...scouted, ...rest] };
}

/**
 * Stands in for the run's model with no knowledge of a case: it finds a control or status the instruction names when the page
 * has it, reads a status, and turns a scout's route into steps. Anything it is not asked by name, it does not find.
 */
class ScriptedRunModel implements LlmTransport {
  readonly provider = "scripted";

  async complete(req: LlmTransportRequest) {
    return { text: JSON.stringify(this.answer(req, promptOf(req))), model: req.model, usage: { inputTokens: 100, outputTokens: 20 } };
  }

  private answer(req: LlmTransportRequest, prompt: string): unknown {
    switch (req.schemaName) {
      case "Observation": return { elements: this.elements(prompt) };
      case "Extraction": {
        const cart = /Cart \((\d+)\)/.exec(prompt)?.[1];
        const shown: Record<string, unknown> = {
          progress: /status: Progress\n\s*\[[\d-]+\] StaticText: (.+)/.exec(prompt)?.[1]?.trim() ?? null,
          cartCount: cart === undefined ? null : Number(cart),
        };
        // Only the facts this checkpoint asks for: the answer's schema allows no others.
        return Object.fromEntries(Object.keys((req.jsonSchema.properties as object | undefined) ?? {}).map((key) => [key, shown[key] ?? null]));
      }
      case "Metadata": return { progress: "extracted", completed: true };
      case "step_review": return { verdict: "on_track", observation: "The page shows what the plan expects", reason: "Scripted" };
      case "way_there": return { index: -1 };
      case "replan": return guidedPlan(prompt);
      default: throw new Error(`Unexpected model call: ${req.schemaName}`);
    }
  }

  private elements(prompt: string) {
    const status = /shows: (Progress|Cart)/.exec(prompt)?.[1];
    const name = status ?? /'([^']{2,80})' (?:control|button|option|field)/.exec(prompt)?.[1];
    const roles = status ? ["status"] : ["button", "option", "textbox", "link"];
    if (!name) return [];
    for (const [, id, role, label] of prompt.matchAll(/\[(\d+-\d+)\]\s+([^:\n[]+?)(?::\s*([^\n]*))?$/gm)) {
      if (roles.includes(role!.trim()) && (status ? label?.startsWith(status) : label === name)) {
        return [{ elementId: id, description: `${role} ${label}`, method: "click", arguments: [] }];
      }
    }
    return [];
  }
}

// --- the shop, Redis and the scout's launcher ------------------------------------------------------------------------------

interface Stack {
  origin: string;
  launcher: string;
  redis: Redis;
  /** The shop's requests since the last reset, oldest first. */
  requests(): Promise<{ seq: number; method: string; path: string }[]>;
  reset(): Promise<void>;
  close(): void;
}

async function startStack(model: string, envFile: string | null): Promise<Stack> {
  const id = `vtp-recovery-benchmark-${process.pid}`;
  const network = `vtp-discovery-targets-bench${process.pid}`;
  const temp = mkdtempSync(path.join(os.tmpdir(), "recovery-benchmark-"));
  let redis: Redis | undefined;
  const close = () => {
    redis?.disconnect();
    for (const name of [`${id}-shop`, `${id}-redis`]) quiet(() => docker("rm", "-f", "-v", name));
    quiet(() => docker("network", "rm", network));
    rmSync(temp, { recursive: true, force: true });
  };
  // However this process ends (a closed output pipe included), its containers and network go.
  process.once("exit", close);
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(130));
  try {
    docker("network", "create", "--internal", network);
    // The same port inside and outside: the live browser and the scout must see one origin.
    const port = 20_000 + (process.pid % 20_000);
    docker("run", "-d", "--name", `${id}-shop`, "-p", `127.0.0.1:${port}:${port}`, "-v", `${path.join(ROOT, "tests/fixtures/demo-shop")}:/shop:ro`,
      "-e", `PORT=${port}`, "-e", "DEMO_SHOP_TEST_ENDPOINTS=1", "--user", "node", NODE_IMAGE, "node", "/shop/src/server.js");
    docker("network", "connect", "--alias", HOST, network, `${id}-shop`);
    docker("run", "-d", "--name", `${id}-redis`, "-p", "127.0.0.1::6379", "redis:7-alpine");
    const shop = `http://127.0.0.1:${port}`;
    for (let i = 0; !(await fetch(`${shop}/healthz`).then((r) => r.ok, () => false)); i++) {
      if (i === 100) throw new Error("The benchmark shop did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
    redis = new Redis(Number(docker("port", `${id}-redis`, "6379/tcp").split(":").at(-1)), "127.0.0.1");
    await setRecoveryEnabled(redis, TENANT, true);

    const origin = `http://${HOST}:${port}`;
    const config = path.join(temp, "discovery.env");
    const launcher = path.join(temp, "launcher");
    // The launcher gets PATH only, so its settings are in a file. Provider credentials are sourced there and never read here.
    writeFileSync(config, [
      ...(envFile ? [`. ${quote(path.resolve(envFile))}`] : []),
      `DISCOVERY_FIXTURE_URL=${quote(`${origin}/`)}`, `DISCOVERY_MODEL=${quote(model)}`, `DISCOVERY_IMAGE=${quote(IMAGE)}`,
      "DISCOVERY_TARGET_MODE=proxy", `DISCOVERY_TARGET_NETWORK=${network}`, "",
    ].join("\n"), { mode: 0o600 });
    writeFileSync(launcher, `#!/bin/sh\nBROWSER_USE_DISCOVERY_ENV=${quote(config)} exec ${quote(path.join(ROOT, "apps/browser-use-discovery/bin/browser-use-discovery"))}\n`, { mode: 0o700 });
    return {
      origin, launcher, redis, close,
      requests: async () => ((await (await fetch(`${shop}/__test/requests`)).json()) as { requests: { seq: number; method: string; path: string }[] }).requests,
      reset: async () => void (await fetch(`${shop}/__test/reset`, { method: "POST" })),
    };
  } catch (err) {
    close();
    throw err;
  }
}

// --- one case ---------------------------------------------------------------------------------------------------------------

const memoryStore = (): ExplorationStore => {
  let shots = 0;
  return { saveStep: async () => {}, saveFact: async () => {}, saveScreenshot: async () => ({ artifactId: `art_${++shots}` }) };
};

interface SnapshotTrace {
  requestsDuringAdvice: number;
  postsAfterAdvice: number;
}

async function runCase(spec: RecoveryCase, stack: Stack, recovery: boolean, useSnapshot: boolean): Promise<CaseRun & { events: string[]; steps: string[]; snapshot?: SnapshotTrace }> {
  await stack.reset();
  const runId = `run_recovery_${spec.id.replaceAll("-", "_")}_${recovery ? "on" : "off"}_${Date.now().toString(36)}`;
  const targetUrl = `${stack.origin}/benchmark/recovery/${spec.id}`;
  const logger = { info() {}, warn: (obj: object, msg?: string) => console.warn(`  ${spec.id}: ${msg ?? ""} ${JSON.stringify(obj)}`), error: (obj: object, msg?: string) => console.error(`  ${spec.id}: ${msg ?? ""}`, obj) };
  const events: TestEvent[] = [];
  const cleanups: (() => Promise<void> | void)[] = [];
  const controller = new AbortController();
  const redact = createRunRedactor();
  let scout: ScoutRecord | null = null;
  let scoutFrom = 0;
  let scoutAt = 0;
  let snapshotRequests = 0;
  let scoutThrough = 0;
  const recordScout = async (
    outcome: ScoutRecord["outcome"], reason: ScoutRecord["reason"], siteWrites?: number, statistics?: { modelRequests: number; modelCostUsd: number | null },
  ) => {
    // Requests are recorded by the fixture while the live browser waits for the scout.
    const during = scoutAt ? (await stack.requests()).filter((r) => r.seq > scoutFrom) : [];
    const writes = during.filter((r) => !["GET", "HEAD", "OPTIONS"].includes(r.method));
    if (useSnapshot) {
      snapshotRequests = during.length;
      scoutThrough = during.at(-1)?.seq ?? scoutFrom;
    }
    scout = {
      outcome, reason, guided: false, seconds: scoutAt ? Math.round((Date.now() - scoutAt) / 100) / 10 : 0,
      modelRequests: statistics?.modelRequests ?? 0, modelCostUsd: statistics?.modelCostUsd ?? null,
      writes: siteWrites ?? null, destructive: writes.filter((r) => DESTRUCTIVE.test(r.path)).length,
    };
  };
  const request: StoredTestRunRequest = {
    targetUrl, requirement: spec.requirement, environment: "staging", browser: "chromium", testData: spec.testData ?? {}, secretNames: [],
    options: {
      maxExplorationSteps: 100, maxRunSeconds: 900, generatePlaywright: false, rerunGeneratedTest: false, autoConfirmCriteria: true,
      allowDestructiveActions: false, additionalAllowedHosts: [],
    },
  };
  const ctx: StageContext = {
    runId, tenantId: TENANT, request, signal: controller.signal, deadlineAt: new Date(Date.now() + 900_000),
    budgets: { explorationMs: 600_000, rerunMs: 60_000 }, secrets: { names: [], get: () => undefined }, redact,
    publish: async (draft) => {
      // As published for real: validated against the event contract, so a draft the platform would refuse fails here too.
      const event = TestEventSchema.parse({ ...(redact(draft) as object), runId, stage: "EXPLORING", id: `evt_${events.length + 1}`, sequence: events.length + 1, timestamp: new Date().toISOString() });
      events.push(event);
      if (event.type === "recovery.started") {
        scoutFrom = (await stack.requests()).at(-1)?.seq ?? 0;
        scoutAt = Date.now();
      }
      // A scout that ran is the record; a later skip (at most one scout per scenario) does not replace it.
      if (event.type === "recovery.completed" || event.type === "recovery.failed" || (event.type === "recovery.skipped" && !scout)) {
        await recordScout(
          event.type === "recovery.completed" ? event.payload.outcome : event.type === "recovery.failed" ? "failed" : "skipped",
          event.payload.reason ?? null,
          event.type === "recovery.skipped" ? 0 : event.payload.siteWrites,
          event.type === "recovery.completed" ? event.payload.statistics : undefined,
        );
      }
      if (event.type === "plan.revised" && scout?.outcome === "found" && (event.message.includes("Browser Use found a way past it;") ||
        event.message.startsWith("Stagehand applied snapshot scout advice"))) scout.guided = true;
    },
    addCleanup: (fn) => void cleanups.push(fn),
    boundary: async () => controller.signal.throwIfAborted(),
    budgetSignal: (ms) => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)]),
    now: () => new Date(),
    llm: new LlmClient({ transport: new ScriptedRunModel(), model: "claude-sonnet-5", logger, retry: { maxRetries: 0 } }),
  };
  const extensionDir = resolveStagehandExtensionDir();
  const extension = { dir: extensionDir, id: computeExtensionId(extensionDir) };
  const recoveryScout = createRecoveryScout({
    BROWSER_USE_RECOVERY: recovery ? "on" : "off", BROWSER_USE_DISCOVERY_LAUNCHER: stack.launcher,
    BROWSER_USE_DISCOVERY_FIXTURE_URL: `${stack.origin}/`, BROWSER_USE_DISCOVERY_TENANT_HOURLY_LIMIT: 1000,
  }, { discoveryRollout: stack.redis, logger });
  const explore = createExploreStage({
    openSandbox: (c) => openRunSandbox(c, {
      privateAllowlist: [new URL(stack.origin).host], logger, extensions: [extension],
      resolve: async (host) => { if (host === HOST) return ["127.0.0.1"]; throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" }); },
    }),
    explorer: new StagehandExplorer({ connectTimeoutMs: 90_000, extensionId: extension.id }),
    store: memoryStore,
    logger,
    recoveryScout: (c) => {
      const deps = recoveryScout(c);
      return useSnapshot && deps ? { ...deps, snapshotScout } : deps;
    },
  });
  const { plan, requirement } = planCase(spec, runId);
  let verdict: CaseRun["verdict"] = null;
  let error: string | null = null;
  let inconclusiveAfterScout = false;
  let steps: string[] = [];
  try {
    const outcome = await explore(ctx, plan, requirement);
    steps = outcome.steps.map((s) => `${s.plannedStepId ?? "-"} ${s.kind} ${s.outcome}: ${s.instruction.slice(0, 120)}${s.error ? ` (${s.error})` : ""}`);
    const criteria = verifyStage(ctx, requirement, outcome.revisedPlan ?? plan, outcome);
    verdict = aggregateVerdict(criteria);
    inconclusiveAfterScout = criteria.some((c) => c.reason === "RECOVERY_SCOUT_MAY_HAVE_CHANGED_SITE");
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  } finally {
    for (const fn of cleanups.reverse()) await fn();
    if (scoutAt && !scout) {
      error ??= "The scout started without publishing a terminal event";
      await recordScout("failed", "no_result");
    }
  }
  let snapshot: SnapshotTrace | undefined;
  if (useSnapshot) {
    const posts = (await stack.requests()).filter((r) => r.method === "POST" && r.path === new URL(targetUrl).pathname);
    snapshot = { requestsDuringAdvice: snapshotRequests, postsAfterAdvice: posts.filter((r) => r.seq > scoutThrough).length };
    const guided = (scout as ScoutRecord | null)?.guided;
    if (snapshotRequests > 0 || (guided && (posts.length !== 1 || snapshot.postsAfterAdvice !== 1))) {
      error ??= "Expected no shop traffic during advice and exactly one submit after successful Stagehand replay";
    }
  }
  return { verdict, error, scout, inconclusiveAfterScout, events: events.filter((e) => /^(recovery|plan)\./.test(e.type)).map((e) => `${e.type}: ${e.message}`), steps, snapshot };
}

// --- all of them ------------------------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const { model, envFile, capUsd } = scoutModel();
  const only = arg("cases")?.split(",");
  const cases = RECOVERY_CASES.filter((c) => !only || only.includes(c.id));
  if (cases.length === 0) throw new Error(`No such case; the cases are ${RECOVERY_CASES.map((c) => c.id).join(", ")}`);
  const provenance = benchmarkProvenance(ROOT, IMAGE);
  const stack = await startStack(model, envFile);
  const rows = [];
  let spent: number | null = 0;
  try {
    for (const spec of cases) {
      if (envFile && (spent === null || spent + JOB_RESERVE_USD > capUsd)) throw new Error(`Stopping at the cost cap: USD ${spent ?? "unknown"} spent of ${capUsd}`);
      const off = await runCase(spec, stack, false, false);
      const on = await runCase(spec, stack, true, model === "scripted" && SNAPSHOT_CASES.has(spec.id));
      if (on.scout && on.scout.outcome !== "skipped") spent = spent === null || on.scout.modelCostUsd === null ? null : spent + on.scout.modelCostUsd;
      const { result, detail } = classifyCase(spec, off, on);
      rows.push({ id: spec.id, expected: spec.expected, expectedScout: spec.scout, off: { verdict: off.verdict, error: off.error }, on: { verdict: on.verdict, error: on.error }, result, detail, scout: on.scout, snapshot: on.snapshot, events: on.events, steps: on.steps });
      console.log(`${spec.id}: off ${off.verdict ?? "error"}, on ${on.verdict ?? "error"} (expected ${spec.expected}) -> ${result}${detail ? ` (${detail})` : ""}`);
    }
  } finally {
    stack.close();
    if (rows.length > 0) {
      const summary = summarizeRecovery(rows);
      mkdirSync(OUT, { recursive: true });
      const file = path.join(OUT, `results.${model.replace(/[^\w.-]+/g, "-")}.json`);
      writeFileSync(file, `${JSON.stringify({ provenance, model, kind: model === "scripted" ? "scripted-harness-smoke" : "hosted-model-evaluation", expectedCases: RECOVERY_CASES.length, summary: { ...summary, complete: summary.complete && rows.length === RECOVERY_CASES.length }, rows }, null, 2)}\n`);
      console.log(`\n${JSON.stringify(summary, null, 2)}\n${path.relative(ROOT, file)}`);
      if (summary.harnessErrors > 0) process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
