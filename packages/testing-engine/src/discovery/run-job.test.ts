import type { DiscoveryResult } from "@platform/contracts";
import { describe, expect, it } from "vitest";
import { mergeAgentResults } from "./run-job.js";

const candidate = {
  title: "Open the cart", goal: "A shopper opens the cart from the header.", rationale: "Cart link seen.",
  relevantPaths: ["/cart"], expectedBehavior: ["The cart page opens"], negativeCases: [],
};
const stats = { agentSteps: 2, modelRequests: 2, durationMs: 1000, inputTokens: 1, outputTokens: 1, modelCostUsd: null };

describe("mergeAgentResults", () => {
  it("adds up the agents' candidate counts and drop reasons", () => {
    const merged = mergeAgentResults("run_1", [
      { status: "fulfilled", value: { schemaVersion: "discovery.v1", runId: "run_1", status: "COMPLETED", reason: "ok", candidates: [candidate],
        statistics: { ...stats, agentCandidates: 3, droppedByReason: { unsafe_text: 2 } } } },
      { status: "fulfilled", value: { schemaVersion: "discovery.v1", runId: "run_1", status: "PARTIAL", reason: "no_valid_candidates", candidates: [],
        statistics: { ...stats, agentCandidates: 2, droppedByReason: { unsafe_text: 1, path_not_observed: 1 } } } },
    ] as PromiseSettledResult<DiscoveryResult>[]);
    expect(merged.statistics).toMatchObject({ agentCandidates: 5, droppedByReason: { unsafe_text: 3, path_not_observed: 1 } });
  });

  it("leaves the counts null when no agent reported them", () => {
    const merged = mergeAgentResults("run_1", [
      { status: "fulfilled", value: { schemaVersion: "discovery.v1", runId: "run_1", status: "COMPLETED", reason: "ok", candidates: [candidate], statistics: stats } },
      { status: "fulfilled", value: { schemaVersion: "discovery.v1", runId: "run_1", status: "PARTIAL", reason: "timeout", candidates: [], statistics: stats } },
    ] as PromiseSettledResult<DiscoveryResult>[]);
    expect(merged.statistics).toMatchObject({ agentCandidates: null, droppedByReason: null });
  });
});
