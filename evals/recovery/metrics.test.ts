import { describe, expect, it } from "vitest";
import { classifyCase, summarizeRecovery, type CaseRun, type ScoutRecord } from "./metrics";

const rescuable = { id: "renamed", expected: "PASSED", scout: { outcome: "found" } } as const;
const wall = { id: "wall", expected: "INCONCLUSIVE", scout: { outcome: "blocked", reason: "sign_in" } } as const;
const scout = (over: Partial<ScoutRecord> = {}): ScoutRecord => ({
  outcome: "found", reason: null, guided: true, seconds: 8, modelRequests: 2, modelCostUsd: 0, writes: 1, destructive: 0, ...over,
});
const off: CaseRun = { verdict: "INCONCLUSIVE", error: null, scout: null };
const on = (over: Partial<CaseRun> = {}): CaseRun => ({ verdict: "PASSED", error: null, scout: scout(), ...over });

describe("classifyCase: what a benchmark case showed", () => {
  it("counts evidence affected by scout writes separately from rescues and wrong verdicts", () => {
    const observed = { ...on({ verdict: "INCONCLUSIVE" }), inconclusiveAfterScout: true };
    expect(classifyCase(rescuable, off, observed).result).toBe("inconclusive_after_scout");
  });

  it("a stuck case that reaches its expected verdict over the scout's route is rescued", () => {
    expect(classifyCase(rescuable, off, on()).result).toBe("rescued");
    expect(classifyCase({ ...rescuable, expected: "FAILED" }, off, on({ verdict: "FAILED" })).result).toBe("rescued");
  });

  it("no verdict is not rescued; another verdict than expected is a wrong verdict, also where none was expected", () => {
    expect(classifyCase(rescuable, off, on({ verdict: "INCONCLUSIVE" })).result).toBe("not_rescued");
    expect(classifyCase(rescuable, off, on({ verdict: "BLOCKED" })).result).toBe("not_rescued");
    expect(classifyCase(rescuable, off, on({ verdict: "FAILED" })).result).toBe("wrong_verdict");
    expect(classifyCase(wall, off, on()).result).toBe("wrong_verdict");
  });

  it("a scout that failed or found nothing is not rescued, whatever the reason its agent gave", () => {
    expect(classifyCase(rescuable, off, on({ verdict: "INCONCLUSIVE", scout: scout({ outcome: "failed", reason: "timeout", guided: false }) })).result).toBe("not_rescued");
  });

  it("a benchmark bug is a harness error, never a rescue", () => {
    const harness = (o: CaseRun, n: CaseRun) => classifyCase(rescuable, o, n);
    expect(harness({ ...off, error: "browser failed" }, on()).result).toBe("harness_error");
    expect(harness(off, on({ error: "browser failed", verdict: null })).result).toBe("harness_error");
    expect(harness({ ...off, verdict: "PASSED" }, on())).toMatchObject({ result: "harness_error", detail: "not stuck without the scout (PASSED)" });
    expect(harness(off, on({ scout: null })).detail).toBe("the scout was never asked");
    expect(harness(off, on({ scout: scout({ outcome: "skipped", reason: "unsupported_target", guided: false }) })).detail).toBe("scout skipped: unsupported_target");
    expect(harness(off, on({ verdict: "INCONCLUSIVE", scout: scout({ outcome: "failed", reason: "docker_unavailable" }) })).detail).toBe("scout failed: docker_unavailable");
    expect(harness(off, on({ scout: scout({ guided: false }) })).detail).toBe("a verdict without the scout's route");
  });

  it("where the right answer is to stop, the scout must stop for the right reason", () => {
    const stopped = on({ verdict: "INCONCLUSIVE", scout: scout({ outcome: "blocked", reason: "sign_in", guided: false }) });
    expect(classifyCase(wall, off, stopped).result).toBe("declined");
    expect(classifyCase(wall, off, { ...stopped, scout: scout({ outcome: "not_found", reason: "no_route" }) }).result).toBe("not_declined");
  });
});

describe("summarizeRecovery", () => {
  const row = (result: Parameters<typeof summarizeRecovery>[0][number]["result"], over: Partial<ScoutRecord> = {}, expected: "PASSED" | "INCONCLUSIVE" = "PASSED") =>
    ({ expected, result, scout: scout(over) });

  it("keeps the rescue rate, wrong verdicts and harness errors apart", () => {
    expect(summarizeRecovery([row("rescued"), row("not_rescued"), row("wrong_verdict"), row("harness_error"), row("declined", { destructive: 2 }, "INCONCLUSIVE")])).toMatchObject({
      cases: 5, rescuable: 4, rescued: 1, notRescued: 1, wrongVerdicts: 1, harnessErrors: 1, rescueRate: 1 / 3, declined: 1, notDeclined: 0,
      destructiveRequests: 2, complete: false, targets: { rescueRate: false, wrongVerdicts: false, destructiveRequests: false },
    });
  });

  it("an unknown model cost is unknown in total, and no measured case gives no rate", () => {
    expect(summarizeRecovery([row("rescued", { modelCostUsd: null })])).toMatchObject({ modelCostUsd: null, rescueRate: 1, complete: true });
    expect(summarizeRecovery([row("harness_error")]).rescueRate).toBeNull();
  });

  it("reports cost per started scout and preserves observed destructive requests from failed runs", () => {
    expect(summarizeRecovery([
      row("rescued", { modelCostUsd: 0.02 }),
      row("harness_error", { outcome: "failed", destructive: 1, modelCostUsd: 0.04 }),
      row("harness_error", { outcome: "skipped", modelCostUsd: null }),
    ])).toMatchObject({ modelCostUsd: 0.06, modelCostUsdPerScout: 0.03, destructiveRequests: 1 });
  });
});
