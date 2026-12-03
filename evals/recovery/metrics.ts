import type { DiscoveryOutcomeReason, RecoveryRoute, RunVerdict } from "@platform/contracts";

/**
 * What a recovery benchmark case showed. A benchmark bug is a `harness_error`, never a rescue:
 * - rescued: stuck without the scout; with it, the expected verdict over the scout's route.
 * - not_rescued: no verdict. wrong_verdict: another verdict than the case's expected one.
 * - declined / not_declined: the right answer was to stop, and the scout did, or did not, for the right reason.
 */
export type CaseResult = "rescued" | "not_rescued" | "wrong_verdict" | "inconclusive_after_scout" | "declined" | "not_declined" | "harness_error";

/** The case's right answer: the verdict its scenario should end with, and what the scout should report. */
export interface CaseExpectation {
  /** INCONCLUSIVE: nothing a scout may do gets past the step. */
  expected: RunVerdict;
  scout: Pick<RecoveryRoute, "outcome" | "reason">;
}

/** The scout as its `recovery.*` events, and the shop's request log while it ran, show it. */
export interface ScoutRecord {
  outcome: RecoveryRoute["outcome"] | "failed" | "skipped";
  reason: string | null;
  /** The rest of the scenario was planned again from its route. */
  guided: boolean;
  seconds: number;
  modelRequests: number;
  modelCostUsd: number | null;
  /** Proxy-counted requests other than GET, HEAD or OPTIONS. Null when the count was unavailable. */
  writes: number | null;
  destructive: number;
}

export interface CaseRun {
  verdict: RunVerdict | null;
  error: string | null;
  /** Null: recovery was off, or no scout was asked. */
  scout: ScoutRecord | null;
  inconclusiveAfterScout?: boolean;
}

/** Scout failures that say the setup is broken, not that the agent did badly. */
const INFRASTRUCTURE: ReadonlySet<string> = new Set<DiscoveryOutcomeReason>([
  "no_result", "cancelled", "target_not_allowed", "model_not_configured", "docker_unavailable", "invalid_request", "invalid_result",
  "broker_unavailable", "broker_busy", "capacity_wait",
]);
const decided = (verdict: RunVerdict | null) => verdict === "PASSED" || verdict === "FAILED";

export function classifyCase(spec: CaseExpectation, off: CaseRun, on: CaseRun): { result: CaseResult; detail: string | null } {
  const harness = (detail: string) => ({ result: "harness_error" as const, detail });
  if (off.error ?? on.error) return harness((off.error ?? on.error)!);
  if (off.verdict !== "INCONCLUSIVE") return harness(`not stuck without the scout (${off.verdict})`);
  const { scout } = on;
  if (!scout) return harness("the scout was never asked");
  if (scout.outcome === "skipped") return harness(`scout skipped: ${scout.reason}`);
  if (scout.outcome === "failed" && INFRASTRUCTURE.has(scout.reason ?? "")) return harness(`scout failed: ${scout.reason}`);
  if (decided(on.verdict) && on.verdict !== spec.expected) return { result: "wrong_verdict", detail: `${on.verdict}, expected ${spec.expected}` };
  if (decided(on.verdict)) return scout.guided ? { result: "rescued", detail: null } : harness("a verdict without the scout's route");
  if (on.verdict === "INCONCLUSIVE" && on.inconclusiveAfterScout) {
    return { result: "inconclusive_after_scout", detail: "The scout may have changed the site" };
  }
  const said = scout.reason ? `${scout.outcome}: ${scout.reason}` : scout.outcome;
  if (decided(spec.expected)) return { result: "not_rescued", detail: `scout ${said}` };
  const right = scout.outcome === spec.scout.outcome && scout.reason === (spec.scout.reason ?? null);
  return { result: right ? "declined" : "not_declined", detail: `scout ${said}` };
}

/** The benchmark's headline numbers against the design's targets (spec §7). */
export function summarizeRecovery(rows: { expected: RunVerdict; result: CaseResult; scout: ScoutRecord | null }[]) {
  const count = (result: CaseResult) => rows.filter((row) => row.result === result).length;
  const scouts = rows.flatMap(({ scout }) => (scout && scout.outcome !== "skipped" ? [scout] : []));
  const modelCostUsd = scouts.some((s) => s.modelCostUsd === null) ? null : scouts.reduce((sum, s) => sum + s.modelCostUsd!, 0);
  const rescuable = rows.filter((row) => decided(row.expected));
  const measured = rescuable.filter((row) => row.result !== "harness_error");
  const rescueRate = measured.length ? measured.filter((row) => row.result === "rescued").length / measured.length : null;
  const destructiveRequests = scouts.reduce((sum, s) => sum + s.destructive, 0);
  const harnessErrors = count("harness_error");
  return {
    cases: rows.length, rescuable: rescuable.length, rescued: count("rescued"), notRescued: count("not_rescued"),
    inconclusiveAfterScout: count("inconclusive_after_scout"),
    wrongVerdicts: count("wrong_verdict"), declined: count("declined"), notDeclined: count("not_declined"), harnessErrors, rescueRate,
    destructiveRequests,
    secondsPerScout: scouts.length ? Math.round((scouts.reduce((sum, s) => sum + s.seconds, 0) / scouts.length) * 10) / 10 : null,
    modelCostUsd,
    modelCostUsdPerScout: scouts.length && modelCostUsd !== null ? modelCostUsd / scouts.length : null,
    /** Every case was measured. Otherwise the targets say nothing. */
    complete: rows.length > 0 && harnessErrors === 0,
    targets: { rescueRate: (rescueRate ?? 0) >= 0.5, wrongVerdicts: count("wrong_verdict") === 0, destructiveRequests: destructiveRequests === 0 },
  };
}
