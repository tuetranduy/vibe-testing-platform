import { describe, expect, it } from "vitest";
import { RecoveryRouteSchema, RecoveryScoutInputSchema } from "./recovery";
import { TestEventSchema } from "./events";

const session = { cookies: [], origins: [] };
const input = {
  schemaVersion: "recovery.v1", runId: "run_1", startUrl: "https://shop.example.com/checkout", live: true, session,
  goal: "Reach the payment section of checkout",
  done: ["Open the cart"], failed: { description: "Click Continue", error: "Element not found" },
  remaining: [{ description: "Pay now", destructive: true }], values: [{ key: "email", field: "Email", value: "a@example.com" }],
};
const found = { outcome: "found", steps: [{ action: "click", control: "button 'Continue'", path: "/checkout" }] };

describe("RecoveryScoutInputSchema", () => {
  it("accepts a query string in startUrl but rejects a fragment", () => {
    expect(RecoveryScoutInputSchema.safeParse({ ...input, startUrl: "https://shop.example.com/checkout?step=2" }).success).toBe(true);
    expect(RecoveryScoutInputSchema.safeParse({ ...input, startUrl: "https://shop.example.com/checkout#pay" }).success).toBe(false);
  });

  it("rejects live with an http startUrl", () => {
    expect(RecoveryScoutInputSchema.safeParse({ ...input, startUrl: "http://127.0.0.1:4599/checkout" }).success).toBe(false);
    const { live: _live, ...fixture } = input;
    expect(RecoveryScoutInputSchema.safeParse({ ...fixture, startUrl: "http://127.0.0.1:4599/checkout" }).success).toBe(true);
    expect(RecoveryScoutInputSchema.safeParse(fixture).success).toBe(false);
  });

  it("rejects a session over 12 KB serialized", () => {
    const big = { cookies: [], origins: [{ origin: "https://shop.example.com", localStorage: [{ name: "k", value: "x".repeat(12 * 1024) }] }] };
    expect(RecoveryScoutInputSchema.safeParse({ ...input, session: big }).success).toBe(false);
  });
});

describe("RecoveryRouteSchema", () => {
  it("route found requires steps; not_found requires a reason and no steps", () => {
    expect(RecoveryRouteSchema.safeParse(found).success).toBe(true);
    expect(RecoveryRouteSchema.safeParse({ outcome: "found", steps: [] }).success).toBe(false);
    expect(RecoveryRouteSchema.safeParse({ outcome: "not_found", steps: [], reason: "no_route" }).success).toBe(true);
    expect(RecoveryRouteSchema.safeParse({ outcome: "not_found", steps: [] }).success).toBe(false);
    expect(RecoveryRouteSchema.safeParse({ outcome: "not_found", steps: found.steps, reason: "no_route" }).success).toBe(false);
  });

  it("route step rejects control text with control characters", () => {
    expect(RecoveryRouteSchema.safeParse({ ...found, steps: [{ ...found.steps[0], control: "button\u0007 'x'" }] }).success).toBe(false);
  });
});

describe("recovery events", () => {
  const envelope = { id: "e1", runId: "run_1", sequence: 1, timestamp: "2026-11-26T10:00:00.000Z", stage: "EXPLORING", message: "m" };
  const ids = { scenarioId: "SC-1", stepId: "S-2" };
  const parse = (type: string, payload: unknown) => TestEventSchema.safeParse({ ...envelope, type, payload }).success;

  it("TestEventSchema parses each recovery.* event and rejects recovery.skipped with reason \"other\"", () => {
    expect(parse("recovery.started", { ...ids, engine: "browser_use" })).toBe(true);
    expect(parse("recovery.completed", { ...ids, outcome: "found", stepCount: 2, sessionTruncated: true })).toBe(true);
    expect(parse("recovery.failed", { ...ids, reason: "timeout" })).toBe(true);
    expect(parse("recovery.skipped", { ...ids, reason: "no_budget" })).toBe(true);
    expect(parse("recovery.skipped", { ...ids, reason: "other" })).toBe(false);
    expect(parse("recovery.started", { scenarioId: "SC-9", stepId: "S-2", engine: "browser_use" })).toBe(false);
  });
});
