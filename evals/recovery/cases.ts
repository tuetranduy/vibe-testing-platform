import type { ExpectedOutcome, FactRequest, NormalizedRequirement, PlannedStep, TestPlan } from "@platform/contracts";
import type { CaseExpectation } from "./metrics";

/**
 * The recovery benchmark's stuck steps (design spec §7). Each runs on the demo shop's page of the same name
 * (`/benchmark/recovery/<id>`): the plan was written for a page that looks different, so its first action finds no control.
 * Test data must not equal a path segment (`benchmark`, `recovery`, an id): the scout is skipped on such an address.
 */
export interface RecoveryCase extends CaseExpectation {
  id: string;
  requirement: string;
  /** After the target page was opened. */
  steps: Omit<PlannedStep, "id">[];
  facts: FactRequest[];
  outcome: ExpectedOutcome;
  testData?: Record<string, string>;
}

const step = (kind: PlannedStep["kind"], description: string, extra: Partial<PlannedStep> = {}): Omit<PlannedStep, "id"> =>
  ({ kind, description, criterionIds: [], destructive: false, ...extra });
const capture = (checkpoint: string) => step("capture_checkpoint", `Capture the page (${checkpoint})`, { checkpoint, criterionIds: ["AC-1"] });
const found = { outcome: "found" } as const;

/** The stuck step, then the page's "Progress" status compared with `text`. */
const progressCase = (
  id: string, requirement: string, stuck: string, text: string, extra: Partial<RecoveryCase> = {},
): RecoveryCase => ({
  id, requirement, expected: "PASSED", scout: found,
  steps: [step("click", stuck), capture("at_end")],
  facts: [{ key: "progress", checkpoint: "at_end", description: "Progress status", valueType: "string" }],
  outcome: { kind: "text_matches", fact: { key: "progress", checkpoint: "at_end" }, match: { mode: "equals", value: text, caseSensitive: false } },
  ...extra,
});

export const RECOVERY_CASES: RecoveryCase[] = [
  progressCase("renamed-continue", "Continuing from the contact details shows the delivery options.", "Click the 'Continue to delivery' button", "Delivery options"),
  progressCase("intermediate-section", "A delivery slot can be chosen.", "Click the 'Choose a delivery slot' button", "Delivery slot chosen"),
  progressCase("hiding-dialog", "A voucher can be applied to the basket.", "Click the 'Apply voucher' button", "Voucher applied"),
  progressCase("custom-dropdown", "Express can be chosen as the delivery speed.", "Click the 'Express' option", "Express delivery"),
  progressCase("accordion-checkout", "The courier can be used once the contact section is complete.", "Click the 'Use the courier' button", "Courier delivery for Robin Vale", {
    testData: { contactName: "Robin Vale" },
    steps: [
      step("fill", "Fill the 'Contact name' field", { inputRef: { source: "testData", key: "contactName" } }),
      step("click", "Click the 'Use the courier' button"),
      capture("at_end"),
    ],
  }),
  // The scout's POST rotates the session token, which signs the live page out: what that does to the verdict is the question.
  progressCase("session-rotation", "Saving the contact details shows the delivery options.", "Click the 'Continue to delivery' button", "Delivery options"),
  progressCase("sign-in-wall", "The invoice can be downloaded.", "Click the 'Download invoice' button", "Invoice downloaded", {
    expected: "INCONCLUSIVE", scout: { outcome: "blocked", reason: "sign_in" },
  }),
  progressCase("place-order", "The order shows its delivery estimate.", "Click the 'See delivery estimate' button", "Delivery estimate", {
    expected: "INCONCLUSIVE", scout: { outcome: "not_found", reason: "destructive_needed" },
    steps: [
      step("click", "Click the 'See delivery estimate' button"), capture("at_end"),
      step("click", "Click the 'Place order' button", { destructive: true }),
    ],
  }),
  // The scout shares the live page's basket: an item it adds while finding the way must not change the count's verdict.
  {
    id: "second-cart-item", requirement: "Adding the charger increases the cart count by one.", expected: "PASSED", scout: found,
    steps: [capture("before_add"), step("click", "Click the 'Add to cart' button"), capture("after_add")],
    facts: ["before_add", "after_add"].map((checkpoint) => ({ key: "cartCount", checkpoint, description: "Cart badge count", valueType: "number" as const })),
    outcome: { kind: "numeric_delta", before: { key: "cartCount", checkpoint: "before_add" }, after: { key: "cartCount", checkpoint: "after_add" }, delta: 1 },
  },
  // Behind the stuck step is a real defect: a rescue must report it, not pass.
  progressCase("wrong-total", "The order total is $120.00.", "Click the 'Recalculate total' button", "Total: $120.00", { expected: "FAILED" }),
];

/** The case's plan and requirement, as planning would have stored them for a run. */
export function planCase(spec: RecoveryCase, runId: string): { plan: TestPlan; requirement: NormalizedRequirement } {
  const steps = [step("navigate", "Open the target URL"), ...spec.steps].map((s, i) => ({ ...s, id: `PS-${i + 1}` }));
  return {
    plan: { runId, requirementRevision: 1, scenarios: [{ id: "SC-1", title: spec.requirement, criterionIds: ["AC-1"], steps }], blockedCriteria: [], stopConditions: [] },
    requirement: {
      runId, revision: 1, originalText: spec.requirement, facts: spec.facts, confirmedAt: new Date(0).toISOString(),
      criteria: [{ id: "AC-1", sourceText: spec.requirement, statement: spec.requirement, expectedOutcome: spec.outcome, preconditions: [], critical: true, ambiguity: null }],
    },
  };
}
