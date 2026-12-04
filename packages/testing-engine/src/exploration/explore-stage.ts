import { BrowserProviderError, CancelledError, EngineError, explorationCacheOn, type ExplorationOutcome } from "@platform/contracts";
import type { BrowserExplorer, ExplorerSession, SandboxedPage } from "@platform/stagehand-adapter/browser-explorer";
import { collectEvidence, type EvidenceStore, type LocalArtifact } from "../evidence/collector";
import { requireLlm, type EngineStages, type StageContext } from "../orchestrator/stages";
import { actionPolicyFor } from "../shared/action-policy";
import { runExploration, type ExplorationStore, type RecorderPort, type RecoveryScoutDeps } from "./executor";
import type { ObserveCache } from "./observe-cache";

/** A run's sandboxed browser (the worker's `RunSandbox`): the explorer's page plus teardown. */
export interface ExplorationSandbox extends SandboxedPage {
  close(): Promise<void>;
}

/**
 * The exploration's recordings (V1.3): a video and/or a Playwright trace of the sandbox's page, started by the
 * worker before the explorer attaches (per the run's `recordVideo` / `recordTrace`).
 */
export interface SessionRecording {
  /** Stops recording; the files to keep (inside the worker's temporary directory). Called at most once. */
  stop(): Promise<LocalArtifact[]>;
  /** Stops if still recording and deletes every file. Idempotent; never throws. */
  discard(): Promise<void>;
}

/** Injected dependencies of the real explore stage (Ruling R12). */
export interface ExploreStageDeps {
  /** Opens the run's browser sandbox (egress proxy, Chromium with the Stagehand extension, navigation guard). */
  openSandbox(ctx: StageContext): Promise<ExplorationSandbox>;
  explorer: BrowserExplorer;
  /** Persistence for this run's steps, facts and screenshots. */
  store(ctx: StageContext): ExplorationStore;
  recorder?: RecorderPort;
  assistance?(ctx: StageContext): import("./assistance").AssistancePort | null;
  /** Reviews each successful action against the page (2026-11-21); absent: the run's model, null: no review. */
  stepReviewer?: import("./step-review").StepReviewer | null;
  /** Uses the run model by default; null disables recovery/refinement for scripted tests (KI-089, 2026-11-22). */
  replanner?: import("./replanner").Replanner | null;
  pollIntervalMs?: number;
  /** The tenant's exploration cache (V1.1 F8), used unless the run sets `useExplorationCache: false`. */
  cache?(ctx: StageContext): ObserveCache;
  /**
   * Receives the raw error when the sandbox or the explorer fails to start (it may carry Chromium's
   * stderr). Only the log sees it: the run records a short template message.
   */
  logger?: { error(obj: object, msg?: string): void; warn?(obj: object, msg?: string): void };
  /** Starts the run's recordings on the sandbox (V1.3); absent, or null returned: nothing is recorded. */
  startRecording?(ctx: StageContext, sandbox: ExplorationSandbox): Promise<SessionRecording | null>;
  /** Where the recordings are stored (the rerun's evidence store). */
  recordingStore?(ctx: StageContext): EvidenceStore;
  /** The Browser Use recovery scout for a stuck step (synchronous; its async checks run inside the executor). Absent or null: none. */
  recoveryScout?(ctx: StageContext): RecoveryScoutDeps | null;
  /** Phase C: a live Browser Use request for routes to a step (opted-in runs only; see ExplorationDeps.findRoutes). */
  findRoutes?(ctx: StageContext, goal: string): Promise<import("@platform/contracts").DiscoveryRoute[]>;
}

/** Which start-up step failed, for the user-facing template message. */
const START_FAILURES = {
  sandbox: "Browser sandbox failed to start",
  explorer: "Browser explorer failed to start",
} as const;

/**
 * The real `explore` stage (Task 14): sandbox → explorer session (bounded by the exploration
 * budget) → executor. The session and the sandbox are always released: in `finally`, and through
 * `ctx.addCleanup` in case the orchestrator abandons the stage on abort.
 */
export function createExploreStage(deps: ExploreStageDeps): EngineStages["explore"] {
  return async (ctx, plan, requirement, site = [], routes = []): Promise<ExplorationOutcome> => {
    // Stagehand's model calls go through the run's client (before any browser starts: a run without one fails here).
    const llm = requireLlm(ctx);
    const budget = ctx.budgetSignal(ctx.budgets.explorationMs);
    let sandbox: ExplorationSandbox | undefined;
    let session: ExplorerSession | undefined;
    let recording: SessionRecording | null = null;
    /** Set once exploration returned: a later failure (storing the recordings) never discards it as "nothing explored". */
    let explored: ExplorationOutcome | undefined;
    let starting: keyof typeof START_FAILURES | null = "sandbox";
    try {
      sandbox = await deps.openSandbox(ctx);
      const opened = sandbox;
      ctx.addCleanup(() => opened.close());
      recording = await startRecording(ctx, deps, sandbox);
      starting = "explorer";
      session = await deps.explorer.start({
        page: sandbox,
        runId: ctx.runId,
        llm,
        // Operations in flight stop when the budget runs out (or the run is cancelled / times out).
        signal: budget,
        redact: ctx.redact,
        deadlineAt: ctx.deadlineAt,
        allowDestructive: actionPolicyFor(ctx.request).allowDestructive,
      });
      const started = session;
      ctx.addCleanup(() => started.close());
      starting = null;
      const outcome = (explored = await runExploration(ctx, { plan, requirement, session, budget, seenUrls: site.flatMap((p) => [p.url, ...(p.interactions ?? []).map((i) => i.url)]), ...(routes.length > 0 && { discoveryRoutes: routes }) }, {
        store: deps.store(ctx),
        ...(deps.logger ? { logger: deps.logger } : {}),
        assistance: deps.assistance?.(ctx),
        ...(deps.recoveryScout ? { recoveryScout: deps.recoveryScout(ctx) } : {}),
        ...(deps.findRoutes && ctx.request.options.autonomousDiscovery ? { findRoutes: (goal: string) => deps.findRoutes!(ctx, goal) } : {}),
        ...(deps.replanner !== undefined ? { replanner: deps.replanner } : {}),
        ...(deps.stepReviewer !== undefined ? { stepReviewer: deps.stepReviewer } : {}),
        ...(deps.recorder ? { recorder: deps.recorder } : {}),
        ...(deps.pollIntervalMs !== undefined ? { pollIntervalMs: deps.pollIntervalMs } : {}),
        ...(deps.cache && explorationCacheOn(ctx.request) ? { cache: deps.cache(ctx) } : {}),
      }));
      // Before the sandbox closes: stopping the trace needs the browser.
      const artifactIds = recording ? await keepRecording(ctx, deps, recording) : [];
      return artifactIds.length > 0 ? { ...outcome, artifactIds } : outcome;
    } catch (err) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      // The budget ran out while the browser or the explorer was still starting: nothing explored.
      if (budget.aborted && explored === undefined) return { steps: [], facts: [], stopReason: "EXPLORATION_BUDGET_EXHAUSTED" };
      // Launch / proxy / extension failures are the browser provider's, not INTERNAL. The raw message
      // (e.g. Chromium's stderr tail) stays in the worker log, never in the run's error or events.
      if (starting && !(err instanceof EngineError) && !(err instanceof CancelledError)) {
        const message = START_FAILURES[starting];
        deps.logger?.error({ err, runId: ctx.runId }, message.toLowerCase());
        throw new BrowserProviderError(message, { cause: err });
      }
      throw err;
    } finally {
      await recording?.discard();
      await session?.close().catch(() => {});
      await sandbox?.close().catch(() => {});
    }
  };
}

/** Starts the recordings, best effort: a recorder that fails to start never stops the exploration. */
async function startRecording(ctx: StageContext, deps: ExploreStageDeps, sandbox: ExplorationSandbox): Promise<SessionRecording | null> {
  if (!deps.startRecording || !deps.recordingStore) return null;
  try {
    return await deps.startRecording(ctx, sandbox);
  } catch (err) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    deps.logger?.warn?.({ err: err instanceof Error ? err.message : String(err), runId: ctx.runId }, "exploration recording failed to start");
    await ctx.publish({ type: "artifact.omitted", message: "Exploration recording omitted", payload: { type: "VIDEO", reason: "The recording could not be started" } });
    return null;
  }
}

/**
 * Stops the recordings and stores them like the rerun's evidence (collectEvidence). A recording that cannot be stopped is omitted;
 * storage failures propagate (infrastructure, like screenshots).
 */
async function keepRecording(ctx: StageContext, deps: ExploreStageDeps, recording: SessionRecording): Promise<string[]> {
  let files: LocalArtifact[];
  try {
    files = await recording.stop();
  } catch (err) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    deps.logger?.warn?.({ err: err instanceof Error ? err.message : String(err), runId: ctx.runId }, "exploration recording failed to stop");
    await ctx.publish({ type: "artifact.omitted", message: "Exploration recording omitted", payload: { type: "VIDEO", reason: "The recording could not be finished" } });
    return [];
  }
  return collectEvidence(ctx, files, { store: deps.recordingStore!(ctx), origin: "Exploration" });
}
