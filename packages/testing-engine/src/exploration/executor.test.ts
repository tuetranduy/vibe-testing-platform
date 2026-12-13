import { FakeTransport, LlmClient } from "@platform/llm";
import { createStepReviewer } from "./step-review";
import { createReplanner } from "./replanner";
import { INVENTORY_SCRIPT } from "../survey/inventory";
import {
  BrowserProviderError,
  CancelledError,
  ExplorationStepSchema,
  MAX_RECOVERY_REQUEST_BYTES,
  RecoveryScoutInputSchema,
  ModelProviderError,
  StorageError,
  ObservedFactSchema,
  type CachedElement,
  type ElementRef,
  type ExplorationStep,
  type NormalizedRequirement,
  type ObservedFact,
  type PlannedStep,
  type RecoveryResult,
  type RecoveryScoutInput,
  type StoredTestRunRequest,
  type TestPlan,
} from "@platform/contracts";
import {
  ExplorerSessionClosedError,
  ExplorerTransientError,
  NavigationBlockedError,
  type ActResult,
  type ExplorerSession,
  type NavigationBlock,
  type ObservedElement,
} from "@platform/stagehand-adapter/browser-explorer";
import { createRunRedactor } from "@platform/security";
import type { Page } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import type { ZodType } from "zod";
import type { EventDraft, StageContext } from "../orchestrator/stages";
import { fieldLabel, pagePath, namedControl, quotedNames, runExploration, type ExplorationStore, type RecorderPort } from "./executor";
import type { FieldFacts, InputGenerator, InputRequest } from "./input-generator";
import type { CriterionJudge, JudgeRequest } from "./judge";
import { factFromReadings, type FactCaptureInput } from "./fact-reader";
import { observeCacheKey, type CacheWhere, type ObserveCache } from "./observe-cache";
import { CANDIDATES } from "../survey/interactive";
import { SIGN_IN_STATE_SCRIPT } from "./sign-in-prompt";
import { SITE_ERROR_SCRIPT } from "./site-error";
import type { ReplanInput, Replanner } from "./replanner";
import type { RecoveryScoutDeps } from "./executor";
import { recoveryJobLine } from "./recovery-scout";
import { DiscoveryPortError } from "../discovery/port";
import type { WayThere, WayThereRequest } from "./way-there";

// ---------------------------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------------------------

const SECRET = "Sup3r-Secret-Value!";
const TARGET = "https://shop.test/products/1";
const USAGE = { model: "fake-model", inputTokens: 100, outputTokens: 10, cacheHit: null };
const FIELD: FieldFacts = { tag: "input", type: "text", name: null, label: null, placeholder: null, autocomplete: null, maxLength: null, min: null, max: null, pattern: null, options: [] };

type Call = { op: "navigate" | "observe" | "act" | "actOn" | "extract" | "screenshot" | "close"; arg: unknown };

interface FakeSessionScript {
  navigate?: (url: string) => Promise<void> | void;
  observe?: (instruction: string, n: number) => Promise<ObservedElement[]> | ObservedElement[];
  actOn?: (el: ObservedElement, n: number) => Promise<Partial<ActResult>> | Partial<ActResult>;
  extract?: (instruction: string) => Promise<unknown> | unknown;
  waitForLoadState?: (state: string) => Promise<void> | void;
}

class FakeSession implements ExplorerSession {
  readonly calls: Call[] = [];
  closed = false;
  url = "about:blank";
  observeCount = 0;
  actOnCount = 0;
  /** `page.waitForLoadState` calls, as [state, timeout]. */
  readonly loadStates: [string, number | undefined][] = [];
  readonly page: Page;

  /** The page's request listeners (`request`, `requestfinished`, `requestfailed`). */
  readonly listeners = new Map<string, Set<(r: unknown) => void>>();
  readonly mainFrame = {};

  /** Starts a request on the page (as a click's fetch would); returns its `finish()`. */
  startRequest(opts: { resourceType?: string; inIframe?: boolean; method?: string } = {}): () => void {
    const request = {
      resourceType: () => opts.resourceType ?? "fetch",
      method: () => opts.method ?? "GET",
      frame: () => (opts.inIframe ? {} : this.mainFrame),
    };
    for (const l of this.listeners.get("request") ?? []) l(request);
    return () => {
      for (const l of this.listeners.get("requestfinished") ?? []) l(request);
    };
  }

  constructor(private readonly script: FakeSessionScript = {}) {
    const self = this;
    this.page = {
      url: () => self.url,
      isClosed: () => false,
      mainFrame: () => self.mainFrame,
      on: (event: string, l: (r: unknown) => void) => {
        if (!self.listeners.has(event)) self.listeners.set(event, new Set());
        self.listeners.get(event)!.add(l);
      },
      off: (event: string, l: (r: unknown) => void) => void self.listeners.get(event)?.delete(l),
      waitForLoadState: async (state: string, opts?: { timeout?: number }) => {
        self.loadStates.push([state, opts?.timeout]);
        await self.script.waitForLoadState?.(state);
      },
    } as unknown as Page;
  }

  async navigate(url: string) {
    this.calls.push({ op: "navigate", arg: url });
    await this.script.navigate?.(url);
    this.url = url;
    return { url };
  }

  async observe(instruction: string) {
    this.calls.push({ op: "observe", arg: instruction });
    const n = this.observeCount++;
    const elements = this.script.observe
      ? await this.script.observe(instruction, n)
      : [{ selector: `xpath=/html[1]/body[1]/el[${n + 1}]`, description: "an element", method: "click", arguments: [] }];
    return { elements, llm: USAGE };
  }

  async act(instruction: string): Promise<ActResult> {
    this.calls.push({ op: "act", arg: instruction });
    return { success: true, message: "done", element: null, navigationBlocks: [], llm: USAGE };
  }

  async actOn(element: ObservedElement): Promise<ActResult> {
    this.calls.push({ op: "actOn", arg: element });
    const n = this.actOnCount++;
    const res = (await this.script.actOn?.(element, n)) ?? {};
    return { success: true, message: "clicked", element, navigationBlocks: [], llm: null, ...res };
  }

  async extract<T>(instruction: string, schema: ZodType<T>) {
    this.calls.push({ op: "extract", arg: instruction });
    const data = schema.parse(await this.script.extract?.(instruction));
    return { data, llm: USAGE };
  }

  async screenshot(options?: { fullPage?: boolean }) {
    this.calls.push({ op: "screenshot", arg: options ?? null });
    return Buffer.from("\x89PNG fake");
  }

  async close() {
    this.calls.push({ op: "close", arg: null });
    this.closed = true;
  }

  ops() {
    return this.calls.map((c) => c.op);
  }
}

interface FakeRecorderOptions {
  /** Accessibility facts per selector (default: no role, named "Add to cart"; a field or a button only when a test says so). */
  describe?: (selector: string) => { role: string | null; name: string | null; text: string | null };
  /** DOM readings per fact key (default: equal to the model value). */
  dom?: Record<string, unknown>;
  /** Whether a selector matches exactly one element (default: every selector does). */
  unique?: (selector: string) => boolean;
  /** DOM readings per located element's selector (ahead of `dom`). */
  readings?: Record<string, unknown>;
  /** How the recorder chose an option (default: a native select). */
  selectMethod?: "select" | "choose";
}

function fakeRecorder(opts: FakeRecorderOptions = {}) {
  const fills: { selector: string; value: string }[] = [];
  const selects: { selector: string; value: string }[] = [];
  const captures: FactCaptureInput[] = [];
  const ref = (selector: string): ElementRef => ({ candidates: [{ strategy: "xpath", selector }], chosenIndex: 0, framePath: [] });
  const recorder: RecorderPort = {
    async describe(_page, selector) {
      return opts.describe?.(selector) ?? { role: null, name: "Add to cart", text: "Add to cart" };
    },
    async record(_page, selector) {
      if (opts.unique && !opts.unique(selector)) throw new Error("recorder: selector must match exactly one element (matched 0)");
      return ref(selector);
    },
    async fill(_page, selector, value) {
      fills.push({ selector, value });
    },
    async select(_page, selector, value) {
      selects.push({ selector, value });
      return opts.selectMethod;
    },
    async captureFact(_page, input) {
      captures.push(input);
      const at = input.element ? (input.element.candidates[0] as { selector?: string }).selector : undefined;
      const reading = at !== undefined && opts.readings && Object.hasOwn(opts.readings, at) ? opts.readings[at] : (opts.dom?.[input.key] ?? input.modelValue);
      const dom = input.element && input.mode ? { value: reading as never, read: { element: input.element, mode: input.mode } } : null;
      return factFromReadings({ key: input.key, checkpoint: input.checkpoint, stepId: input.stepId, modelValue: input.modelValue, dom });
    },
  };
  return { recorder, fills, selects, captures };
}

/** A search on the fake page: each attempt observes the field (el[1], el[3], …), then its Search button (el[2], …). */
const searchRoles = (selector: string) => {
  const n = Number(/el\[(\d+)\]$/.exec(selector)?.[1] ?? 0);
  return n % 2 === 1 ? { role: "searchbox", name: "Search products", text: null } : { role: "button", name: "Search", text: "Search" };
};

function memoryStore() {
  const steps: ExplorationStep[] = [];
  const facts: ObservedFact[] = [];
  const screenshots: { png: Buffer; sensitivity: string; fileName: string }[] = [];
  const store: ExplorationStore = {
    async saveStep(step) {
      steps.push(ExplorationStepSchema.parse(step));
    },
    async saveFact(fact) {
      facts.push(ObservedFactSchema.parse(fact));
    },
    async saveScreenshot(input) {
      screenshots.push(input);
      return { artifactId: `art_${screenshots.length}` };
    },
  };
  return { store, steps, facts, screenshots };
}

interface CtxOptions {
  options?: Partial<StoredTestRunRequest["options"]>;
  environment?: "staging" | "production";
  secrets?: Record<string, string>;
  testData?: Record<string, string | number | boolean | null>;
  targetUrl?: string;
}

function fakeCtx(o: CtxOptions = {}) {
  const run = new AbortController();
  const budget = new AbortController();
  const events: EventDraft[] = [];
  const cleanups: (() => unknown)[] = [];
  const secrets = o.secrets ?? {};
  // The run's redactor: key-based only; secret values are kept (2026-10-07).
  const redact = createRunRedactor();
  const ctx: StageContext = {
    runId: "run_exec",
    tenantId: "t_default",
    request: {
      targetUrl: o.targetUrl ?? TARGET,
      requirement: "Add iPhone 17 Pro to the cart; the cart count increases.",
      environment: o.environment ?? "staging",
      browser: "chromium",
      testData: o.testData ?? {},
      secretNames: Object.keys(secrets),
      options: {
        maxExplorationSteps: 40,
        maxRunSeconds: 300,
        generatePlaywright: true,
        rerunGeneratedTest: true,
        autoConfirmCriteria: true,
        allowDestructiveActions: false,
        additionalAllowedHosts: [],
        ...o.options,
      },
    },
    signal: run.signal,
    deadlineAt: null,
    budgets: { explorationMs: 60_000, rerunMs: 30_000 },
    secrets: { names: Object.keys(secrets), get: (n) => secrets[n] },
    redact,
    publish: async (e) => void events.push(e),
    addCleanup: (fn) => void cleanups.push(fn),
    boundary: async () => {
      if (run.signal.aborted) throw run.signal.reason;
    },
    budgetSignal: () => budget.signal,
    now: () => new Date("2026-09-26T10:00:00.000Z"),
    llm: null, // the executor makes no model call of its own (the explorer does, through the stage)
  };
  return { ctx, run, budget, events, cleanups };
}

let seq = 0;
const step = (kind: PlannedStep["kind"], description: string, extra: Partial<PlannedStep> = {}): PlannedStep => ({
  id: `PS-${++seq}`,
  kind,
  description,
  criterionIds: [],
  destructive: false,
  ...extra,
});

function planOf(...steps: PlannedStep[]): TestPlan {
  seq = 0;
  return {
    runId: "run_exec",
    requirementRevision: 1,
    scenarios: [{ id: "SC-1", title: "scenario", criterionIds: ["AC-1"], steps: steps.map((s, i) => ({ ...s, id: `PS-${i + 1}` })) }],
    blockedCriteria: [],
    stopConditions: [],
  };
}

function requirementWith(facts: NormalizedRequirement["facts"], outcome?: NormalizedRequirement["criteria"][number]["expectedOutcome"]): NormalizedRequirement {
  return {
    runId: "run_exec",
    revision: 1,
    originalText: "Add iPhone 17 Pro to the cart; the cart count increases.",
    criteria: [
      {
        id: "AC-1",
        sourceText: "the cart count increases",
        statement: "The cart count increases",
        expectedOutcome: outcome ?? { kind: "semantic", description: "the cart count increases" },
        preconditions: [],
        critical: true,
        ambiguity: null,
      },
    ],
    facts,
    confirmedAt: "2026-09-26T09:59:00.000Z",
  };
}

const cartFact = { key: "cartCount", checkpoint: "after_add", description: "Cart badge count", valueType: "number" as const };

const summary = (steps: ExplorationStep[]) =>
  steps.map((s) => [s.index, s.kind, s.plannedStepId, s.outcome, s.onGoldenPath]);

// ---------------------------------------------------------------------------------------------

describe("runExploration (fake explorer)", () => {
  it("reviews a successful Checkout on /cart, replans from the terms dialog, and executes the repaired path (KI-082)", async () => {
    const { ctx, events } = fakeCtx({ targetUrl: "https://shop.test/cart" });
    let modal = false;
    const actions: string[] = [];
    const session = new FakeSession({
      observe: (instruction) => [{ selector: instruction, description: instruction, method: "click", arguments: [] }],
      actOn: (el) => {
        actions.push(el.selector);
        if (el.selector === "Click Checkout" && actions.length === 1) modal = true;
        if (el.selector === "Close dialog") modal = false;
        return {};
      },
    });
    Object.assign(session.page, { frames: () => [{ evaluate: async () => ({ title: "Cart", html: modal ? '<div role="dialog">Terms of service: Please accept the terms of service before the next step</div>' : '<input type="checkbox" id="agree">', dialogs: modal ? ["Terms of service: Please accept the terms of service before the next step"] : [] }) }] });
    const onTrack = { verdict: "on_track", observation: "Ready", reason: "The next step applies" };
    const reviewTransport = new FakeTransport().enqueue({ json: onTrack }, { json: { verdict: "off_track", observation: "Terms of service: Please accept the terms of service before the next step", reason: "Checkout was refused" } }, ...Array.from({ length: 4 }, () => ({ json: onTrack })));
    const replanTransport = new FakeTransport().enqueue({ json: { steps: ["Close dialog", "Tick agree", "Click Checkout", "Checkout as Guest"].map((description) => ({ kind: "click", description, criterionIds: [], destructive: false, inputRef: null, checkpoint: null })) } });
    const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click Checkout"), step("click", "Checkout as Guest"));
    const saved = memoryStore();
    const out = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.signal }, {
      store: saved.store, recorder: fakeRecorder({ describe: () => ({ role: "button", name: null, text: null }) }).recorder,
      stepReviewer: createStepReviewer(new LlmClient({ transport: reviewTransport, model: "deepseek-flash" })),
      replanner: createReplanner(new LlmClient({ transport: replanTransport, model: "deepseek-flash" })),
    });
    expect(out.stopReason).toBe("COMPLETED");
    expect(actions).toEqual(["Click Checkout", "Close dialog", "Tick agree", "Click Checkout", "Checkout as Guest"]);
    expect(JSON.stringify(replanTransport.requests[0]?.messages)).toContain("Please accept the terms of service before the next step");
    expect(saved.steps.find((s) => s.plannedStepId === "PS-2" && s.kind === "act")?.review?.verdict).toBe("off_track");
    expect(events.filter((e) => e.type === "step.reviewed")).toHaveLength(1);
    expect(events.some((e) => e.type === "plan.revised")).toBe(true);
    expect(session.listeners.get("dialog")?.size).toBe(0);
  });

  it.each(['navigate', 'other'] as const)('reload via %s retains the current query instead of opening a bare path', async kind => {
    const current = 'https://shop.test/search?search=nonexistent';
    const { ctx } = fakeCtx({ targetUrl: current });
    const session = new FakeSession();
    const plan = planOf(step('navigate', `Open ${current}`), step(kind, 'Reload the search results page (/search)'));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.stopReason).toBe('COMPLETED');
    expect(session.calls.filter(c => c.op === 'navigate').map(c => c.arg)).toEqual([current, current]);
    expect(session.ops()).not.toContain('actOn');
  });

  it.each([
    ['Scroll below the Browse collection link to the product card', 'scroll_into_view'],
    ['Hover over the account menu', 'hover'],
    ['Double click the preview', 'double_click'],
  ] as const)('preserves %s instead of replacing it with a named link click', async (description, method) => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const { recorder } = fakeRecorder();
    const actions: string[] = [];
    recorder.pointerAction = async (_page, _selector, action) => { actions.push(action); };
    const plan = planOf(step('navigate', 'Open the target URL'), step('other', description));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe('COMPLETED');
    expect(actions).toEqual([method]);
    expect(session.ops()).not.toContain('actOn');
    expect(outcome.steps.find(s => s.kind === 'act')).toMatchObject({ actMethod: method, onGoldenPath: true, outcome: 'SUCCESS' });
    expect(session.url).toBe(TARGET);
  });

  it("navigate → observe → act (one retry) → extract { cartCount: 1 }: steps persisted in order, golden path only on successful planned executions", async () => {
    const { ctx, events } = fakeCtx();
    const session = new FakeSession({
      actOn: (_el, n) => (n === 0 ? { success: false, message: "element detached" } : {}),
      extract: () => ({ cartCount: 1 }),
    });
    const { recorder, captures } = fakeRecorder();
    const mem = memoryStore();
    const plan = planOf(
      step("navigate", "Open the target URL"),
      step("click", "Click Add to cart"),
      step("capture_checkpoint", "Capture the cart badge after adding", { checkpoint: "after_add" }),
    );

    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "act", "PS-2", "FAILED", false], // failed attempt
      [3, "observe", "PS-2", "SUCCESS", false], // retry
      [4, "act", "PS-2", "SUCCESS", true],
      [5, "extract", "PS-3", "SUCCESS", false],
      [6, "observe", "PS-3", "SUCCESS", false], // locating the badge
      [7, "checkpoint", "PS-3", "SUCCESS", true],
    ]);
    // Persisted in the same order, before the outcome returned.
    expect(mem.steps.map((s) => s.id)).toEqual(outcome.steps.map((s) => s.id));
    expect(session.calls[0]).toEqual({ op: "navigate", arg: TARGET }); // first action: the target URL
    expect(session.ops()).not.toContain("act"); // clicks replay the observed element (no model-chosen action)

    const [nav, , failed, , acted, extracted, , checkpoint] = outcome.steps as ExplorationStep[];
    expect(nav).toMatchObject({ urlBefore: "about:blank", urlAfter: TARGET, element: null, llm: null });
    expect(failed).toMatchObject({ error: expect.stringContaining("element detached"), element: { chosenIndex: 0 } });
    expect(acted!.element).not.toBeNull();
    expect(acted!.llm).toBeNull(); // actOn makes no model call
    expect(outcome.steps[1]!.llm).toEqual(USAGE); // observe usage (R21: cacheHit null)
    expect(extracted!.llm).toEqual(USAGE);
    expect(checkpoint!.artifactIds).toEqual(["art_8"]);

    // Facts: the reserved url fact first, then cartCount read from the DOM at the located element.
    expect(outcome.facts.map((f) => [f.key, f.checkpoint, f.value, f.provenance, f.stepId])).toEqual([
      ["url", "after_add", TARGET, "DOM_VERIFIED", checkpoint!.id],
      ["cartCount", "after_add", 1, "DOM_VERIFIED", checkpoint!.id],
    ]);
    expect(captures[0]).toMatchObject({ key: "cartCount", modelValue: 1, mode: "number" });
    expect(mem.facts).toEqual(outcome.facts);
    expect(mem.screenshots).toHaveLength(outcome.steps.length);
    expect(mem.screenshots.at(-1)).toMatchObject({ sensitivity: "STANDARD", fileName: "after_add.png" });
    expect(session.calls.filter((c) => c.op === "screenshot").map((c) => c.arg)).toEqual([...Array.from({ length: 7 }, () => ({ fullPage: false })), { fullPage: true }]); // Live steps plus full-page checkpoint

    // Events: one step.recorded per step, fact.observed per fact (no value), artifact.created (no URL).
    expect(events.filter((e) => e.type === "step.recorded")).toHaveLength(8);
    expect(events.filter((e) => e.type === "fact.observed").map((e) => e.payload)).toEqual([
      { key: "url", checkpoint: "after_add", provenance: "DOM_VERIFIED" },
      { key: "cartCount", checkpoint: "after_add", provenance: "DOM_VERIFIED" },
    ]);
    expect(events.filter((e) => e.type === "artifact.created").map((e) => e.payload)).toEqual(
      outcome.steps.map((_, i) => ({ artifactId: `art_${i + 1}`, type: "SCREENSHOT", sensitivity: "STANDARD" })),
    );
    // Each screenshot is published before its step, including failed attempts.
    for (const step of outcome.steps) {
      const shot = events.findIndex((e) => e.type === "artifact.created" && e.payload.artifactId === step.artifactIds[0]);
      const recorded = events.findIndex((e) => e.type === "step.recorded" && e.payload.stepId === step.id);
      expect(shot).toBeGreaterThanOrEqual(0);
      expect(shot).toBeLessThan(recorded);
    }
    expect(events.find((e) => e.type === "step.recorded")).toMatchObject({
      message: "Step 1: navigate succeeded",
      payload: { stepId: nav!.id, index: 0, kind: "navigate", outcome: "SUCCESS", blockReason: null },
    });
    expect(session.closed).toBe(true);
  });

  it("maxExplorationSteps = 3 → the 4th planned step never starts: STEP_LIMIT_REACHED", async () => {
    const { ctx } = fakeCtx({ options: { maxExplorationSteps: 3 } });
    const session = new FakeSession();
    const mem = memoryStore();
    const plan = planOf(
      step("navigate", "Open the target URL"),
      step("click", "Click Add to cart"),
      step("click", "Click Add to cart again"),
      step("capture_checkpoint", "Capture", { checkpoint: "after_add" }),
    );

    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("STEP_LIMIT_REACHED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "act", "PS-2", "SUCCESS", true],
      [3, "observe", "PS-3", "SUCCESS", false],
      [4, "act", "PS-3", "SUCCESS", true],
    ]);
    expect(mem.steps).toEqual(outcome.steps);
    expect(session.ops().filter((op) => op === "extract")).toEqual([]); // the checkpoint never started
    expect(outcome.facts).toEqual([]);
  });

  it("the limit counts planned steps: a step's lookups, retries and checkpoint reads do not use it up", async () => {
    // 3 planned steps record 8: the click's observe, failed act and retry, the checkpoint's extract and observe.
    const { ctx } = fakeCtx({ options: { maxExplorationSteps: 3 } });
    const session = new FakeSession({
      actOn: (_el, n) => (n === 0 ? { success: false, message: "element detached" } : {}),
      extract: () => ({ cartCount: 1 }),
    });
    const plan = planOf(
      step("navigate", "Open the target URL"),
      step("click", "Click Add to cart"),
      step("capture_checkpoint", "Capture the cart badge after adding", { checkpoint: "after_add" }),
    );

    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(outcome.steps).toHaveLength(8);
    expect(outcome.facts.map((f) => [f.key, f.checkpoint])).toContainEqual(["cartCount", "after_add"]);
  });

  it("exploration budget exhausted mid-operation → returns EXPLORATION_BUDGET_EXHAUSTED (does not throw), session closed", async () => {
    const { ctx, budget } = fakeCtx();
    const session = new FakeSession({
      observe: (_i, n) => {
        if (n === 1) {
          // The real session races every operation against its (budget) signal.
          budget.abort(new DOMException("The operation timed out.", "TimeoutError"));
          throw budget.signal.reason;
        }
        return [{ selector: "xpath=/html[1]/body[1]/button[1]", description: "button", method: "click", arguments: [] }];
      },
    });
    const mem = memoryStore();
    const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click Add to cart"), step("click", "Click Add to cart again"));

    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("EXPLORATION_BUDGET_EXHAUSTED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "act", "PS-2", "SUCCESS", true],
    ]);
    expect(session.closed).toBe(true);
  });

  it("the next step waits for the requests a click started (a single-page app's Register posts a fetch, KI-049)", async () => {
    const { ctx } = fakeCtx();
    const log: string[] = [];
    const session: FakeSession = new FakeSession({
      actOn: () => {
        const finish = session.startRequest();
        setTimeout(() => (log.push("fetch answered"), finish()), 40);
        return {};
      },
      navigate: (url) => void log.push(`navigate ${url}`),
    });
    const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click Register"), step("navigate", "Open https://shop.test/login"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(log).toEqual([`navigate ${TARGET}`, "fetch answered", "navigate https://shop.test/login"]);
    expect([...session.listeners.values()].every((ls) => ls.size === 0)).toBe(true); // nothing left listening
  });

  it("a click that changes route waits for its code chunk and the data fetched after it (a single-page app's link)", async () => {
    const { ctx } = fakeCtx();
    const log: string[] = [];
    const session: FakeSession = new FakeSession({
      actOn: () => {
        // Nuxt / Next: the link loads the next page's script, then (after a short gap) fetches its data.
        const chunk = session.startRequest({ resourceType: "script" });
        setTimeout(() => (log.push("chunk loaded"), chunk()), 30);
        setTimeout(() => {
          const data = session.startRequest();
          setTimeout(() => (log.push("data fetched"), data()), 40);
        }, 130);
        return {};
      },
      navigate: (url) => void log.push(`navigate ${url}`),
    });
    const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click Checkout"), step("navigate", "Open https://shop.test/after"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(log).toEqual([`navigate ${TARGET}`, "chunk loaded", "data fetched", "navigate https://shop.test/after"]);
    expect([...session.listeners.values()].every((ls) => ls.size === 0)).toBe(true);
  });

  it("a click's request that never finishes holds the next step only up to the limit", async () => {
    const { ctx } = fakeCtx();
    const session: FakeSession = new FakeSession({ actOn: () => (session.startRequest(), {}) });
    const plan = planOf(step("navigate", "Open the page"), step("click", "Click Subscribe"), step("navigate", "Open https://shop.test/products"));
    const started = Date.now();
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, actionRequestsTimeoutMs: 50 });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.ops().filter((o) => o === "navigate")).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("a click's form submission (POST) is waited for past the read limit: a slow Register is answered before the next read", async () => {
    // run_0mww1vvpf1f95f4eb053a2d17: POST /api/auth/register took ~25 s; after 5 s the success check read the
    // still-submitting form, and the app's redirect to /home only came during the checkpoint.
    const { ctx } = fakeCtx();
    const log: string[] = [];
    const session: FakeSession = new FakeSession({
      actOn: () => {
        const finish = session.startRequest({ method: "POST" });
        setTimeout(() => (log.push("register answered"), finish()), 200);
        return {};
      },
      navigate: (url) => void log.push(`navigate ${url}`),
    });
    const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click Register"), step("navigate", "Open https://shop.test/login"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, actionRequestsTimeoutMs: 50, submitRequestsTimeoutMs: 5_000 });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(log).toEqual([`navigate ${TARGET}`, "register answered", "navigate https://shop.test/login"]);
  });

  it("a click's form submission that never finishes holds the next step only up to the submission limit", async () => {
    const { ctx } = fakeCtx();
    const session: FakeSession = new FakeSession({ actOn: () => (session.startRequest({ method: "POST" }), {}) });
    const plan = planOf(step("navigate", "Open the page"), step("click", "Click Register"), step("navigate", "Open https://shop.test/login"));
    const started = Date.now();
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, actionRequestsTimeoutMs: 50, submitRequestsTimeoutMs: 150 });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.ops().filter((o) => o === "navigate")).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("only the page's own fetch / XHR requests are waited for: not an iframe's (ads), not an image", async () => {
    const { ctx } = fakeCtx();
    const session: FakeSession = new FakeSession({
      actOn: () => (session.startRequest({ inIframe: true }), session.startRequest({ resourceType: "image" }), {}),
    });
    const plan = planOf(step("navigate", "Open the page"), step("click", "Click Subscribe"), step("navigate", "Open https://shop.test/products"));
    const started = Date.now();
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, actionRequestsTimeoutMs: 5_000 });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("an already exhausted budget stops before the first action", async () => {
    const { ctx, budget } = fakeCtx();
    budget.abort(new DOMException("The operation timed out.", "TimeoutError"));
    const session = new FakeSession();
    const outcome = await runExploration(ctx, { plan: planOf(step("navigate", "Open")), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome).toEqual({ steps: [], facts: [], stopReason: "EXPLORATION_BUDGET_EXHAUSTED" });
    expect(session.ops()).toEqual(["close"]);
  });

  it.each(["fill", "select"] as const)("checks a matching radio placed in a %s step and records a replayable check", async (kind) => {
    const { ctx } = fakeCtx();
    const selector = "#Gender_Male";
    const session = new FakeSession({ observe: () => [{ selector, description: "Male", method: "fill", arguments: [] }] });
    const { recorder, fills, selects } = fakeRecorder({ describe: () => ({ role: "radio", name: "Male", text: null }) });
    const checked: string[] = [];
    recorder.check = async (_page, found) => { checked.push(found); };
    recorder.describeField = async () => ({ tag: "input", type: "radio", name: "Gender", label: "Male",
      placeholder: null, autocomplete: null, maxLength: null, min: null, max: null, pattern: null, options: [] });
    const plan = planOf(step(kind, "Select the Male option for Gender", { inputRef: { source: "literal", key: "Male" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(checked).toEqual([selector]);
    expect(fills.concat(selects)).toEqual([]);
    expect(outcome.steps).toContainEqual(expect.objectContaining({ kind: "fill", fillMethod: "check", outcome: "SUCCESS", onGoldenPath: true }));
  });

  it("secrets: a fill step with a secret inputRef is filled by the recorder, never by act(); the value is no longer redacted from rows and events", async () => {
    const { ctx, events } = fakeCtx({ secrets: { password: SECRET }, testData: { email: "qa@demo.test" }, targetUrl: "https://shop.test/" });
    const session = new FakeSession({
      observe: (instruction, n) => [{ selector: `xpath=/html[1]/body[1]/f[${n + 1}]`, description: `field for ${instruction}`, method: "fill", arguments: ["model-chosen"] }],
      // The page echoes the secret after login; the model reads it back.
      extract: () => ({ greeting: `Welcome back, ${SECRET}` }),
      actOn: () => ({ message: `logged in with ${SECRET}` }),
    });
    const { recorder, fills } = fakeRecorder({
      // f[1] and f[2] are the email and password fields, f[3] the Log in button.
      describe: (selector) => (/f\[[12]\]$/.test(selector) ? { role: "textbox", name: "Email or password", text: null } : { role: "button", name: "Log in", text: `Log in ${SECRET}` }),
      dom: { greeting: `Welcome back, ${SECRET}` },
    });
    const mem = memoryStore();
    const plan = planOf(
      step("navigate", "Open https://shop.test/login"),
      step("fill", "Fill the email field", { inputRef: { source: "testData", key: "email" } }),
      step("fill", "Fill the password field", { inputRef: { source: "secret", key: "password" } }),
      // A description that contains the value keeps it (secrets are not redacted since 2026-10-07).
      step("login", `Click the Log in button, not the one labelled ${SECRET}`),
      step("capture_checkpoint", "Capture the greeting", { checkpoint: "after_login" }),
    );
    const requirement = requirementWith([{ key: "greeting", checkpoint: "after_login", description: "Greeting text", valueType: "string" }]);

    const outcome = await runExploration(ctx, { plan, requirement, session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    // Our code filled both fields with the resolved values.
    expect(fills.map((f) => f.value)).toEqual(["qa@demo.test", SECRET]);
    // The model never acted with a value: no act(), and actOn only for the login click, with no arguments.
    expect(session.ops()).not.toContain("act");
    const actOns = session.calls.filter((c) => c.op === "actOn").map((c) => c.arg as ObservedElement);
    expect(actOns).toHaveLength(1);
    expect(actOns[0]).toMatchObject({ method: "click", arguments: [] });

    const fillSteps = outcome.steps.filter((s) => s.kind === "fill");
    expect(fillSteps.map((s) => [s.plannedStepId, s.inputRef, s.onGoldenPath, s.outcome])).toEqual([
      ["PS-2", { source: "testData", key: "email" }, true, "SUCCESS"],
      ["PS-3", { source: "secret", key: "password" }, true, "SUCCESS"],
    ]);
    expect(outcome.steps.find((s) => s.plannedStepId === "PS-4" && s.onGoldenPath)).toMatchObject({ kind: "act", instruction: expect.stringContaining(SECRET) });
    expect(mem.screenshots.length).toBeGreaterThan(0);
    expect(mem.screenshots.every((s) => s.sensitivity === "STANDARD")).toBe(true);
    expect(events.find((e) => e.type === "artifact.created")?.payload).toMatchObject({ sensitivity: "STANDARD" });
    expect(JSON.stringify(mem.facts)).toContain(SECRET);
  });

  it("a full-page screenshot that fails falls back to the viewport; neither → artifact.omitted, the step still recorded", async () => {
    const { ctx, events } = fakeCtx();
    const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click the big red button", { destructive: true }));
    const run = async (fail: (o?: { fullPage?: boolean }) => boolean) => {
      const session = new FakeSession();
      const shoot = session.screenshot.bind(session);
      session.screenshot = async (o) => {
        const png = await shoot(o);
        if (fail(o)) throw new Error("Protocol error: Page.captureScreenshot");
        return png;
      };
      const mem = memoryStore();
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });
      return { outcome, mem, session };
    };

    const fallback = await run((o) => o?.fullPage === true);
    expect(fallback.session.calls.filter((c) => c.op === "screenshot").map((c) => c.arg)).toEqual([{ fullPage: false }, { fullPage: false }, { fullPage: true }, { fullPage: false }]);
    expect(fallback.outcome.steps.at(-1)!.artifactIds).toEqual(["art_3"]);

    const none = await run(() => true);
    expect(none.outcome.steps.at(-1)).toMatchObject({ outcome: "BLOCKED_BY_POLICY", artifactIds: [] });
    expect(none.mem.screenshots).toEqual([]);
    expect(events.filter((e) => e.type === "artifact.omitted").at(-1)?.message).toBe("Screenshot where exploration was blocked could not be taken");
  });

  it.each(["secret", "testData"] as const)(
    "a %s inputRef nobody provided is generated from its field once it is located, filled, and recorded on the step",
    async (source) => {
      const { ctx } = fakeCtx();
      const session = new FakeSession({
        observe: (instruction, n) => [{ selector: `xpath=/html[1]/body[1]/f[${n + 1}]`, description: `field for ${instruction}`, method: "fill", arguments: [] }],
      });
      const { recorder, fills } = fakeRecorder({ describe: (sel) => (/f\[1\]$/.test(sel) ? { role: "textbox", name: "Password", text: null } : { role: "button", name: "Log in", text: "Log in" }) });
      const fields: string[] = [];
      recorder.describeField = async (_page, selector) => (fields.push(selector), { ...FIELD, type: "password", label: "Password" });
      const requests: InputRequest[] = [];
      const inputs: InputGenerator = { generate: async (req) => (requests.push(req), { value: "Gen-Pass-1!aB", llm: USAGE }) };
      const plan = planOf(
        step("navigate", "Open the target URL"),
        step("fill", "Fill the password field", { inputRef: { source, key: "password" } }),
        step("login", "Click Log in"),
      );
      const mem = memoryStore();
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder, inputs });

      expect(outcome.stopReason).toBe("COMPLETED");
      expect(fills).toEqual([{ selector: "xpath=/html[1]/body[1]/f[1]", value: "Gen-Pass-1!aB" }]);
      expect(fields).toEqual(["xpath=/html[1]/body[1]/f[1]"]);
      expect(requests).toMatchObject([{ source, key: "password", stepDescription: "Fill the password field", field: { type: "password", label: "Password" } }]);
      expect(outcome.steps.find((s) => s.kind === "fill")).toMatchObject({ outcome: "SUCCESS", onGoldenPath: true, inputRef: { source, key: "password" }, generatedValue: "Gen-Pass-1!aB", llm: USAGE });
      expect(outcome.steps.some((s) => s.outcome === "BLOCKED_BY_POLICY")).toBe(false);
    },
  );

  it("a generated value is made once per key and reused by a later fill of it, in another scenario too; a provided value is not generated", async () => {
    const { ctx } = fakeCtx({ testData: { email: "qa@demo.test" } });
    const session = new FakeSession({
      observe: (instruction, n) => [{ selector: `xpath=/html[1]/body[1]/f[${n + 1}]`, description: `field for ${instruction}`, method: "fill", arguments: [] }],
    });
    const { recorder, fills } = fakeRecorder({ describe: () => ({ role: "textbox", name: "Field", text: null }) });
    let calls = 0;
    const inputs: InputGenerator = { generate: async () => ({ value: `generated-${++calls}`, llm: null }) };
    const signUp = [step("navigate", "Open the target URL"), step("fill", "Fill the email", { inputRef: { source: "testData", key: "email" } }), step("fill", "Choose a password", { inputRef: { source: "secret", key: "password" } })];
    const logIn = [step("navigate", "Open the target URL"), step("fill", "Fill the password", { inputRef: { source: "secret", key: "password" } })];
    const plan: TestPlan = { ...planOf(...signUp), scenarios: [
      { id: "SC-1", title: "Sign up", criterionIds: [], steps: signUp },
      { id: "SC-2", title: "Log in", criterionIds: [], steps: logIn },
    ] };
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder, inputs, resetSession: async () => {} });

    expect(calls).toBe(1);
    expect(fills.map((f) => f.value)).toEqual(["qa@demo.test", "generated-1", "generated-1"]);
    expect(outcome.steps.filter((s) => s.kind === "fill").map((s) => s.generatedValue ?? null)).toEqual([null, "generated-1", "generated-1"]);
  });

  it("a key generated as test data and later referenced as a secret nobody saved types one value (run_0mwx76owz55f67d2ad3bdc8a1)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({
      observe: (instruction, n) => [{ selector: `xpath=/html[1]/body[1]/f[${n + 1}]`, description: `field for ${instruction}`, method: "fill", arguments: [] }],
    });
    const { recorder, fills } = fakeRecorder({ describe: () => ({ role: "textbox", name: "Field", text: null }) });
    let calls = 0;
    const inputs: InputGenerator = { generate: async () => ({ value: `generated-${++calls}`, llm: null }) };
    const signUp = [step("navigate", "Open the target URL"), step("fill", "Choose a password", { inputRef: { source: "testData", key: "new_account_password" } })];
    const logIn = [step("navigate", "Open the target URL"), step("fill", "Type the new account's password", { inputRef: { source: "secret", key: "new_account_password" } })];
    const plan: TestPlan = { ...planOf(...signUp), scenarios: [
      { id: "SC-1", title: "Sign up", criterionIds: [], steps: signUp },
      { id: "SC-2", title: "Log in", criterionIds: [], steps: logIn },
    ] };
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder, inputs, resetSession: async () => {} });

    expect(calls).toBe(1);
    expect(fills.map((f) => f.value)).toEqual(["generated-1", "generated-1"]);
  });

  it("a failed fill with an empty value keeps the error text readable", async () => {
    const { ctx } = fakeCtx({ testData: { note: "" } });
    const session = new FakeSession({
      observe: () => [{ selector: "xpath=/html[1]/body[1]/textarea[1]", description: "note field", method: "fill", arguments: [] }],
    });
    const { recorder } = fakeRecorder();
    recorder.fill = async () => {
      throw new Error("element is detached");
    };
    const plan = planOf(step("navigate", "Open"), step("fill", "Fill the note field", { inputRef: { source: "testData", key: "note" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    const failed = outcome.steps.find((s) => s.kind === "fill" && s.outcome === "FAILED");
    expect(failed?.error).toBe("element is detached");
  });

  it("every navigation waits for a quiet network (bounded); a page that never goes quiet is not an error", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({
      waitForLoadState: (state) => {
        if (state === "networkidle") throw new Error("Timeout 3000ms exceeded.");
      },
    });
    const plan = planOf(step("navigate", "Open the target URL"), step("navigate", "Open https://shop.test/cart"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "navigate", "PS-2", "SUCCESS", true],
    ]);
    expect(session.loadStates).toEqual([
      ["networkidle", 3_000],
      ["networkidle", 3_000],
    ]);
  });

  it("a value the page cleared after it was typed (a form that resets while the page starts up) is typed again before the next click", async () => {
    const { ctx } = fakeCtx({ testData: { firstName: "John", lastName: "Doe" } });
    const session = new FakeSession({
      observe: (instruction, n) => [{ selector: `xpath=/html[1]/body[1]/f[${n + 1}]`, description: `element for ${instruction}`, method: "fill", arguments: [] }],
    });
    const { recorder, fills } = fakeRecorder({
      describe: (selector) => (/f\[3\]$/.test(selector) ? { role: "button", name: "Register", text: "Register" } : { role: "textbox", name: "Name", text: null }),
    });
    // The page empties the first name once, after the last name was typed.
    const page = new Map<string, string>();
    recorder.fill = async (_page, selector, value) => {
      fills.push({ selector, value });
      page.set(selector, value);
      if (/f\[2\]$/.test(selector)) page.set("xpath=/html[1]/body[1]/f[1]", "");
    };
    recorder.value = async (_page, selector) => page.get(selector) ?? null;
    const plan = planOf(
      step("navigate", "Open the target URL"),
      step("fill", "Fill in the first name", { inputRef: { source: "testData", key: "firstName" } }),
      step("fill", "Fill in the last name", { inputRef: { source: "testData", key: "lastName" } }),
      step("submit", "Click the register button"),
    );
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(fills.map((f) => f.value)).toEqual(["John", "Doe", "John"]);
    expect(outcome.steps.filter((s) => s.kind !== "observe").map((s) => [s.kind, s.plannedStepId, s.outcome, s.onGoldenPath, s.instruction])).toEqual([
      ["navigate", "PS-1", "SUCCESS", true, "Navigate to https://shop.test/products/1"],
      ["fill", "PS-2", "SUCCESS", true, "Fill in the first name"],
      ["fill", "PS-3", "SUCCESS", true, "Fill in the last name"],
      ["fill", "PS-2", "SUCCESS", true, "Fill again, the page cleared it: Fill in the first name"],
      ["act", "PS-4", "SUCCESS", true, "Click the register button"],
    ]);
    const [, first, , again] = outcome.steps.filter((s) => s.kind !== "observe");
    expect(again).toMatchObject({ element: first!.element, inputRef: { source: "testData", key: "firstName" } });
  });

  it("only a field left empty is typed again: a reformatted value, a field that is gone, a selection and values typed before an earlier click are left alone", async () => {
    const { ctx } = fakeCtx({ testData: { phone: "5551234", city: "Hanoi", country: "VN" } });
    const session = new FakeSession({
      observe: (instruction, n) => [{ selector: `xpath=/html[1]/body[1]/f[${n + 1}]`, description: `element for ${instruction}`, method: "fill", arguments: [] }],
    });
    const { recorder, fills, selects } = fakeRecorder({
      describe: (selector) => (/f\[[45]\]$/.test(selector) ? { role: "button", name: "Next", text: "Next" } : { role: "textbox", name: "Field", text: null }),
    });
    const reads: string[] = [];
    // f[1] phone: reformatted by the page; f[2] city: gone; f[3] country: a select (never read); f[4], f[5]: the buttons.
    recorder.value = async (_page, selector) => {
      reads.push(selector);
      return { "xpath=/html[1]/body[1]/f[1]": "(555) 1234", "xpath=/html[1]/body[1]/f[3]": "" }[selector] ?? null;
    };
    const plan = planOf(
      step("navigate", "Open the target URL"),
      step("fill", "Fill the phone", { inputRef: { source: "testData", key: "phone" } }),
      step("fill", "Fill the city", { inputRef: { source: "testData", key: "city" } }),
      step("select", "Choose the country", { inputRef: { source: "testData", key: "country" } }),
      step("click", "Click Next"),
      step("click", "Click Next again"),
    );
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(fills.map((f) => f.value)).toEqual(["5551234", "Hanoi"]);
    expect(selects.map((f) => f.value)).toEqual(["VN"]);
    // Read before the first click only: the phone and the city, never the select.
    expect(reads).toEqual(["xpath=/html[1]/body[1]/f[1]", "xpath=/html[1]/body[1]/f[2]"]);
  });

  describe("a form's required fields the plan left empty (KI-062)", () => {
    const at = (n: number) => `xpath=/html[1]/body[1]/f[${n}]`;
    /** f[1] email (planned), f[2] the submit button; the form's other required fields are r[1..]. */
    function registerForm(required: { selector: string; how: "fill" | "select" | "check"; facts: Partial<FieldFacts> }[]) {
      const session = new FakeSession({
        observe: (instruction, n) => [{ selector: at(n + 1), description: `element for ${instruction}`, method: "fill", arguments: [] }],
      });
      const { recorder, fills, selects } = fakeRecorder({
        describe: (selector) => (/f\[2\]$/.test(selector) ? { role: "button", name: "Submit", text: "Submit" } : { role: "textbox", name: "Email address *", text: null }),
      });
      const checks: string[] = [];
      const asked: { submit: string; typed: string[] }[] = [];
      recorder.check = async (_page, selector) => void checks.push(selector);
      recorder.requiredEmptyFields = async (_page, submit, typed) => {
        asked.push({ submit, typed: [...typed] });
        // Once filled, a field is no longer empty: a second look finds nothing.
        return asked.length === 1 ? { touched: typed.length > 0, fields: required.map(({ selector, how }) => ({ selector, how })) } : { touched: true, fields: [] };
      };
      recorder.describeField = async (_page, selector) => ({ ...FIELD, ...(required.find((r) => r.selector === selector)?.facts ?? {}) });
      return { session, recorder, fills, selects, checks, asked };
    }

    it("are filled with generated values before the submit click, recorded as golden fills of the submit step", async () => {
      const { ctx } = fakeCtx({ testData: { email: "qa@demo.test" } });
      const form = registerForm([
        { selector: "xpath=/html[1]/body[1]/r[1]", how: "fill", facts: { label: "First name *", name: "firstName" } },
        { selector: "xpath=/html[1]/body[1]/r[2]", how: "select", facts: { tag: "select", type: null, label: "Country", name: "country", options: [{ value: "", label: "Choose country..." }, { value: "de", label: "Germany" }, { value: "us", label: "United States" }] } },
        { selector: "xpath=/html[1]/body[1]/r[3]", how: "check", facts: { type: "checkbox", label: "I accept the terms" } },
      ]);
      const requests: InputRequest[] = [];
      // The model would pick the United States; a required select takes the site's first option without asking (KI-064).
      const inputs: InputGenerator = { generate: async (req) => (requests.push(req), { value: req.field.tag === "select" ? "us" : "Alex", llm: USAGE }) };
      const plan = planOf(
        step("navigate", "Open the target URL"),
        step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } }),
        step("submit", "Submit the registration form"),
      );
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session: form.session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: form.recorder, inputs });

      expect(outcome.stopReason).toBe("COMPLETED");
      expect(form.asked).toEqual([{ submit: at(2), typed: [at(1)] }]);
      expect(form.fills).toEqual([
        { selector: at(1), value: "qa@demo.test" },
        { selector: "xpath=/html[1]/body[1]/r[1]", value: "Alex" },
      ]);
      expect(form.selects).toEqual([{ selector: "xpath=/html[1]/body[1]/r[2]", value: "de" }]);
      expect(form.checks).toEqual(["xpath=/html[1]/body[1]/r[3]"]);
      expect(requests.map((r) => [r.source, r.key])).toEqual([["testData", "first_name"]]);
      expect(outcome.steps.filter((s) => s.kind !== "observe").map((s) => [s.kind, s.plannedStepId, s.outcome, s.onGoldenPath, s.fillMethod ?? null, s.generatedValue ?? null])).toEqual([
        ["navigate", "PS-1", "SUCCESS", true, null, null],
        ["fill", "PS-2", "SUCCESS", true, null, null],
        ["fill", "PS-3", "SUCCESS", true, "fill", "Alex"],
        ["fill", "PS-3", "SUCCESS", true, "select", "de"],
        ["fill", "PS-3", "SUCCESS", true, "check", null],
        ["act", "PS-3", "SUCCESS", true, null, null],
      ]);
      const auto = outcome.steps.filter((s) => s.kind === "fill" && s.plannedStepId === "PS-3");
      expect(auto.map((s) => s.inputRef)).toEqual([
        { source: "testData", key: "first_name" },
        { source: "testData", key: "country" },
        { source: "literal", key: "on" },
      ]);
      expect(auto[0]!.instruction).toBe('Fill the required field "First name" the plan left empty');
    });

    it("a required checkbox whose input is hidden is checked and recorded through its label (KI-094)", async () => {
      const { ctx } = fakeCtx({ testData: { email: "qa@demo.test" } });
      const hidden = "xpath=/html[1]/body[1]/r[1]";
      const label = "xpath=/html[1]/body[1]/label[1]";
      const form = registerForm([{ selector: hidden, how: "check", facts: { type: "checkbox", label: "I accept the terms" } }]);
      form.recorder.hittable = async (_page, selector) => selector !== hidden;
      form.recorder.hittableLabel = async (_page, selector) => (selector === hidden ? label : null);
      const plan = planOf(
        step("navigate", "Open the target URL"),
        step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } }),
        step("submit", "Submit the registration form"),
      );
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session: form.session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: form.recorder });

      expect(outcome.stopReason).toBe("COMPLETED");
      expect(form.checks).toEqual([label]);
      const check = outcome.steps.find((s) => s.fillMethod === "check")!;
      expect([check.outcome, check.element]).toEqual(["SUCCESS", { candidates: [{ strategy: "xpath", selector: label }], chosenIndex: 0, framePath: [] }]);
      expect(check.instruction).toBe('Check the required field "I accept the terms" the plan left empty');
    });

    it("a field the run has test data for gets that value; a confirm field gets the value typed into the field it confirms", async () => {
      const { ctx } = fakeCtx({ testData: { email: "qa@demo.test", last_name: "Doe" }, secrets: { password: "Pw-123456789!" } });
      const session = new FakeSession({
        observe: (instruction, n) => [{ selector: at(n + 1), description: `element for ${instruction}`, method: "fill", arguments: [] }],
      });
      const { recorder, fills } = fakeRecorder({
        describe: (selector) => (/f\[3\]$/.test(selector) ? { role: "button", name: "Register", text: "Register" } : { role: "textbox", name: "Field", text: null }),
      });
      const facts: Record<string, Partial<FieldFacts>> = {
        [at(1)]: { type: "email", label: "Email" },
        [at(2)]: { type: "password", label: "Password" },
        "xpath=/html[1]/body[1]/r[1]": { label: "Last name *" },
        "xpath=/html[1]/body[1]/r[2]": { type: "password", label: "Repeat password *" },
      };
      recorder.describeField = async (_page, selector) => ({ ...FIELD, ...(facts[selector] ?? {}) });
      let looks = 0;
      recorder.requiredEmptyFields = async () =>
        ++looks === 1 ? { touched: true, fields: [{ selector: "xpath=/html[1]/body[1]/r[1]", how: "fill" }, { selector: "xpath=/html[1]/body[1]/r[2]", how: "fill" }] } : { touched: true, fields: [] };
      const inputs: InputGenerator = { generate: async () => ({ value: "never", llm: null }) };
      const plan = planOf(
        step("navigate", "Open the target URL"),
        step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } }),
        step("fill", "Type the password", { inputRef: { source: "secret", key: "password" } }),
        step("click", "Click Register"),
      );
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder, inputs });

      expect(outcome.stopReason).toBe("COMPLETED");
      expect(fills.map((f) => f.value)).toEqual(["qa@demo.test", "Pw-123456789!", "Doe", "Pw-123456789!"]);
      const auto = outcome.steps.filter((s) => s.kind === "fill" && s.plannedStepId === "PS-4");
      expect(auto.map((s) => [s.inputRef, s.generatedValue ?? null])).toEqual([
        [{ source: "testData", key: "last_name" }, null],
        [{ source: "secret", key: "password" }, null],
      ]);
    });

    it("a plain click into a form nothing was typed into fills nothing (a Sign up link inside the login form)", async () => {
      const { ctx } = fakeCtx();
      const form = registerForm([{ selector: "xpath=/html[1]/body[1]/r[1]", how: "fill", facts: { label: "Email *" } }]);
      const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click Sign up"));
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session: form.session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: form.recorder });

      expect(outcome.stopReason).toBe("COMPLETED");
      expect(form.fills).toEqual([]);
      expect(outcome.steps.filter((s) => s.kind === "fill")).toEqual([]);
    });
  });

  it("an action denied by assertActionAllowed (observed element's role/name/text) → BLOCKED_BY_POLICY, not executed, exploration stops", async () => {
    const { ctx, events } = fakeCtx();
    const session = new FakeSession({ extract: () => ({ cartCount: 0 }) });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Delete account", text: "Delete account" }) });
    const plan = planOf(
      step("navigate", "Open the target URL"),
      step("click", "Click the red button in the danger zone"), // harmless wording; the element is not
      step("capture_checkpoint", "Capture", { checkpoint: "after_add" }),
    );

    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.stopReason).toBe("BLOCKED_BY_POLICY");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "act", "PS-2", "BLOCKED_BY_POLICY", false],
    ]);
    expect(outcome.steps[2]).toMatchObject({ blockReason: "DESTRUCTIVE_ACTION_NOT_AUTHORIZED", element: { chosenIndex: 0 } });
    expect(session.ops()).toEqual(["navigate", "screenshot", "observe", "screenshot", "screenshot", "close"]); // never acted, never extracted
    expect(events.filter((e) => e.type === "step.recorded").at(-1)?.payload).toMatchObject({ outcome: "BLOCKED_BY_POLICY", blockReason: "DESTRUCTIVE_ACTION_NOT_AUTHORIZED" });
  });

  it.each([
    ["off in staging", { allowDestructiveActions: false }, "staging", true],
    ["allowed in staging", { allowDestructiveActions: true }, "staging", false],
    ["production without a confirmed host", { allowDestructiveActions: true }, "production", true],
    ["production with the host confirmed", { allowDestructiveActions: true, confirmProductionHost: new URL(TARGET).host }, "production", false],
  ] as const)("destructive policy: %s → blocked=%s (a step worded as destructive)", async (_name, options, environment, blocked) => {
    const { ctx } = fakeCtx({ options, environment });
    const session = new FakeSession();
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Delete account", text: null }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Delete account button"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe(blocked ? "BLOCKED_BY_POLICY" : "COMPLETED");
    expect(session.ops().includes("actOn")).toBe(!blocked);
  });

  it("with destructive actions allowed, a destructive element on a step the plan does not mark destructive is blocked", async () => {
    const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
    const session = new FakeSession();
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Delete account", text: "Delete account" }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the button in the danger zone"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("BLOCKED_BY_POLICY");
    expect(outcome.steps.at(-1)).toMatchObject({
      outcome: "BLOCKED_BY_POLICY",
      blockReason: "DESTRUCTIVE_ACTION_NOT_AUTHORIZED",
      error: "The element is destructive but the planned step is not",
    });
    expect(session.ops()).not.toContain("actOn");
  });

  it("with destructive actions allowed, a step the planner flagged destructive acts on the destructive element", async () => {
    const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
    const session = new FakeSession();
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Delete account", text: null }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Press the red button", { destructive: true }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.ops()).toContain("actOn");
  });

  it("a planned step the planner marked destructive is blocked under the default policy even if no term matches", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const plan = planOf(step("navigate", "Open"), step("click", "Click the big red button", { destructive: true }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.steps.at(-1)).toMatchObject({ outcome: "BLOCKED_BY_POLICY", blockReason: "DESTRUCTIVE_ACTION_NOT_AUTHORIZED" });
    expect(session.ops()).not.toContain("actOn");
  });

  it("with destructive actions allowed, a destructive step whose actOn reports failure is never retried (a dispatched click must not repeat)", async () => {
    const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
    const session = new FakeSession({ actOn: () => ({ success: false, message: "payment gateway timed out" }) });
    const { recorder } = fakeRecorder();
    const plan = planOf(
      step("navigate", "Open"),
      step("click", "Click Pay now", { destructive: true }),
      step("capture_checkpoint", "Capture", { checkpoint: "after_pay" }),
    );
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(session.actOnCount).toBe(1);
    expect(outcome.steps.find((s) => s.kind === "act" && s.plannedStepId === "PS-2")).toMatchObject({
      outcome: "FAILED",
      error: expect.stringContaining("payment gateway timed out"),
    });
    expect(outcome.steps.some((s) => s.plannedStepId === "PS-3")).toBe(false); // exploration stopped before the checkpoint
  });

  it("the same actOn failure on a non-destructive step still retries (two actOn calls) — unchanged", async () => {
    const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
    const session = new FakeSession({ actOn: () => ({ success: false, message: "element detached" }) });
    const { recorder } = fakeRecorder();
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(session.actOnCount).toBe(2);
    expect(outcome.steps.filter((s) => s.kind === "act" && s.outcome === "FAILED")).toHaveLength(2);
  });

  it("a navigation blocked by the sandbox guard → BLOCKED_BY_POLICY with the guard's reason", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({
      navigate: (url) => {
        if (url.includes("evil.test")) throw new NavigationBlockedError(url, "OFF_DOMAIN_NAVIGATION");
      },
    });
    const plan = planOf(step("navigate", "Open the target URL"), step("navigate", "Go to https://evil.test/x"), step("click", "Click Add to cart"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.stopReason).toBe("BLOCKED_BY_POLICY");
    expect(outcome.steps.at(-1)).toMatchObject({ kind: "navigate", plannedStepId: "PS-2", outcome: "BLOCKED_BY_POLICY", blockReason: "OFF_DOMAIN_NAVIGATION" });
    expect(session.ops()).toEqual(["navigate", "screenshot", "navigate", "screenshot", "close"]);
  });

  it("an action whose navigation the guard blocked → BLOCKED_BY_POLICY", async () => {
    const { ctx } = fakeCtx();
    const block: NavigationBlock = { url: "http://10.0.0.1/", reason: "TARGET_BLOCKED_BY_POLICY" };
    const session = new FakeSession({ actOn: () => ({ navigationBlocks: [block] }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the partner link"), step("click", "Click Add to cart"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.stopReason).toBe("BLOCKED_BY_POLICY");
    expect(outcome.steps.at(-1)).toMatchObject({ kind: "act", outcome: "BLOCKED_BY_POLICY", blockReason: "TARGET_BLOCKED_BY_POLICY" });
    expect(session.actOnCount).toBe(1);
  });

  it("abort signal between steps → executor throws the abort reason, stops, session closed", async () => {
    const { ctx, run } = fakeCtx();
    const session = new FakeSession({
      actOn: () => {
        run.abort(new CancelledError());
        return {};
      },
    });
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart"), step("click", "Click again"));
    await expect(
      runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder }),
    ).rejects.toBeInstanceOf(CancelledError);
    expect(session.actOnCount).toBe(1);
    expect(session.ops().at(-1)).toBe("close");
    expect(session.closed).toBe(true);
  });

  it("a planned step that fails after one retry stops exploration (no later checkpoint: no fabricated evidence)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: () => [] });
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart"), step("capture_checkpoint", "Capture", { checkpoint: "after_add" }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    // Each attempt: the element, then the way to it (KI-001); nothing found either time.
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "FAILED", false],
      [3, "observe", "PS-2", "FAILED", false],
      [4, "observe", "PS-2", "FAILED", false],
    ]);
    expect(outcome.facts).toEqual([]);
    expect(session.ops()).not.toContain("extract");
  });

  it("model provider errors are infrastructure errors: rethrown (ERRORED), session closed", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({
      observe: () => {
        throw new ModelProviderError("provider down");
      },
    });
    await expect(
      runExploration(ctx, { plan: planOf(step("navigate", "Open"), step("click", "Click")), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder }),
    ).rejects.toBeInstanceOf(ModelProviderError);
    expect(session.closed).toBe(true);
  });

  it("a session closed under the executor is a BROWSER_PROVIDER error, not a step failure", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({
      observe: () => {
        throw new ExplorerSessionClosedError("explorer session is closed");
      },
    });
    const err = await runExploration(ctx, { plan: planOf(step("navigate", "Open"), step("click", "Click")), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BrowserProviderError);
    expect((err as BrowserProviderError).category).toBe("BROWSER_PROVIDER");
  });

  it("navigate with a URL uses session.navigate; without one it clicks the described link", async () => {
    const { ctx } = fakeCtx({ targetUrl: "https://shop.test/" });
    const session = new FakeSession();
    const plan = planOf(step("navigate", "Open https://shop.test/"), step("navigate", "Open the cart page"), step("navigate", "Go to /products/2"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder({ describe: () => ({ role: "link", name: "Cart", text: "Cart" }) }).recorder });
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true], // the initial navigation is PS-1
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "act", "PS-2", "SUCCESS", true],
      [3, "navigate", "PS-3", "SUCCESS", true],
    ]);
    expect(session.calls.filter((c) => c.op === "navigate").map((c) => c.arg)).toEqual(["https://shop.test/", "https://shop.test/products/2"]);
  });

  it("the initial navigation to the target is its own step when the first planned step is not a plain navigation", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const outcome = await runExploration(ctx, { plan: planOf(step("click", "Click Add to cart")), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", null, "SUCCESS", true],
      [1, "observe", "PS-1", "SUCCESS", false],
      [2, "act", "PS-1", "SUCCESS", true],
    ]);
  });

  it.each(["Open the Products page", "Go to Products page", "Visit Products"])("does not skip the first named-page navigation: %s", async (description) => {
    const { ctx } = fakeCtx({ targetUrl: "https://shop.test/" });
    const session = new FakeSession({ actOn: () => { session.url = "https://shop.test/products"; return {}; } });
    const outcome = await runExploration(ctx, {
      plan: planOf(step("navigate", description)), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1),
    }, { store: memoryStore().store, recorder: fakeRecorder({ describe: () => ({ role: "link", name: "Products", text: "Products" }) }).recorder });
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", null, "SUCCESS", true],
      [1, "observe", "PS-1", "SUCCESS", false],
      [2, "act", "PS-1", "SUCCESS", true],
    ]);
    expect(session.calls.find((c) => c.op === "observe")?.arg).toContain(description);
    expect(outcome.steps.at(-1)!.urlAfter).toBe("https://shop.test/products");
  });

  it.each(["Open the shop home page", "Go to the website's homepage", "Visit the main landing page."])("%s opens the target, with no lookup", async (description) => {
    const { ctx } = fakeCtx({ targetUrl: "https://shop.test/" });
    const session = new FakeSession();
    await runExploration(ctx, {
      plan: planOf(step("navigate", description)), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1),
    }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(session.ops()).not.toContain("observe");
  });

  it.each([
    ["https://shop.test/", false],
    ["https://shop.test/?bug=empty_cart", false],
    [TARGET, true],
  ] as const)("a home-page instruction from %s is skipped only when the target is the home page", async (targetUrl, shouldClick) => {
    const { ctx } = fakeCtx({ targetUrl });
    const session = new FakeSession();
    const outcome = await runExploration(ctx, {
      plan: planOf(step("navigate", "Open the home page")), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1),
    }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(session.ops().includes("actOn")).toBe(shouldClick);
    expect(outcome.steps[0]!.plannedStepId).toBe(shouldClick ? null : "PS-1");
  });

  it("search: our code fills the query (literal inputRef), then the submit control is clicked", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const { recorder, fills } = fakeRecorder({ describe: searchRoles });
    const plan = planOf(step("navigate", "Open"), step("search", "Search for the product", { inputRef: { source: "literal", key: "iPhone 17 Pro" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "fill", "PS-2", "SUCCESS", true],
      [3, "observe", "PS-2", "SUCCESS", false],
      [4, "act", "PS-2", "SUCCESS", true],
    ]);
    expect(fills).toEqual([{ selector: expect.any(String), value: "iPhone 17 Pro" }]);
    expect(outcome.steps[2]!.inputRef).toEqual({ source: "literal", key: "iPhone 17 Pro" });
  });

  it("search whose submit control resolves to the filled field: Enter is pressed in the field instead (R1)", async () => {
    const { ctx } = fakeCtx();
    const field = { selector: "xpath=/html[1]/body[1]/main[1]/form[1]/input[1]", description: "search box", method: "click", arguments: [] };
    const session = new FakeSession({ observe: () => [field] });
    const mem = memoryStore();
    const plan = planOf(step("navigate", "Open"), step("search", "Search for the product using the site search box", { inputRef: { source: "literal", key: "iPhone 17 Pro" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    const search = outcome.steps.filter((s) => s.plannedStepId === "PS-2");
    expect(search.map((s) => [s.kind, s.outcome, s.onGoldenPath])).toEqual([
      ["observe", "SUCCESS", false],
      ["fill", "SUCCESS", true],
      ["observe", "SUCCESS", false],
      ["act", "SUCCESS", true],
    ]);
    expect(search[3]!.actMethod).toBe("press_enter");
    // Enter, in the field the query was typed into; never a click on it.
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => c.arg)).toEqual([
      { selector: field.selector, description: field.description, method: "press", arguments: ["Enter"] },
    ]);
    // The submit observe asks for a control other than the field the query was typed into.
    const submitObserve = session.calls.filter((c) => c.op === "observe")[1]!.arg as string;
    expect(submitObserve).toMatch(/not the (text )?field/i);
  });

  it("search with no submit control at all: Enter is pressed in the filled field, no way-there recovery (R1)", async () => {
    const { ctx } = fakeCtx();
    const field = { selector: "xpath=/html[1]/body[1]/header[1]/input[1]", description: "search box", method: "click", arguments: [] };
    // The field is found for the fill; the submit lookup finds nothing.
    const session = new FakeSession({ observe: (_i, n) => (n === 0 ? [field] : []) });
    const mem = memoryStore();
    const plan = planOf(step("navigate", "Open"), step("search", "Type the term into the search field and submit it", { inputRef: { source: "literal", key: "salt" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    const acts = outcome.steps.filter((s) => s.kind === "act");
    expect(acts.map((s) => [s.outcome, s.onGoldenPath, s.actMethod])).toEqual([["SUCCESS", true, "press_enter"]]);
    expect(session.calls.filter((c) => c.op === "observe")).toHaveLength(2);
    expect((session.calls.find((c) => c.op === "actOn")!.arg as ObservedElement).method).toBe("press");
  });

  it("a search planned as fill + submit: the submit resolves to the filled field, so Enter is pressed there (R1)", async () => {
    const { ctx } = fakeCtx();
    const field = { selector: "xpath=/html[1]/body[1]/header[1]/input[1]", description: "Search for products", method: "click", arguments: [] };
    const session = new FakeSession({ observe: () => [field] });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "textbox", name: "Search for products", text: null }) });
    const plan = planOf(
      step("navigate", "Open"),
      step("fill", "Type the term into the 'Search for products' field", { inputRef: { source: "literal", key: "salt" } }),
      step("submit", "Submit the search by pressing Enter in the search field"),
    );
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    const act = outcome.steps.find((s) => s.plannedStepId === "PS-3" && s.kind === "act")!;
    expect([act.outcome, act.onGoldenPath, act.actMethod]).toEqual(["SUCCESS", true, "press_enter"]);
    expect((session.calls.find((c) => c.op === "actOn")!.arg as ObservedElement).method).toBe("press");
  });

  it("a click on a text field nothing was typed into is still a click (R1 only presses Enter in a filled field)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const { recorder } = fakeRecorder({ describe: () => ({ role: "textbox", name: "Search for products", text: null }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the search field"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.steps.find((s) => s.kind === "act")!.actMethod).toBeUndefined();
    expect((session.calls.find((c) => c.op === "actOn")!.arg as ObservedElement).method).toBe("click");
  });

  it("a fill, then a search step with no value of its own: it submits the filled field (Enter), never fails for a missing inputRef (R1)", async () => {
    const { ctx } = fakeCtx();
    const field = { selector: "xpath=/html[1]/body[1]/header[1]/input[1]", description: "Search for products", method: "click", arguments: [] };
    const session = new FakeSession({ observe: () => [field] });
    const plan = planOf(
      step("navigate", "Open"),
      step("fill", "Type the term into the search field", { inputRef: { source: "literal", key: "pepper" } }),
      step("search", "Submit the search field to run the product search"),
    );
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    const ps3 = outcome.steps.filter((s) => s.plannedStepId === "PS-3");
    expect(ps3.some((s) => s.outcome === "FAILED")).toBe(false);
    expect(ps3.find((s) => s.kind === "act")?.actMethod).toBe("press_enter");
  });

  it("a located element a click cannot land on (a carousel's off-screen clone): its reachable twin is clicked and recorded (R2)", async () => {
    const { ctx } = fakeCtx();
    const clone = { selector: "xpath=/html[1]/body[1]/main[1]/div[1]/div[1]/button[1]", description: "Add to wishlist", method: "click", arguments: [] };
    const session = new FakeSession({ observe: () => [clone] });
    const mem = memoryStore();
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Add to wishlist", text: null }) });
    const twin = "xpath=/html[1]/body[1]/main[1]/div[1]/div[3]/button[1]";
    recorder.hittable = async (_page, selector) => selector !== clone.selector;
    recorder.hittableAlternative = async () => twin;
    const plan = planOf(step("navigate", "Open"), step("click", "Click the 'Add to wishlist' button on the first product"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect((session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as ObservedElement).selector))).toEqual([twin]);
    const act = outcome.steps.find((s) => s.kind === "act")!;
    expect([act.outcome, act.onGoldenPath]).toEqual(["SUCCESS", true]);
    expect(act.element).toEqual({ candidates: [{ strategy: "xpath", selector: twin }], chosenIndex: 0, framePath: [] });
  });

  it("a hidden checkbox input (a custom checkbox): its label is clicked and recorded, before any other alternative (KI-094)", async () => {
    const { ctx } = fakeCtx();
    const input = { selector: "xpath=/html[1]/body[1]/form[1]/div[1]/input[1]", description: "I have read and agree", method: "click", arguments: [] };
    const label = "xpath=/html[1]/body[1]/form[1]/div[1]/label[1]";
    const session = new FakeSession({ observe: () => [input] });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "checkbox", name: "I have read and agree", text: null }) });
    let alternatives = 0;
    recorder.hittable = async (_page, selector) => selector !== input.selector;
    recorder.hittableLabel = async (_page, selector) => (selector === input.selector ? label : null);
    recorder.hittableAlternative = async () => (alternatives++, null);
    const plan = planOf(step("navigate", "Open"), step("click", "Tick the 'I have read and agree' checkbox"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as ObservedElement).selector)).toEqual([label]);
    expect(outcome.steps.find((s) => s.kind === "act")!.element).toEqual({ candidates: [{ strategy: "xpath", selector: label }], chosenIndex: 0, framePath: [] });
    expect(alternatives).toBe(0);
  });

  it("a reachable located element is clicked as located; no alternative is looked for (R2)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const mem = memoryStore();
    const { recorder } = fakeRecorder();
    let looked = 0;
    recorder.hittable = async () => true;
    recorder.hittableAlternative = async () => {
      looked++;
      return "xpath=/other";
    };
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart"));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder });
    expect(looked).toBe(0);
    expect((session.calls.find((c) => c.op === "actOn")!.arg as ObservedElement).selector).not.toBe("xpath=/other");
  });

  it("a quoted link neither found nor reachable (a closed side menu): its same-origin URL from the DOM is opened (R3)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: () => [] });
    const evaluated: unknown[] = [];
    Object.assign(session.page, {
      evaluate: async (_fn: unknown, arg: unknown) => {
        if (!Array.isArray(arg)) return null;
        evaluated.push(arg);
        return ["https://shop.test/Summer-BBQ/Grills/"];
      },
    });
    const mem = memoryStore();
    const plan = planOf(step("navigate", "Open"), step("click", "Click the 'Grills' link in the category navigation"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(evaluated).toEqual([["grills"]]);
    expect(session.calls.filter((c) => c.op === "navigate").map((c) => c.arg)).toEqual([TARGET, "https://shop.test/Summer-BBQ/Grills/"]);
    const nav = outcome.steps.filter((s) => s.plannedStepId === "PS-2" && s.onGoldenPath);
    expect(nav.map((s) => [s.kind, s.outcome])).toEqual([["navigate", "SUCCESS"]]);
  });

  it("the named-link fallback never leaves the site, never takes an ambiguous name and needs a quoted name (R3)", async () => {
    const run = async (description: string, hrefs: string[]) => {
      const { ctx } = fakeCtx();
      const session = new FakeSession({ observe: () => [] });
      Object.assign(session.page, { evaluate: async () => hrefs });
      const plan = planOf(step("navigate", "Open"), step("click", description));
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
      return { outcome, navigations: session.calls.filter((c) => c.op === "navigate").length };
    };
    expect((await run("Click the 'Partner' link", ["https://evil.test/partner"])).navigations).toBe(1);
    expect((await run("Click the 'Grills' link", ["https://shop.test/a", "https://shop.test/b"])).navigations).toBe(1);
    expect((await run("Open the grills category", ["https://shop.test/Summer-BBQ/Grills/"])).navigations).toBe(1);
    const ok = await run("Click the 'Grills' link", ["https://shop.test/Summer-BBQ/Grills/", "https://shop.test/Summer-BBQ/Grills/"]);
    expect(ok.navigations).toBe(2);
  });

  it("a click whose located element is another control than the one the step names: the named one is clicked (KI-072)", async () => {
    const { ctx } = fakeCtx();
    const header = { selector: "xpath=/html[1]/body[1]/header[1]/a[3]", description: "wishlist", method: "click", arguments: [] };
    const card = "xpath=/html[1]/body[1]/main[1]/div[2]/button[1]";
    const session = new FakeSession({ observe: () => [header] });
    const { recorder } = fakeRecorder({
      describe: (selector) => (selector === card ? { role: "button", name: "Add to wishlist", text: null } : { role: "link", name: "wishlist", text: null }),
    });
    const asked: [string | RegExp, readonly string[]][] = [];
    recorder.namedControl = async (_page, name, roles) => {
      asked.push([name, roles]);
      return card;
    };
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Add to wishlist button for the product"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(asked).toEqual([["Add to wishlist", ["button"]]]);
    expect((session.calls.find((c) => c.op === "actOn")!.arg as ObservedElement).selector).toBe(card);
    const act = outcome.steps.find((s) => s.kind === "act")!;
    expect([act.outcome, act.onGoldenPath]).toEqual(["SUCCESS", true]);
    expect(act.element).toEqual({ candidates: [{ strategy: "xpath", selector: card }], chosenIndex: 0, framePath: [] });
  });

  it("another named control and no element of the named one on the page: not the step's control, never clicked (KI-072)", async () => {
    const { ctx } = fakeCtx();
    const header = { selector: "xpath=/html[1]/body[1]/header[1]/a[3]", description: "wishlist", method: "click", arguments: [] };
    const session = new FakeSession({ observe: (instruction) => (instruction.startsWith("Find the link or button that leads") ? [] : [header]) });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "link", name: "wishlist", text: null }) });
    recorder.namedControl = async () => null;
    Object.assign(session.page, { evaluate: async () => [] }); // no link named "Add to wishlist" either (R3)
    const plan = planOf(step("navigate", "Open"), step("click", "Click the 'Add to wishlist' button on the product detail page"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(session.calls.filter((c) => c.op === "actOn")).toEqual([]);
    expect(outcome.steps.some((s) => s.plannedStepId === "PS-2" && s.onGoldenPath)).toBe(false);
  });

  it("the located element is the named control, or an unlabelled one: clicked as located (KI-072)", async () => {
    const run = async (describe: { role: string; name: string }, found: string | null) => {
      const { ctx } = fakeCtx();
      const session = new FakeSession();
      const { recorder } = fakeRecorder({ describe: () => ({ ...describe, text: null }) });
      let asked = 0;
      recorder.namedControl = async () => {
        asked++;
        return found;
      };
      const plan = planOf(step("navigate", "Open"), step("click", "Click the 'Add to cart' button"));
      await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
      return { asked, selector: (session.calls.find((c) => c.op === "actOn")!.arg as ObservedElement).selector };
    };
    const same = await run({ role: "button", name: "Add to cart" }, "xpath=/other");
    expect(same.asked).toBe(0);
    expect(same.selector).not.toBe("xpath=/other");
    // An unlabelled icon button cannot be told apart from the named one: kept, no lookup.
    const icon = await run({ role: "button", name: "♡" }, "xpath=/other");
    expect(icon.asked).toBe(0);
    expect(icon.selector).not.toBe("xpath=/other");
  });

  it("the lookup finds nothing: the named control is looked up by role and name before any way-there recovery (KI-072)", async () => {
    const { ctx } = fakeCtx();
    const card = "xpath=/html[1]/body[1]/main[1]/div[2]/button[1]";
    const session = new FakeSession({ observe: () => [] });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Add to wishlist", text: null }) });
    recorder.namedControl = async () => card;
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Add to wishlist button on the product detail page"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as ObservedElement).selector)).toEqual([card]);
    // One lookup (the step's), no "Find the link or button that leads to where you can" recovery.
    expect(session.calls.filter((c) => c.op === "observe").map((c) => c.arg)).toEqual(["Click the Add to wishlist button on the product detail page"]);
  });

  it("a way there named like part of the step's control ('wishlist' in 'the Add to wishlist button') is not the step done (KI-072)", async () => {
    const { ctx } = fakeCtx();
    const header = { selector: "xpath=/html[1]/body[1]/header[1]/a[3]", description: "wishlist", method: "click", arguments: [] };
    // The step's lookups find nothing; the way-there lookup returns the header link.
    const session = new FakeSession({ observe: (instruction) => (instruction.startsWith("Find the link or button that leads") ? [header] : []) });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "link", name: "wishlist", text: null }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Add to wishlist button on the product detail page"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    // The header link was followed as a way there, then the button was looked for again (not taken as done): never
    // found, so the step fails and the scenario stops.
    const lookups = session.calls.filter((c) => c.op === "observe").map((c) => c.arg as string);
    expect(lookups.slice(0, 3)).toEqual([
      "Click the Add to wishlist button on the product detail page",
      "Find the link or button that leads to where you can: Click the Add to wishlist button on the product detail page",
      "Click the Add to wishlist button on the product detail page",
    ]);
    expect(outcome.steps.filter((s) => s.plannedStepId === "PS-2" && s.kind === "observe" && s.outcome === "FAILED").length).toBeGreaterThan(1);
  });

  it("a step that names its control: the one element with exactly that role and name is clicked without asking the model (2026-11-19)", async () => {
    const { ctx } = fakeCtx();
    const button = "xpath=/html[1]/body[1]/main[1]/button[2]";
    const session = new FakeSession();
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "New User", text: "New User" }) });
    const asked: [string | RegExp, readonly string[]][] = [];
    recorder.exactControl = async (_page, name, roles) => {
      asked.push([name, roles]);
      return button;
    };
    const plan = planOf(step("navigate", "Open"), step("click", "Click the 'New User' button"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(asked).toEqual([["New User", ["button"]]]);
    expect(session.calls.filter((c) => c.op === "observe")).toEqual([]);
    expect((session.calls.find((c) => c.op === "actOn")!.arg as ObservedElement).selector).toBe(button);
    const lookup = outcome.steps.find((s) => s.plannedStepId === "PS-2" && s.kind === "observe")!;
    expect([lookup.instruction, lookup.outcome, lookup.llm, lookup.onGoldenPath]).toEqual(["By name: Click the 'New User' button", "SUCCESS", null, false]);
    const act = outcome.steps.find((s) => s.kind === "act")!;
    expect([act.outcome, act.onGoldenPath]).toEqual(["SUCCESS", true]);
  });

  it("a quoted name that is only where the step happens ('on the Pixel 11 page') is not looked up as the control (review finding)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const { recorder } = fakeRecorder();
    let asked = 0;
    recorder.exactControl = async () => {
      asked++;
      return "xpath=/html[1]/body[1]/a[1]";
    };
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart on the 'Pixel 11' page"));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(asked).toBe(0);
    expect(session.calls.filter((c) => c.op === "observe").map((c) => c.arg)).toEqual(["Click Add to cart on the 'Pixel 11' page"]);
  });

  it("no single element with that exact role and name: the model is asked as before (2026-11-19)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const { recorder } = fakeRecorder();
    recorder.exactControl = async () => null;
    const plan = planOf(step("navigate", "Open"), step("click", "Click the 'Add to cart' button"));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(session.calls.filter((c) => c.op === "observe").map((c) => c.arg)).toEqual(["Click the 'Add to cart' button"]);
  });

  it("a step that names no control, or a search's submit: no direct lookup (2026-11-19)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: (_i, n) => [{ selector: `xpath=/html[1]/body[1]/el[${n + 1}]`, description: "x", method: "click", arguments: [] }] });
    const { recorder } = fakeRecorder({ describe: searchRoles });
    let asked = 0;
    recorder.exactControl = async () => {
      asked++;
      return "xpath=/never";
    };
    const plan = planOf(step("navigate", "Open"), step("click", "Open the cart"), step("search", "Search for 'Pixel'", { inputRef: { source: "literal", key: "Pixel" } }));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(asked).toBe(0);
  });

  it("the step's control is not on the page: the model picks a way there by number, which is clicked, then the control is looked for again (2026-11-19)", async () => {
    const { ctx } = fakeCtx();
    const menu = "xpath=/html[1]/body[1]/button[1]";
    const grills = { selector: "xpath=/html[1]/body[1]/nav[1]/a[2]", description: "Grills", method: "click", arguments: [] };
    // Nothing for the step until the side menu is open.
    let open = false;
    const session = new FakeSession({ observe: () => (open ? [grills] : []), actOn: (el) => {
      if (el.selector === menu) open = true;
      return {};
    } });
    Object.assign(session.page, {
      evaluate: async (script: unknown) =>
        script === CANDIDATES
          ? [
              { selector: menu, label: "Show side menu", kind: "click", type: "button", href: "", submit: false, form: "" },
              { selector: "xpath=/html[1]/body[1]/input[1]", label: "Search", kind: "fill", type: "search", href: "", submit: false, form: "" },
              { selector: "xpath=/html[1]/body[1]/a[9]", label: "Log out", kind: "click", type: "", href: "", submit: false, form: "" },
            ]
          : [],
    });
    const { recorder } = fakeRecorder({ describe: (sel) => (sel === menu ? { role: "button", name: "Show side menu", text: null } : { role: "link", name: "Grills", text: "Grills" }) });
    const asked: WayThereRequest[] = [];
    const wayThere: WayThere = {
      async choose(req) {
        asked.push(req);
        return { index: 0, llm: USAGE };
      },
    };
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Grills category"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder, wayThere });

    expect(asked.map((r) => [r.goal, r.candidates])).toEqual([["Click the Grills category", [{ index: 0, label: "Show side menu" }]]]);
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as ObservedElement).selector)).toEqual([menu, grills.selector]);
    // No free-text "Find the link or button that leads to where you can" lookup.
    expect(session.calls.filter((c) => c.op === "observe").map((c) => c.arg)).toEqual(["Click the Grills category", "Click the Grills category"]);
    const way = outcome.steps.find((s) => s.kind === "observe" && s.instruction.startsWith("By index:"))!;
    expect([way.instruction, way.outcome, way.llm]).toEqual(["By index: the way to: Click the Grills category", "SUCCESS", USAGE]);
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(outcome.steps.filter((s) => s.kind === "act").map((s) => [s.outcome, s.onGoldenPath])).toEqual([["SUCCESS", true], ["SUCCESS", true]]);
  });

  it.each([1, 3])("advances through %i intermediate Continue sections to the missing target on the golden path (KI-088)", async (sections) => {
    const { ctx } = fakeCtx();
    const next = "xpath=/html[1]/body[1]/input[1]";
    const target = { selector: "xpath=/html[1]/body[1]/button[1]", description: "Review", method: "click", arguments: [] };
    let advanced = 0;
    const session = new FakeSession({ observe: () => advanced >= sections ? [target] : [], actOn: (el) => {
      if (el.selector === next) advanced++;
      return {};
    } });
    Object.assign(session.page, { evaluate: async (script: unknown) => script === CANDIDATES
      ? [
        { selector: next, label: "Continue", kind: "click", type: "button", href: "", submit: false, form: "" },
        { selector: "xpath=/html[1]/body[1]/input[2]", label: `Field on section ${advanced}`, kind: "fill", type: "text", href: "", submit: false, form: "" },
      ] : [] });
    const { recorder } = fakeRecorder({ describe: (sel) => ({ role: "button", name: sel === next ? "Continue" : "Review", text: null }) });
    const wayThere: WayThere = { choose: async () => ({ index: 0, llm: USAGE }) };
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Review button"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) },
      { store: memoryStore().store, recorder, wayThere });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(advanced).toBe(sections);
    expect(outcome.steps.filter((s) => s.kind === "act").map((s) => [s.element?.candidates[0], s.onGoldenPath]))
      .toHaveLength(sections + 1);
    expect(outcome.steps.filter((s) => s.kind === "act").every((s) => s.onGoldenPath)).toBe(true);
  });

  it("bounds intermediate recovery even when Continue never reaches the target (KI-088)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: () => [] });
    Object.assign(session.page, { evaluate: async (script: unknown) => script === CANDIDATES
      ? [{ selector: "xpath=/input", label: "Continue", kind: "click", type: "button", href: "", submit: false, form: "" }] : [] });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Continue", text: null }) });
    const wayThere: WayThere = { choose: async () => ({ index: 0, llm: USAGE }) };
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Review button"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) },
      { store: memoryStore().store, recorder, wayThere });
    // The control stays on the same view and cannot advance the step on a retry.
    expect(session.calls.filter((c) => c.op === "actOn")).toHaveLength(1);
    expect(outcome.steps.filter((s) => s.kind === "observe" && s.instruction.startsWith("By index:"))).toHaveLength(1);
  });

  it.each([
    "Click the 'Add Modification' control for 'Uprated Brakes'",
    "Click Add Modification for Uprated Brakes",
    "Click the 'Add Modification' control for 'Uprated Brakes' in the Wheels section",
  ])("uses the item-specific Add control for %s", async (description) => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: () => [{ selector: "#global", description: "Add modifications", method: "click", arguments: [] }] });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "generic", name: null, text: "Add" }) });
    recorder.controlBesideLabel = vi.fn(async (_page, label) => label === "Uprated Brakes" ? "#add-brakes" : null);
    const action = step("click", description);
    const plan = planOf(step("navigate", "Open"), action);
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) },
      { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.calls.filter((call) => call.op === "actOn").map((call) => (call.arg as ObservedElement).selector)).toEqual(["#add-brakes"]);
    expect(recorder.controlBesideLabel).toHaveBeenCalledWith(session.page, "Uprated Brakes", ["add modification", "add"]);
  });

  it("keeps using the named button when its selection count changes", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Add modifications 2/5", text: null }) });
    recorder.exactControl = async (_page, name) => name instanceof RegExp && name.test("Add modifications 2/5") ? "#save" : null;
    const plan = planOf(step("navigate", "Open"), step("click", "Click the 'Add modifications 1/5' button"));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(session.calls.filter((call) => call.op === "actOn").map((call) => (call.arg as ObservedElement).selector)).toEqual(["#save"]);
  });

  it("never lets recovery inherit a destructive goal's permission (KI-088)", async () => {
    const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
    const session = new FakeSession({ observe: () => [] });
    Object.assign(session.page, { evaluate: async (script: unknown) => script === CANDIDATES
      ? [{ selector: "xpath=/button", label: "Continue", kind: "click", type: "button", href: "", submit: false, form: "" }] : [] });
    // The live element changed after candidates were read.
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "Pay now", text: null }) });
    const wayThere: WayThere = { choose: async () => ({ index: 0, llm: USAGE }) };
    const plan = planOf(step("navigate", "Open"), step("click", "Click Confirm to place order", { destructive: true }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) },
      { store: memoryStore().store, recorder, wayThere });
    expect(session.calls.filter((c) => c.op === "actOn")).toHaveLength(0);
    expect(outcome.steps.some((s) => s.outcome === "BLOCKED_BY_POLICY")).toBe(true);
  });

  it("the model sees no way there (-1): the step fails without a free-text lookup (2026-11-19)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: () => [] });
    Object.assign(session.page, {
      evaluate: async (script: unknown) => (script === CANDIDATES ? [{ selector: "xpath=/a", label: "Cart", kind: "click", type: "", href: "", submit: false, form: "" }] : []),
    });
    const wayThere: WayThere = { choose: async () => ({ index: null, llm: USAGE }) };
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Grills category"));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, wayThere });
    expect(session.calls.filter((c) => c.op === "actOn")).toEqual([]);
    expect(session.calls.filter((c) => c.op === "observe").every((c) => !String(c.arg).startsWith("Find the link or button that leads"))).toBe(true);
  });

  it("Phase C: with no way there, opens one matching Browser Use route page as a navigate, then Stagehand does the step there", async () => {
    const { ctx } = fakeCtx();
    const button = { selector: "xpath=/button", description: "Add to cart button", method: "click", arguments: [] };
    const session: FakeSession = new FakeSession({ observe: (): ObservedElement[] => (session.url.endsWith("/products/assam") ? [button] : []) });
    Object.assign(session.page, { evaluate: async () => [] });
    const wayThere: WayThere = { choose: async () => ({ index: null, llm: USAGE }) };
    const routes = [{ title: "Add Assam tea to the cart", goal: "Open the Assam tea product page and add it to the cart.",
      relevantPaths: ["/catalog", "/products/assam"], expectedBehavior: ["The cart lists Assam tea."] }];
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart for Assam tea"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1), discoveryRoutes: routes },
      { store: memoryStore().store, recorder: fakeRecorder().recorder, wayThere });
    const routed = outcome.steps.find((s) => s.discoveryRoute);
    expect(routed).toMatchObject({ kind: "navigate", instruction: "Navigate to https://shop.test/products/assam", outcome: "SUCCESS", onGoldenPath: true });
    expect(session.calls.filter((c) => c.op === "actOn")).toEqual([{ op: "actOn", arg: button }]);
    // One route page per step, never more.
    expect(session.calls.filter((c) => c.op === "navigate")).toHaveLength(2);
  });

  it("Phase C: the guard refusing a route page fails the hint, not the scenario", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({
      observe: () => [],
      navigate: (url) => { if (url.endsWith("/products/assam")) throw new NavigationBlockedError(url, "OFF_DOMAIN_NAVIGATION"); },
    });
    Object.assign(session.page, { evaluate: async () => [] });
    const wayThere: WayThere = { choose: async () => ({ index: null, llm: USAGE }) };
    const routes = [{ title: "Add Assam tea to the cart", goal: "Open the Assam tea product page.", relevantPaths: ["/products/assam"], expectedBehavior: ["Shown."] }];
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart for Assam tea"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1), discoveryRoutes: routes },
      { store: memoryStore().store, recorder: fakeRecorder().recorder, wayThere });
    expect(outcome.steps.find((s) => s.discoveryRoute)).toMatchObject({ outcome: "FAILED", onGoldenPath: false });
    expect(outcome.steps.some((s) => s.outcome === "BLOCKED_BY_POLICY")).toBe(false);
  });

  it("Phase C: asks Browser Use live, once per run, when no stored route fits the step", async () => {
    const { ctx } = fakeCtx();
    const button = { selector: "xpath=/button", description: "Add to cart button", method: "click", arguments: [] };
    const session: FakeSession = new FakeSession({ observe: (): ObservedElement[] => (session.url.endsWith("/products/assam") ? [button] : []) });
    Object.assign(session.page, { evaluate: async () => [] });
    const wayThere: WayThere = { choose: async () => ({ index: null, llm: USAGE }) };
    const findRoutes = vi.fn(async () => [{ title: "Add Assam tea to the cart", goal: "Open the Assam tea product page.", relevantPaths: ["/products/assam"], expectedBehavior: ["Shown."] }]);
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart for Assam tea"), step("click", "Click the Checkout banner"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) },
      { store: memoryStore().store, recorder: fakeRecorder().recorder, wayThere, findRoutes });
    expect(findRoutes).toHaveBeenCalledTimes(1);
    expect(findRoutes).toHaveBeenCalledWith("Click Add to cart for Assam tea");
    expect(outcome.steps.find((s) => s.discoveryRoute)).toMatchObject({ instruction: "Navigate to https://shop.test/products/assam", outcome: "SUCCESS" });
  });

  it("Phase C: a route that does not match the step changes nothing", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: () => [] });
    Object.assign(session.page, { evaluate: async () => [] });
    const wayThere: WayThere = { choose: async () => ({ index: null, llm: USAGE }) };
    const routes = [{ title: "Read the help page", goal: "Open the help page from the footer.", relevantPaths: ["/help"], expectedBehavior: ["Help opens."] }];
    const plan = planOf(step("navigate", "Open"), step("click", "Click Add to cart for Assam tea"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1), discoveryRoutes: routes },
      { store: memoryStore().store, recorder: fakeRecorder().recorder, wayThere });
    expect(outcome.steps.some((s) => s.discoveryRoute)).toBe(false);
    expect(session.calls.filter((c) => c.op === "navigate")).toHaveLength(1);
  });

  it("a click that brings up a password field is marked as having opened a sign-in prompt; a login step never is (KI-073)", async () => {
    const run = async (kind: PlannedStep["kind"], description: string) => {
      const { ctx } = fakeCtx({ secrets: { password: SECRET } });
      let clicked = false;
      const session = new FakeSession({ actOn: () => ((clicked = true), {}) });
      Object.assign(session.page, {
        evaluate: async (script: unknown) => (script === SIGN_IN_STATE_SCRIPT ? { url: session.url, passwordFields: clicked ? 1 : 0 } : []),
      });
      const plan = planOf(step("navigate", "Open"), step(kind, description));
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
      return outcome.steps.find((s) => s.kind === "act")!.signInPrompt;
    };
    expect(await run("click", "Click the 'Add to wishlist' button")).toBe(true);
    expect(await run("login", "Submit the login form")).toBeUndefined();
    expect(await run("click", "Click Sign in")).toBeUndefined();
  });

  it("a page whose sign-in state cannot be read: no mark (KI-073)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    Object.assign(session.page, { evaluate: async () => { throw new Error("detached"); } });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the 'Add to wishlist' button"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(outcome.steps.find((s) => s.kind === "act")!.signInPrompt).toBeUndefined();
  });

  it("a checkpoint on a server error page that stays one is marked with the error; one that recovers is not (KI-074)", async () => {
    const run = async (reads: { title: string; headings: string[]; text: string }[]) => {
      const { ctx } = fakeCtx();
      const session = new FakeSession({ extract: () => ({ cartCount: 1 }) });
      let n = 0;
      Object.assign(session.page, { evaluate: async (script: unknown) => (script === SITE_ERROR_SCRIPT ? reads[Math.min(n++, reads.length - 1)] : []) });
      const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Capture", { checkpoint: "after_add" }));
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
      return { checkpoint: outcome.steps.find((s) => s.kind === "checkpoint")!, waits: session.loadStates.length, reads: n };
    };
    const error = { title: "Shop", headings: ["500 Internal Server Error"], text: "500 Internal Server Error" };
    const fine = { title: "Shop", headings: ["Fred - 3 Burner Gas Grill"], text: "A grill" };
    const stays = await run([error, error]);
    expect(stays.checkpoint.siteError).toBe("500 Internal Server Error");
    expect(stays.reads).toBe(2);
    const recovers = await run([error, fine]);
    expect(recovers.checkpoint.siteError).toBeUndefined();
    const never = await run([fine]);
    expect([never.checkpoint.siteError, never.reads]).toEqual([undefined, 1]);
  });

  describe("a step that still fails is planned again from the page the browser is on (2026-11-19)", () => {
    const grills = "Click the 'Grills' link";
    /** A session where the Grills link is never found. */
    const lost = () => {
      const session = new FakeSession({ observe: (instruction) => (instruction.includes("Grills") ? [] : [{ selector: "xpath=/html[1]/body[1]/a[1]", description: "x", method: "click", arguments: [] }]), extract: () => ({ cartCount: 1 }) });
      Object.assign(session.page, { evaluate: async () => [] });
      return session;
    };
    const plan = () => planOf(step("navigate", "Open"), step("click", grills), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
    const replanner = (answers: (PlannedStep[] | null)[]) => {
      const asked: ReplanInput[] = [];
      const r: Replanner = {
        async replan(input) {
          asked.push(input);
          const steps = answers.shift() ?? null;
          return steps ? { steps } : { steps: null, reason: "model_failed" };
        },
      };
      return { r, asked };
    };

    it("does not announce a rejected replan for on-track steps", async () => {
      const { ctx, events } = fakeCtx();
      const planned = planOf(step("navigate", "Open"), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
      await runExploration(ctx, { plan: planned, requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: null,
      });
      expect(events.filter((e) => e.type === "plan.not_revised")).toEqual([]);
    });

    it.each(["model_failed", "validation_failed", "action_blocked"] as const)("publishes the replanner's %s reason with bounded redacted issues", async (reason) => {
      const { ctx, events } = fakeCtx({ secrets: { password: SECRET } });
      const logged: object[] = [];
      await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder,
        logger: { warn: (obj) => void logged.push(obj) },
        replanner: { async replan() { return { steps: null, reason, issues: [SECRET + "x".repeat(600)] }; } },
      });
      const event = events.find((e) => e.type === "plan.not_revised")!;
      expect(event.payload).toMatchObject({ scenarioId: "SC-1", afterStepId: "PS-2", reason });
      expect(JSON.stringify(event)).not.toContain(SECRET);
      expect((event.payload as { detail: string }).detail).toHaveLength(500);
      expect(logged).toHaveLength(1);
    });

    it.each(["no_replanner", "empty_steps", "too_many_steps", "no_room", "page_closed", "budget_aborted"] as const)("records %s for a recovery attempt", async (reason) => {
      const { ctx, events } = fakeCtx();
      const session = lost();
      const controller = new AbortController();
      // Two steps kept: room for 98 more within the 100-step limit.
      const many = Array.from({ length: 99 }, (_, i): PlannedStep => ({ id: `PS-${i + 4}`, kind: "navigate", description: "Open", criterionIds: [], destructive: false }));
      const planned = plan();
      if (reason === "no_room") planned.scenarios[0]!.steps[2]!.id = "PS-999";
      const r: Replanner = { async replan() {
        if (reason === "page_closed") Object.assign(session.page, { isClosed: () => true });
        if (reason === "budget_aborted") controller.abort();
        return { steps: reason === "too_many_steps" ? many : [] };
      } };
      await runExploration(ctx, { plan: planned, requirement: requirementWith([cartFact]), session, budget: controller.signal }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder,
        replanner: reason === "no_replanner" ? null : r,
      });
      expect(events.filter((e) => e.type === "plan.not_revised").map((e) => e.payload.reason)).toEqual([reason]);
    });

    it("the new steps run; the outcome carries the revised plan and one plan.revised event is published", async () => {
      const { ctx, events } = fakeCtx();
      const session = lost();
      const { r, asked } = replanner([[
        { id: "PS-4", kind: "navigate", description: "Open https://shop.test/grills", criterionIds: [], destructive: false },
        { id: "PS-5", kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ]]);
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });

      expect(asked).toHaveLength(1);
      expect([asked[0]!.failed.id, asked[0]!.done.map((s) => s.id), asked[0]!.remaining.map((s) => s.id), asked[0]!.firstId]).toEqual(["PS-2", ["PS-1"], ["PS-3"], 4]);
      // PS-1 and PS-2 are kept: room for 98 more within the plan's 100 steps (KI-095).
      expect(asked[0]!.maxSteps).toBe(98);
      expect(session.calls.filter((c) => c.op === "navigate").map((c) => c.arg)).toContain("https://shop.test/grills");
      expect(outcome.facts.map((f) => [f.key, f.checkpoint])).toContainEqual(["cartCount", "after_add"]);
      expect(outcome.revisedPlan?.scenarios[0]!.steps.map((s) => s.id)).toEqual(["PS-1", "PS-2", "PS-4", "PS-5"]);
      expect(events.filter((e) => e.type === "plan.revised").map((e) => e.payload)).toEqual([{ scenarioId: "SC-1", afterStepId: "PS-2", stepCount: 2 }]);
    });

    it("tells the replan which values the run already typed, by reference and field only (run_0mwx76owz55f67d2ad3bdc8a1)", async () => {
      const { ctx } = fakeCtx({ testData: { email: "qa@demo.test" } });
      const { r, asked } = replanner([null]);
      const typed = planOf(
        step("navigate", "Open"),
        step("fill", "Type the email into the registration form", { inputRef: { source: "testData", key: "email" } }),
        step("fill", "Choose a password", { inputRef: { source: "testData", key: "new_account_password" } }),
        step("fill", "Type a search term", { inputRef: { source: "literal", key: "grill" } }),
        step("click", grills),
        step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }),
      );
      const inputs: InputGenerator = { generate: async () => ({ value: "Gen-Pass-1!aB", llm: null }) };
      await runExploration(ctx, { plan: typed, requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r, inputs });

      expect(asked[0]!.entered).toEqual([
        { inputRef: { source: "testData", key: "email" }, field: "Type the email into the registration form" },
        { inputRef: { source: "testData", key: "new_account_password" }, field: "Choose a password" },
      ]);
      expect(JSON.stringify(asked[0]!.entered)).not.toContain("Gen-Pass-1!aB");
    });

    it("asks with fresh screenshot evidence, then runs a guided replan", async () => {
      const { ctx, events } = fakeCtx();
      const mem = memoryStore();
      const asked: import("./assistance").AssistanceRequest[] = [];
      const { r, asked: replans } = replanner([null, [
        { id: "PS-4", kind: "navigate", description: "Open https://shop.test/grills", criterionIds: [], destructive: false },
        { id: "PS-5", kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ]]);
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, {
        store: mem.store, recorder: fakeRecorder().recorder, replanner: r,
        assistance: { async ask(request) { asked.push(request); return { kind: "instruction", text: "Open the grills page", by: "user_1" }; } },
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]!.screenshotArtifactId).toBe(`art_${mem.screenshots.findIndex((x) => x.fileName === "assistance-1.png") + 1}`);
      expect(asked[0]!.question).toContain("PS-2");
      expect(replans[1]!.guidance).toBe("Open the grills page");
      expect(outcome.facts.map((f) => f.key)).toContain("cartCount");
      expect(events.filter((e) => e.type.startsWith("assistance.")).map((e) => e.type)).toEqual(["assistance.requested", "assistance.answered"]);
      expect(events.find((e) => e.type === "plan.revised")?.message).toContain("user’s instruction");
    });

    it.each(["stop", "timeout"] as const)("%s keeps today's stop behavior", async (kind) => {
      const { ctx, events } = fakeCtx();
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: null, assistance: { async ask() { return { kind }; } },
      });
      expect(outcome.facts).toEqual([]);
      expect(outcome.revisedPlan).toBeUndefined();
      expect(events.find((e) => e.type === "assistance.answered")?.payload).toMatchObject({ answer: kind });
    });

    it("asks at most three times when guidance cannot produce a usable replan", async () => {
      const { ctx } = fakeCtx();
      const questions: string[] = [];
      await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: null,
        assistance: { async ask(request) { questions.push(request.question); return { kind: "instruction", text: "Try again", by: "u" }; } },
      });
      expect(questions).toHaveLength(3);
      expect(questions[1]).toContain("previous instruction could not be turned into usable steps");
    });

    it("cancelling during the question aborts immediately and closes the browser", async () => {
      const { ctx } = fakeCtx();
      const controller = new AbortController();
      ctx.signal = controller.signal;
      const session = lost();
      await expect(runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: null,
        assistance: { async ask(_request, signal) { controller.abort(new CancelledError()); signal.throwIfAborted(); return { kind: "stop" }; } },
      })).rejects.toBeInstanceOf(CancelledError);
      expect(session.closed).toBe(true);
    });

    it("can ask after both automatic replans are used up", async () => {
      const { ctx } = fakeCtx();
      const again = (id: number): PlannedStep[] => [
        { id: `PS-${id}`, kind: "click", description: grills, criterionIds: [], destructive: false },
        { id: `PS-${id + 1}`, kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ];
      const { r, asked } = replanner([again(4), again(6), [{ id: "PS-8", kind: "navigate", description: "Open https://shop.test/grills", criterionIds: [], destructive: false }]]);
      let requests = 0;
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r,
        assistance: { async ask() { requests++; return { kind: "instruction", text: "Open its URL", by: "u" }; } },
      });
      expect(requests).toBe(1);
      expect(asked.map((x) => x.guidance)).toEqual([undefined, undefined, "Open its URL"]);
      expect(outcome.revisedPlan?.scenarios[0]!.steps.at(-1)!.id).toBe("PS-8");
    });

    it("no usable replan: the scenario stops as before, and the plan is not revised", async () => {
      const { ctx } = fakeCtx();
      const { r } = replanner([null]);
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
      expect(outcome.facts).toEqual([]);
      expect(outcome.revisedPlan).toBeUndefined();
    });

    it("at most two replans a scenario", async () => {
      const { ctx } = fakeCtx();
      const again = (n: number): PlannedStep[] => [
        { id: `PS-${n}`, kind: "click", description: grills, criterionIds: [], destructive: false },
        { id: `PS-${n + 1}`, kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ];
      const { r, asked } = replanner([again(4), again(6), again(8)]);
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
      expect(asked.map((a) => a.failed.id)).toEqual(["PS-2", "PS-4"]);
      expect(outcome.revisedPlan?.scenarios[0]!.steps.map((s) => s.id)).toEqual(["PS-1", "PS-2", "PS-4", "PS-6", "PS-7"]);
    });

    it("a replan with a destructive step is never used, even when the run allows destructive actions (review finding)", async () => {
      const { ctx, events } = fakeCtx({ options: { allowDestructiveActions: true } });
      const { r } = replanner([[
        { id: "PS-4", kind: "click", description: "Click 'Place order'", criterionIds: [], destructive: true },
        { id: "PS-5", kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ]]);
      const session = lost();
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
      expect(outcome.revisedPlan).toBeUndefined();
      expect(session.calls.filter((c) => c.op === "actOn")).toEqual([]);
      expect(events.find((e) => e.type === "plan.not_revised")?.payload).toMatchObject({ reason: "destructive_not_planned", detail: expect.any(String) });
    });

    it("a destructive step the plan still had ahead may be planned again: nothing destructive ran yet (KI-084)", async () => {
      const { ctx, events } = fakeCtx({ options: { allowDestructiveActions: true } });
      const confirm = { id: "PS-5", kind: "click" as const, description: "Click the Confirm order button", criterionIds: [], destructive: true };
      const checkout = planOf(
        step("navigate", "Open"),
        step("click", grills),
        { ...confirm, id: "PS-3" },
        step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }),
      );
      const { r } = replanner([[
        { id: "PS-5", kind: "navigate", description: "Open https://shop.test/grills", criterionIds: [], destructive: false },
        { ...confirm, id: "PS-6", description: "Click 'Confirm' on the order review" },
        { id: "PS-7", kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ]]);
      const outcome = await runExploration(ctx, { plan: checkout, requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
      expect(outcome.revisedPlan?.scenarios[0]!.steps.map((s) => s.id)).toEqual(["PS-1", "PS-2", "PS-5", "PS-6", "PS-7"]);
      expect(events.filter((e) => e.type === "plan.revised")).toHaveLength(1);
    });

    it("a shorter rewording of the planned confirm still matches it; an unrelated destructive step never does (KI-084)", async () => {
      const planned = "Click the Confirm button on the Confirm order page to place the order";
      const checkout = () => planOf(
        step("navigate", "Open"),
        step("click", grills),
        step("click", planned, { destructive: true }),
        step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }),
      );
      const replanWith = (description: string): PlannedStep[] => [
        { id: "PS-5", kind: "navigate", description: "Open https://shop.test/grills", criterionIds: [], destructive: false },
        { id: "PS-6", kind: "click", description, criterionIds: [], destructive: true },
        { id: "PS-7", kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ];
      const run = async (description: string) => {
        const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
        const { r } = replanner([replanWith(description)]);
        return (await runExploration(ctx, { plan: checkout(), requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r })).revisedPlan;
      };
      expect(await run("Click the Confirm button")).toBeDefined();
      expect(await run("Click the delete my account button")).toBeUndefined();
    });

    it("once a destructive step may have run, a replan never does one again (KI-084)", async () => {
      const { ctx, events } = fakeCtx({ options: { allowDestructiveActions: true } });
      const placed = planOf(
        step("navigate", "Open"),
        step("click", "Place the order", { destructive: true }),
        step("click", grills),
        step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }),
      );
      const { r } = replanner([[
        { id: "PS-5", kind: "click", description: "Click the Confirm order button", criterionIds: [], destructive: true },
        { id: "PS-6", kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ]]);
      const outcome = await runExploration(ctx, { plan: placed, requirement: requirementWith([cartFact]), session: lost(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
      expect(outcome.revisedPlan).toBeUndefined();
      expect(events.find((e) => e.type === "plan.not_revised")?.payload).toMatchObject({ reason: "destructive_ran", detail: expect.any(String) });
    });

    describe("a destructive step that failed before anything was clicked never ran (KI-085)", () => {
      const confirm = "Click the Confirm order button";
      const checkout = () => planOf(step("navigate", "Open"), step("click", confirm, { destructive: true }), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
      const element = { selector: "xpath=/html[1]/body[1]/a[1]", description: "x", method: "click", arguments: [] };
      /** The Confirm button is not on the page (one Continue was missed); everything else is. */
      const noConfirm = (actOn?: FakeSessionScript["actOn"]) => {
        const session = new FakeSession({ observe: (i) => (i.includes("Confirm") ? [] : [element]), extract: () => ({ cartCount: 1 }), ...(actOn ? { actOn } : {}) });
        Object.assign(session.page, { evaluate: async () => [] });
        return session;
      };
      const continueThenCapture: PlannedStep[] = [
        { id: "PS-4", kind: "click", description: "Click Continue on the payment information step", criterionIds: [], destructive: false },
        { id: "PS-5", kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
      ];

      it("is planned again", async () => {
        const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
        const { r, asked } = replanner([continueThenCapture]);
        const outcome = await runExploration(ctx, { plan: checkout(), requirement: requirementWith([cartFact]), session: noConfirm(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
        expect(asked.map((a) => a.failed.id)).toEqual(["PS-2"]);
        expect(outcome.revisedPlan?.scenarios[0]!.steps.map((s) => s.id)).toEqual(["PS-1", "PS-2", "PS-4", "PS-5"]);
      });

      it("and the user is asked when no replan helps", async () => {
        const { ctx } = fakeCtx({ options: { allowDestructiveActions: true } });
        let asked = 0;
        await runExploration(ctx, { plan: checkout(), requirement: requirementWith([cartFact]), session: noConfirm(), budget: ctx.budgetSignal(1) }, {
          store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: null,
          assistance: { async ask() { asked++; return { kind: "stop" }; } },
        });
        expect(asked).toBe(1);
      });

      it("one whose click was dispatched may have run: never planned again, never asked about", async () => {
        const { ctx, events } = fakeCtx({ options: { allowDestructiveActions: true } });
        const { r, asked } = replanner([continueThenCapture]);
        let questions = 0;
        const session = new FakeSession({ observe: () => [element], actOn: () => ({ success: false, message: "timed out" }) });
        Object.assign(session.page, { evaluate: async () => [] });
        await runExploration(ctx, { plan: checkout(), requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, {
          store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r,
          assistance: { async ask() { questions++; return { kind: "stop" }; } },
        });
        expect([asked.length, questions]).toEqual([0, 0]);
      expect(events.find((e) => e.type === "plan.not_revised")?.payload).toMatchObject({ reason: "may_have_run", detail: expect.any(String) });
      });
    });

    it("a step blocked by policy is never planned again", async () => {
      const { ctx } = fakeCtx();
      const { r, asked } = replanner([[]]);
      const session = new FakeSession({ navigate: (url) => { if (url.includes("blocked")) throw new NavigationBlockedError("blocked", "TARGET_BLOCKED_BY_POLICY" as never); } });
      const blocked = planOf(step("navigate", "Open"), step("navigate", "Open https://shop.test/blocked"), step("capture_checkpoint", "Capture", { checkpoint: "after_add" }));
      await runExploration(ctx, { plan: blocked, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
      expect(asked).toEqual([]);
    });
  });

  describe("a click that opens a sign-in prompt the plan does not get past (KI-080)", () => {
    // Unquoted controls: the fake page names no element, so a named one would be looked for elsewhere (KI-072).
    const wishlist = "Click the wishlist button on the product page";
    /** The first click brings up a password field; the next one takes it away. */
    const prompting = () => {
      let open = false;
      const session = new FakeSession({
        observe: () => [{ selector: "xpath=/html[1]/body[1]/button[1]", description: "button", method: "click", arguments: [] }],
        actOn: (_el, n) => ((open = n === 0), {}),
        extract: () => ({ cartCount: 1 }),
      });
      Object.assign(session.page, { evaluate: async (script: unknown) => (script === SIGN_IN_STATE_SCRIPT ? { url: session.url, passwordFields: open ? 1 : 0 } : []) });
      return session;
    };
    const capture = (id: string): PlannedStep => ({ id, kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false });
    const click = (id: string, description: string, destructive = false): PlannedStep => ({ id, kind: "click", description, criterionIds: [], destructive });
    const replanner = (answers: (PlannedStep[] | null)[]) => {
      const asked: ReplanInput[] = [];
      const r: Replanner = {
        async replan(input) {
          asked.push(input);
          const steps = answers.shift() ?? null;
          return steps ? { steps } : { steps: null, reason: "model_failed" };
        },
      };
      return { r, asked };
    };
    const explore = (plan: TestPlan, r: Replanner, options: CtxOptions["options"] = {}) => {
      const { ctx } = fakeCtx({ options });
      const session = prompting();
      const outcome = runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: r });
      return { outcome, session };
    };

    it("the rest is planned again to get past it, the step is done again and the scenario goes on", async () => {
      const { r, asked } = replanner([[click("PS-4", "Click the continue as guest button"), click("PS-5", wishlist), capture("PS-6")]]);
      const { outcome: running } = explore(planOf(step("navigate", "Open"), step("click", wishlist), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] })), r);
      const outcome = await running;

      expect(asked.map((a) => [a.signIn, a.failed.id, a.remaining.map((s) => s.id)])).toEqual([[true, "PS-2", ["PS-3"]]]);
      expect(outcome.stopReason).toBe("COMPLETED");
      expect(outcome.steps.filter((s) => s.kind === "act" && s.onGoldenPath).map((s) => s.plannedStepId)).toEqual(["PS-2", "PS-4", "PS-5"]);
      expect(outcome.facts.map((f) => [f.key, f.checkpoint])).toContainEqual(["cartCount", "after_add"]);
      expect(outcome.revisedPlan?.scenarios[0]!.steps.map((s) => s.id)).toEqual(["PS-1", "PS-2", "PS-4", "PS-5", "PS-6"]);
    });

    it("a plan whose next step gets past it (checkout as guest) is followed as it is", async () => {
      const { r, asked } = replanner([]);
      const { outcome } = explore(planOf(step("navigate", "Open"), step("click", "Click the checkout button"), step("click", "Click the checkout as guest button"), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] })), r, { allowDestructiveActions: true });
      expect((await outcome).stopReason).toBe("COMPLETED");
      expect(asked).toEqual([]);
    });

    it("the replan may do the prompted destructive step again, or one planned after it, but no other destructive step", async () => {
      const plan = () => planOf(step("navigate", "Open"), step("click", "Click the checkout button"), step("click", "Click the confirm order button", { destructive: true }), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
      const again = replanner([[click("PS-5", "Click the continue as guest button"), click("PS-6", "Click the checkout button", true), click("PS-7", "Click the confirm order button", true), capture("PS-8")]]);
      expect((await explore(plan(), again.r, { allowDestructiveActions: true }).outcome).revisedPlan?.scenarios[0]!.steps.map((s) => s.id)).toEqual(["PS-1", "PS-2", "PS-5", "PS-6", "PS-7", "PS-8"]);
      const other = replanner([[click("PS-5", "Click the continue as guest button"), click("PS-6", "Click the delete my account button", true), capture("PS-7")]]);
      expect((await explore(plan(), other.r, { allowDestructiveActions: true }).outcome).revisedPlan).toBeUndefined();
    });

    it("no usable replan: the plan goes on as it was", async () => {
      const { r } = replanner([null]);
      const { outcome } = explore(planOf(step("navigate", "Open"), step("click", wishlist), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] })), r);
      const done = await outcome;
      expect(done.stopReason).toBe("COMPLETED");
      expect(done.revisedPlan).toBeUndefined();
      expect(done.steps.some((s) => s.kind === "checkpoint" && s.plannedStepId === "PS-3")).toBe(true);
    });
  });

  it("namedControl: the control a click step names, and its roles", () => {
    expect(namedControl("Click the Add to wishlist button for the product")).toEqual({ name: "Add to wishlist", roles: ["button"] });
    expect(namedControl("Click 'Add to cart'")).toEqual({ name: "Add to cart", roles: ["button", "link"] });
    expect(namedControl("Click the 'Grills' link in the category navigation")).toEqual({ name: "Grills", roles: ["link"] });
    expect(namedControl("Click the cart icon in the header")).toBeNull(); // "cart" is lowercase: a noun, not a label
    expect(namedControl("Click the button")).toBeNull();
    expect(namedControl("Click the red button in the danger zone")).toBeNull();
    expect(namedControl("Click the Galaxy S27 product link")).toEqual({ name: "Galaxy S27", roles: ["link"] });
    expect(namedControl("Open the cart page")).toBeNull();
    expect(namedControl("Submit the login form")).toBeNull();
  });

  it("quotedNames: the names a description quotes", () => {
    expect(quotedNames("Click the 'Grills' link")).toEqual(["Grills"]);
    expect(quotedNames('Click "New User", then ‘Sign in’')).toEqual(["New User", "Sign in"]);
    expect(quotedNames("Open the customer's account page")).toEqual([]);
  });

  it("search whose submit fails once then succeeds: exactly one golden fill + one golden act, both from the retry", async () => {
    const { ctx, events } = fakeCtx();
    const session = new FakeSession({ actOn: (_el, n) => (n === 0 ? { success: false, message: "submit did nothing" } : {}) });
    const mem = memoryStore();
    const plan = planOf(step("navigate", "Open"), step("search", "Search for the product", { inputRef: { source: "literal", key: "iPhone 17 Pro" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder({ describe: searchRoles }).recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false], // attempt 1
      [2, "fill", "PS-2", "SUCCESS", false],
      [3, "observe", "PS-2", "SUCCESS", false],
      [4, "act", "PS-2", "FAILED", false],
      [5, "observe", "PS-2", "SUCCESS", false], // attempt 2
      [6, "fill", "PS-2", "SUCCESS", true],
      [7, "observe", "PS-2", "SUCCESS", false],
      [8, "act", "PS-2", "SUCCESS", true],
    ]);
    // Persisted and published once each, in order, with the final flag.
    expect(mem.steps).toEqual(outcome.steps);
    expect(events.filter((e) => e.type === "step.recorded").map((e) => (e.payload as { index: number }).index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("search failing both attempts: no step of that planned step is on the golden path", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ actOn: () => ({ success: false, message: "submit did nothing" }) });
    const mem = memoryStore();
    const plan = planOf(step("navigate", "Open"), step("search", "Search for the product", { inputRef: { source: "literal", key: "iPhone 17 Pro" } }), step("click", "Click the first result"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    const search = outcome.steps.filter((s) => s.plannedStepId === "PS-2");
    expect(search.map((s) => [s.kind, s.outcome])).toEqual([
      ["observe", "SUCCESS"],
      ["fill", "SUCCESS"],
      ["observe", "SUCCESS"],
      ["act", "FAILED"],
      ["observe", "SUCCESS"],
      ["fill", "SUCCESS"],
      ["observe", "SUCCESS"],
      ["act", "FAILED"],
    ]);
    expect(search.some((s) => s.onGoldenPath)).toBe(false);
    expect(mem.steps).toEqual(outcome.steps);
    expect(outcome.steps.some((s) => s.plannedStepId === "PS-3")).toBe(false);
  });

  it("a search stopped by the budget mid-execution persists its held steps off the golden path", async () => {
    const { ctx, budget } = fakeCtx();
    const session = new FakeSession({
      observe: (_i, n) => {
        if (n === 1) {
          budget.abort(new DOMException("The operation timed out.", "TimeoutError"));
          throw budget.signal.reason;
        }
        return [{ selector: "xpath=/html[1]/body[1]/input[1]", description: "search box", method: "fill", arguments: [] }];
      },
    });
    const mem = memoryStore();
    const plan = planOf(step("navigate", "Open"), step("search", "Search for the product", { inputRef: { source: "literal", key: "iPhone 17 Pro" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder });
    expect(outcome.stopReason).toBe("EXPLORATION_BUDGET_EXHAUSTED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "fill", "PS-2", "SUCCESS", false], // its submit never ran
    ]);
    expect(mem.steps).toEqual(outcome.steps);
    expect(session.ops()).not.toContain("actOn");
  });

  it("select with an inputRef selects our value deterministically (never actOn)", async () => {
    const { ctx } = fakeCtx({ testData: { size: "M" } });
    const session = new FakeSession({ observe: () => [{ selector: "xpath=/html[1]/body[1]/select[1]", description: "size", method: "selectOptionFromDropdown", arguments: ["XL"] }] });
    const { recorder, selects } = fakeRecorder({ describe: () => ({ role: "combobox", name: "Size", text: null }) });
    const plan = planOf(step("navigate", "Open"), step("select", "Choose the size", { inputRef: { source: "testData", key: "size" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(selects).toEqual([{ selector: "xpath=/html[1]/body[1]/select[1]", value: "M" }]);
    expect(session.ops()).not.toContain("actOn");
    expect(outcome.steps.at(-1)).toMatchObject({ kind: "fill", onGoldenPath: true, inputRef: { source: "testData", key: "size" } });
  });

  it("a custom dropdown's choice (KI-097) is recorded as `choose`, so the generated test replays it with chooseOption", async () => {
    const { ctx } = fakeCtx({ testData: { month: "December" } });
    const session = new FakeSession({ observe: () => [{ selector: "xpath=/html[1]/body[1]/ng-select[1]/input[1]", description: "month", method: "click", arguments: [] }] });
    const { recorder, selects } = fakeRecorder({ describe: () => ({ role: "combobox", name: "PurchaseDateMonth", text: null }), selectMethod: "choose" });
    const plan = planOf(step("navigate", "Open"), step("select", "Select December as the purchase month", { inputRef: { source: "testData", key: "month" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(selects).toEqual([{ selector: "xpath=/html[1]/body[1]/ng-select[1]/input[1]", value: "December" }]);
    expect(outcome.steps.at(-1)).toMatchObject({ kind: "fill", outcome: "SUCCESS", onGoldenPath: true, fillMethod: "choose" });
  });

  it("boolean facts (R24): read as `visible` only when a visible outcome references them; otherwise MODEL_EXTRACTED without a DOM read", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ extract: () => ({ bannerShown: true, inStock: true }) });
    const { recorder, captures } = fakeRecorder();
    const facts = [
      { key: "bannerShown", checkpoint: "after_add", description: "Added banner is shown", valueType: "boolean" as const },
      { key: "inStock", checkpoint: "after_add", description: "Product is in stock", valueType: "boolean" as const },
    ];
    const requirement = requirementWith(facts, { kind: "visible", fact: { key: "bannerShown", checkpoint: "after_add" }, expected: true });
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Capture", { checkpoint: "after_add" }));
    const outcome = await runExploration(ctx, { plan, requirement, session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(captures.map((c) => [c.key, c.mode, c.element !== null])).toEqual([
      ["bannerShown", "visible", true],
      ["inStock", null, false],
    ]);
    expect(outcome.facts.map((f) => [f.key, f.provenance])).toEqual([
      ["url", "DOM_VERIFIED"],
      ["bannerShown", "DOM_VERIFIED"],
      ["inStock", "MODEL_EXTRACTED"],
    ]);
    // Only the fact that gets a DOM read is located.
    expect(session.calls.filter((c) => c.op === "observe")).toHaveLength(1);
  });

  it("wait_for polls observe (bounded) until the element appears", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession({ observe: (_i, n) => (n < 1 ? [] : [{ selector: "xpath=/html[1]/body[1]/p[1]", description: "banner", method: null, arguments: [] }]) });
    const plan = planOf(step("navigate", "Open"), step("wait_for", "Wait for the Added to cart message"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, pollIntervalMs: 1 });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "SUCCESS", false],
    ]);
  });

  it("captures transient notification evidence and its screenshot before slow model work", async () => {
    const { ctx } = fakeCtx();
    const order: string[] = [];
    const session = new FakeSession({ extract: () => { order.push("extract"); return { cartCount: 1 }; } });
    const mem = memoryStore();
    const recorder: RecorderPort = {
      ...fakeRecorder().recorder,
      captureEarlyFact: async (_page, request, _criteria, stepId) => {
        if (request.key !== "bannerShown") return null;
        order.push("early");
        return { key: request.key, checkpoint: request.checkpoint, stepId, value: true, provenance: "DOM_VERIFIED",
          read: { mode: "visible", element: { candidates: [{ strategy: "text", text: "Item added to cart", exact: true }], chosenIndex: 0, framePath: [] } } };
      },
    };
    const requirement = requirementWith([
      { key: "bannerShown", checkpoint: "after_add", description: 'Popup reading "Item added to cart"', valueType: "boolean" }, cartFact,
    ], { kind: "visible", fact: { key: "bannerShown", checkpoint: "after_add" }, expected: true });
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read the result", { checkpoint: "after_add" }));
    const outcome = await runExploration(ctx, { plan, requirement, session, budget: ctx.budgetSignal(1) }, {
      recorder, store: { ...mem.store, saveScreenshot: async (input) => { order.push("screenshot"); return mem.store.saveScreenshot(input); } },
    });
    expect(order.slice(order.indexOf("early"), order.indexOf("extract") + 1)).toEqual(["early", "screenshot", "extract"]);
    expect(outcome.facts.find((f) => f.key === "bannerShown")).toMatchObject({ value: true, provenance: "DOM_VERIFIED" });
    expect(session.calls.filter((c) => c.op === "extract")[0]?.arg).not.toContain("bannerShown");
  });

  describe("a slow checkout run (KI-102: demowebshop, run_0mxkbealv80829bdcac3391b2)", () => {
    const bannerText = "The product has been added to your shopping cart";
    const banner = { key: "addedBannerText", checkpoint: "after_add", description: "The text of the banner shown after clicking Add to cart", valueType: "string" as const };
    const bannerCheck = { kind: "text_matches" as const, fact: { key: "addedBannerText", checkpoint: "after_add" }, match: { mode: "equals" as const, value: bannerText, caseSensitive: false } };

    it("reads a banner right after the click, before the step review, and skips the wait for it", async () => {
      // The site hides its banner 3.5 s after Add to cart; the review's model call came first and the banner was gone.
      const { ctx } = fakeCtx();
      const order: string[] = [];
      const session = new FakeSession({
        observe: (instruction) => {
          order.push(`observe:${instruction}`);
          return [{ selector: "xpath=/html[1]/body[1]/button[1]", description: "Add to cart", method: "click", arguments: [] }];
        },
        actOn: () => {
          order.push("click");
          return {};
        },
        extract: () => {
          order.push("extract");
          return {};
        },
      });
      Object.assign(session.page, { frames: () => [{ evaluate: async () => ({ title: "Product", html: "<button>Add to cart</button>", dialogs: [] }) }] });
      const recorder: RecorderPort = {
        ...fakeRecorder({ describe: () => ({ role: "button", name: "Add to cart", text: "Add to cart" }) }).recorder,
        notificationTexts: async () => [],
        captureEarlyFact: async (_page, request, _criteria, stepId) => {
          order.push("early");
          return { key: request.key, checkpoint: request.checkpoint, stepId, value: bannerText, provenance: "DOM_VERIFIED",
            read: { mode: "text", element: { candidates: [{ strategy: "css", selector: "#bar-notification .content" }], chosenIndex: 0, framePath: [] } } };
        },
      };
      const plan = planOf(
        step("navigate", "Open"),
        step("click", "Click the 'Add to cart' button"),
        step("wait_for", `Wait for the '${bannerText}' banner`),
        step("capture_checkpoint", "Read the banner", { checkpoint: "after_add" }),
      );
      const stepReviewer = { review: async () => {
        order.push("review");
        return { verdict: "on_track" as const, observation: "The banner is shown", reason: "The product was added" };
      } };
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([banner], bannerCheck), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder, stepReviewer });
      expect(outcome.stopReason).toBe("COMPLETED");
      const click = order.indexOf("click");
      expect(order.indexOf("early")).toBeGreaterThan(click);
      expect(order.indexOf("early")).toBeLessThan(order.indexOf("review", click));
      expect(order.filter((o) => o.startsWith("observe:Wait for"))).toEqual([]);
      expect(order).not.toContain("extract");
      expect(outcome.facts.find((f) => f.key === "addedBannerText")).toMatchObject({ value: bannerText, provenance: "DOM_VERIFIED" });
    });

    it("finds a fill's field by its quoted label, a trailing colon allowed, without asking the model", async () => {
      const { ctx } = fakeCtx({ testData: { firstName: "Ana" } });
      const field = "xpath=/html[1]/body[1]/form[1]/input[1]";
      const session = new FakeSession({ observe: () => { throw new Error("no model lookup expected"); } });
      const { recorder, fills } = fakeRecorder({ describe: () => ({ role: "textbox", name: "First name:", text: null }) });
      const asked: (string | RegExp)[] = [];
      recorder.exactControl = async (_page, name) => {
        asked.push(name);
        return typeof name !== "string" && name.test("First name:") ? field : null;
      };
      const plan = planOf(step("navigate", "Open"), step("fill", "Fill the 'First name' field", { inputRef: { source: "testData", key: "firstName" } }));
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
      expect(outcome.stopReason).toBe("COMPLETED");
      expect(fills).toEqual([{ selector: field, value: "Ana" }]);
      expect(outcome.steps.filter((s) => s.kind === "observe").map((s) => [s.instruction, s.llm])).toEqual([["By label: Fill the 'First name' field", null]]);
      const pattern = asked[0] as RegExp;
      expect(["First name", "first name *", "First name:"].every((n) => pattern.test(n))).toBe(true);
      expect(["First name of the cardholder", "Last name:"].some((n) => pattern.test(n))).toBe(false);
    });

    it("the quoted label of a fill: one quoted name before a field word, never a quoted value", () => {
      expect(fieldLabel("Fill the 'First name' field")).toBe("First name");
      expect(fieldLabel("Select the option in the 'Country' dropdown")).toBe("Country");
      expect(fieldLabel("Type the zip into the \"Zip / postal code\" text field")).toBe("Zip / postal code");
      expect(fieldLabel("Type 'John' into the first name field")).toBeNull();
      expect(fieldLabel("Click the 'Continue' button")).toBeNull();
      expect(fieldLabel("Fill the 'Email' field and the 'Phone' field")).toBeNull();
    });

    it("a reading's element lookup that timed out is not tried a second way", async () => {
      // The mini-cart list: "Find the list or container" timed out after 72 s, then "Find the element that shows" after 74 s.
      const items = { key: "miniCartItems", checkpoint: "hover", description: "The items in the mini-cart", valueType: "string_list" as const };
      const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read the mini-cart", { checkpoint: "hover" }));
      const lookups = async (fail: () => never | []) => {
        const { ctx } = fakeCtx();
        const session = new FakeSession({ observe: fail, extract: () => ({ miniCartItems: ["Build your own expensive computer"] }) });
        await runExploration(ctx, { plan, requirement: requirementWith([items]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
        return session.calls.filter((c) => c.op === "observe").length;
      };
      expect(await lookups(() => { throw new Error("Stagehand observe failed: RPC response timed out: stagehand.observe"); })).toBe(1);
      expect(await lookups(() => [])).toBe(2);
    });
  });

  it("a list fact's reads say that a message shown in place of the list (e.g. an empty cart) is what it lists (KI-001)", async () => {
    // In CI mode an empty cart reads as ["Your cart is empty"], the message in the list's place, so a check that the
    // cart contains an item FAILs; a model that answers null instead leaves it FACT_NOT_OBSERVED.
    const { ctx } = fakeCtx();
    const session = new FakeSession({ extract: () => ({ cartItems: ["Your cart is empty"], cartCount: 1 }) });
    const cartItems = { key: "cartItems", checkpoint: "cart_page", description: "The products listed in the cart", valueType: "string_list" as const };
    const cartCount = { key: "cartCount", checkpoint: "cart_page", description: "The cart badge count", valueType: "number" as const };
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read the cart", { checkpoint: "cart_page" }));
    await runExploration(ctx, { plan, requirement: requirementWith([cartItems, cartCount]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    const extract = session.calls.find((c) => c.op === "extract")!.arg as string;
    expect(extract).toMatch(/message in place of the list .* its only item/i);
    // Stagehand's element ids ("0-128") are not page text (KI-001).
    expect(extract).toMatch(/the text the page shows, never element ids/i);
    const observes = session.calls.filter((c) => c.op === "observe").map((c) => c.arg as string);
    expect(observes.find((o) => o.includes("The products listed in the cart"))).toMatch(/or the message shown in its place/i);
    expect(observes.find((o) => o.includes("The cart badge count"))).not.toMatch(/in its place/);

    // Without a list fact, the extract keeps its one rule.
    const plain = new FakeSession({ extract: () => ({ cartCount: 1 }) });
    await runExploration(ctx, { plan, requirement: requirementWith([{ ...cartCount, checkpoint: "cart_page" }]), session: plain, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(plain.calls.find((c) => c.op === "extract")!.arg as string).not.toMatch(/in place of the list/);
  });

  it("a checkpoint's reading carries its planned step, which says which item is meant (KI-104)", async () => {
    // ShopVN adds items from their cards on /home: no product page. "Read on its product page" alone read as null.
    const { ctx } = fakeCtx();
    const session = new FakeSession({ extract: () => ({ selectedProductName: "Áo thun nam" }) });
    const name = { key: "selectedProductName", checkpoint: "product_page", description: "The name of the product chosen to buy, read on its product page", valueType: "string" as const };
    const read = step("capture_checkpoint", "Capture the home page product listing to read the name of the selected product ('Áo thun nam' card)", { checkpoint: "product_page" });
    await runExploration(ctx, { plan: planOf(step("navigate", "Open"), read), requirement: requirementWith([name]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    const extract = session.calls.find((c) => c.op === "extract")!.arg as string;
    expect(extract).toContain("- selectedProductName: The name of the product chosen to buy, read on its product page (string)");
    expect(extract).toMatch(/names a page the test is not on, read the value where the step says/);
    expect(extract).toContain("The step: Capture the home page product listing to read the name of the selected product ('Áo thun nam' card)");
  });

  it("a fill that finds a link (the way to the field) follows it once and fills the field there (KI-001)", async () => {
    // e.g. "Search the catalog" on a page without a search box: the explorer points at the "Products" link.
    const { ctx } = fakeCtx();
    const link = { selector: "xpath=/html[1]/body[1]/header[1]/a[1]", description: "Products link", method: "click", arguments: [] };
    const field = { selector: "xpath=/html[1]/body[1]/form[1]/input[1]", description: "Search products", method: "fill", arguments: [] };
    const submit = { selector: "xpath=/html[1]/body[1]/form[1]/button[1]", description: "Search", method: "click", arguments: [] };
    const session = new FakeSession({ observe: (instruction, n) => (instruction.startsWith("Find the button") ? [submit] : n === 0 ? [link] : [field]) });
    const roles: Record<string, string> = { [link.selector]: "link", [field.selector]: "searchbox", [submit.selector]: "button" };
    const { recorder, fills } = fakeRecorder({ describe: (selector) => ({ role: roles[selector] ?? "button", name: null, text: null }) });
    const plan = planOf(step("navigate", "Open"), step("search", "Search the catalog for the Galaxy S27", { inputRef: { source: "literal", key: "Galaxy S27" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "act", "PS-2", "SUCCESS", true],
      [3, "observe", "PS-2", "SUCCESS", false],
      [4, "fill", "PS-2", "SUCCESS", true],
      [5, "observe", "PS-2", "SUCCESS", false],
      [6, "act", "PS-2", "SUCCESS", true],
    ]);
    expect(fills).toEqual([{ selector: field.selector, value: "Galaxy S27" }]);
    expect((session.calls.filter((c) => c.op === "actOn")[0]!.arg as { selector: string }).selector).toBe(link.selector);

    // A link again on the next page: the fill fails as before (no second hop).
    const { ctx: ctx2 } = fakeCtx();
    const loop = new FakeSession({ observe: () => [link] });
    const failed = await runExploration(ctx2, { plan, requirement: requirementWith([]), session: loop, budget: ctx2.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(failed.steps.filter((s) => s.kind === "fill").map((s) => [s.outcome, s.error])).toEqual([
      ["FAILED", "The field resolved to a link again after following one"],
      ["FAILED", "The field resolved to a link again after following one"],
    ]);
    // One hop per attempt (a step gets one retry); a failed search attempt's steps are not on the golden path.
    expect(failed.steps.filter((s) => s.kind === "act").map((s) => [s.outcome, s.onGoldenPath])).toEqual([
      ["SUCCESS", false],
      ["SUCCESS", false],
    ]);
  });

  it("a fill that finds a button asks once more for the text field itself (KI-001)", async () => {
    // "Search the shop for the term entered in the search field": the explorer returned the Search button twice.
    const { ctx } = fakeCtx();
    const button = { selector: "xpath=/html[1]/body[1]/form[1]/button[1]", description: "Search", method: "click", arguments: [] };
    const field = { selector: "xpath=/html[1]/body[1]/form[1]/input[1]", description: "Search products", method: "fill", arguments: [] };
    const session = new FakeSession({
      observe: (instruction) => (instruction.startsWith("Find the text field to type into") ? [field] : instruction.startsWith("Find the button that submits") ? [button] : [button]),
    });
    const roles: Record<string, string> = { [button.selector]: "button", [field.selector]: "searchbox" };
    const { recorder, fills } = fakeRecorder({ describe: (selector) => ({ role: roles[selector] ?? "button", name: null, text: null }) });
    const plan = planOf(step("navigate", "Open"), step("search", "Search the shop for the term entered in the search field", { inputRef: { source: "literal", key: "iPhone" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(fills).toEqual([{ selector: field.selector, value: "iPhone" }]);
    expect(outcome.steps.filter((s) => s.kind === "observe").map((s) => s.instruction.split(":")[0])).toEqual([
      "Search the shop for the term entered in the search field",
      "Find the text field to type into, not a button or link",
      "Find the button that submits this search, not the text field the query was typed into",
    ]);
  });

  it("a click with nothing to click on the page asks once for the way there, follows it and clicks (KI-001)", async () => {
    // After logging in, the plan clicks a product link the account page does not show; the Products link leads to it.
    const { ctx } = fakeCtx();
    const products = { selector: "xpath=/html[1]/body[1]/header[1]/a[1]", description: "Products link", method: "click", arguments: [] };
    const product = { selector: "xpath=/html[1]/body[1]/main[1]/a[3]", description: "Galaxy S27", method: "click", arguments: [] };
    let onProducts = false;
    const session = new FakeSession({
      observe: (instruction) => (instruction.startsWith("Find the link or button that leads to") ? [products] : onProducts ? [product] : []),
      actOn: (el) => {
        if (el.selector === products.selector) onProducts = true;
        return {};
      },
    });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the Galaxy S27 product link"));
    const names: Record<string, string> = { [products.selector]: "Products", [product.selector]: "Galaxy S27" };
    const { recorder } = fakeRecorder({ describe: (selector) => ({ role: "link", name: names[selector] ?? null, text: null }) });
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "SUCCESS", false],
      [3, "act", "PS-2", "SUCCESS", true],
      [4, "observe", "PS-2", "SUCCESS", false],
      [5, "act", "PS-2", "SUCCESS", true],
    ]);
    expect(outcome.steps[2]!.instruction).toBe("Find the link or button that leads to where you can: Click the Galaxy S27 product link");
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as { selector: string }).selector)).toEqual([products.selector, product.selector]);
  });

  it("the way there that is the step's own control (the model missed it, then chose it) does the step: it is not looked for again (KI-050)", async () => {
    // demoqa /login: "Click the New User button" found nothing; the way there was the New User button, which opened
    // /register. Looking for "New User" again on /register found nothing and exploration stopped.
    const { ctx } = fakeCtx();
    const newUser = { selector: "xpath=/html[1]/body[1]/form[1]/button[2]", description: "New User button", method: "click", arguments: [] };
    const session = new FakeSession({
      observe: (instruction) => (instruction.startsWith("Find the link or button that leads to") ? [newUser] : []),
    });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "New User", text: "New User" }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the New User button to open the registration form"), step("navigate", "Open https://shop.test/register"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "SUCCESS", false],
      [3, "act", "PS-2", "SUCCESS", true],
      [4, "navigate", "PS-3", "SUCCESS", true],
    ]);
  });

  it("a way there the step only names as a place (\"… on the Login page\") is followed, then the control is looked for", async () => {
    const { ctx } = fakeCtx();
    const login = { selector: "xpath=/html[1]/body[1]/nav[1]/a[1]", description: "Login link", method: "click", arguments: [] };
    const newUser = { selector: "xpath=/html[1]/body[1]/form[1]/button[2]", description: "New User button", method: "click", arguments: [] };
    let onLogin = false;
    const session = new FakeSession({
      observe: (instruction) => (instruction.startsWith("Find the link or button that leads to") ? [login] : onLogin ? [newUser] : []),
      actOn: (el) => {
        if (el.selector === login.selector) onLogin = true;
        return {};
      },
    });
    const names: Record<string, string> = { [login.selector]: "Login", [newUser.selector]: "New User" };
    const { recorder } = fakeRecorder({ describe: (selector) => ({ role: "button", name: names[selector] ?? null, text: null }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Click the New User button on the Login page"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as { selector: string }).selector)).toEqual([login.selector, newUser.selector]);
  });

  it("a way there whose name only describes the step's control (\"Submit the login form\" → the Login link) is not taken for the step", async () => {
    // demoqa /register (run_0muy3l414c634bc3a426e3f4c): the way there for "Submit the login form" was the sidebar Login
    // link; taking its click for the login recorded a login that never happened.
    const { ctx } = fakeCtx();
    const loginLink = { selector: "xpath=/html[1]/body[1]/nav[1]/a[1]", description: "Login link", method: "click", arguments: [] };
    const loginButton = { selector: "xpath=/html[1]/body[1]/form[1]/button[1]", description: "Login button", method: "click", arguments: [] };
    let onLogin = false;
    const session = new FakeSession({
      observe: (instruction) => (instruction.startsWith("Find the link or button that leads to") ? [loginLink] : onLogin ? [loginButton] : []),
      actOn: (el) => {
        if (el.selector === loginLink.selector) onLogin = true;
        return {};
      },
    });
    const { recorder } = fakeRecorder({ describe: (selector) => ({ role: selector === loginLink.selector ? "link" : "button", name: "Login", text: "Login" }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Submit the login form"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as { selector: string }).selector)).toEqual([loginLink.selector, loginButton.selector]);
  });

  it("a way there the step names in quotes (\"Click the 'New User' button\") does the step", async () => {
    const { ctx } = fakeCtx();
    const newUser = { selector: "xpath=/html[1]/body[1]/form[1]/button[2]", description: "New User button", method: "click", arguments: [] };
    const session = new FakeSession({ observe: (instruction) => (instruction.startsWith("Find the link or button that leads to") ? [newUser] : []) });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "button", name: "New User", text: "New User" }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Open the registration form with 'New User'"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.calls.filter((c) => c.op === "actOn")).toHaveLength(1);
  });

  it("a lookup that loses the page for a moment is tried once more, not taken for \"nothing here\" (KI-051)", async () => {
    // demoqa /login (run_0muy3l414c634bc3a426e3f4c): the username lookup failed with a lost CDP session; the recovery
    // then opened the registration form and typed the login there.
    const { ctx } = fakeCtx({ testData: { username: "qa.user" } });
    const field = { selector: "xpath=/html[1]/body[1]/form[1]/input[1]", description: "UserName", method: "fill", arguments: [] };
    let lost = true;
    const session = new FakeSession({
      observe: (instruction) => {
        if (instruction.startsWith("Find the link or button")) throw new Error("no recovery expected");
        if (lost) {
          lost = false;
          throw new ExplorerTransientError("Stagehand observe failed: -32001 Session with given id not found.");
        }
        return [field];
      },
    });
    const { recorder, fills } = fakeRecorder({ describe: () => ({ role: "textbox", name: "UserName", text: null }) });
    const plan = planOf(step("navigate", "Open"), step("fill", "Fill the username field", { inputRef: { source: "testData", key: "username" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "SUCCESS", false],
      [3, "fill", "PS-2", "SUCCESS", true],
    ]);
    expect(outcome.steps[1]!.error).toContain("Session with given id not found");
    expect(fills.map((f) => f.selector)).toEqual([field.selector]);
  });

  it("a fill with no field on the page asks once for the way to its form, opens it and fills there (KI-001)", async () => {
    // The plan types the email on the start page; the login form is behind the "Log in" link.
    const { ctx } = fakeCtx({ testData: { email: "qa@demo.test" } });
    const login = { selector: "xpath=/html[1]/body[1]/header[1]/a[2]", description: "Log in link", method: "click", arguments: [] };
    const email = { selector: "xpath=/html[1]/body[1]/form[1]/input[1]", description: "Email", method: "fill", arguments: [] };
    let opened = false;
    const session = new FakeSession({
      observe: (instruction) => (instruction.startsWith("Find the link or button that opens") ? [login] : opened ? [email] : []),
      actOn: () => {
        opened = true;
        return {};
      },
    });
    const roles: Record<string, string> = { [login.selector]: "link", [email.selector]: "textbox" };
    const { recorder, fills } = fakeRecorder({ describe: (selector) => ({ role: roles[selector] ?? "button", name: null, text: null }) });
    const plan = planOf(step("navigate", "Open"), step("fill", "Type the email into the login email field", { inputRef: { source: "testData", key: "email" } }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "SUCCESS", false],
      [3, "act", "PS-2", "SUCCESS", true],
      [4, "observe", "PS-2", "SUCCESS", false],
      [5, "fill", "PS-2", "SUCCESS", true],
    ]);
    expect(outcome.steps[2]!.instruction).toBe("Find the link or button that opens the page or form with the field for: Type the email into the login email field");
    expect(fills).toEqual([{ selector: email.selector, value: "qa@demo.test" }]);

    // Nothing that opens it either: the attempt fails with one extra lookup, no click.
    const { ctx: ctx2 } = fakeCtx({ testData: { email: "qa@demo.test" } });
    const nothing = new FakeSession({ observe: () => [] });
    const failed = await runExploration(ctx2, { plan, requirement: requirementWith([]), session: nothing, budget: ctx2.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(nothing.ops().filter((o) => o === "actOn")).toEqual([]);
    expect(failed.steps.filter((s) => s.kind === "observe").map((s) => s.outcome)).toEqual(["FAILED", "FAILED", "FAILED", "FAILED"]);
  });

  describe("a field lookup that misses on a half-filled form (KI-101)", () => {
    // demowebshop /register (run_0mxk8wtkd968e2aedc805087a): with the name, email and password typed, the lookup for
    // Confirm password found nothing although the field was there. The recovery clicked the header's Register link,
    // which reloaded /register and emptied the form; Register was then clicked on an empty form.
    const firstName = { selector: "xpath=/html[1]/body[1]/form[1]/input[1]", description: "First name", method: "fill", arguments: [] };
    const confirm = { selector: "xpath=/html[1]/body[1]/form[1]/input[5]", description: "Confirm password", method: "fill", arguments: [] };
    const headerLink = { selector: "xpath=/html[1]/body[1]/header[1]/a[1]", description: "Register link", method: "click", arguments: [] };
    const plan = () => planOf(
      step("navigate", "Open"),
      step("fill", "Type a first name into the 'First name' field", { inputRef: { source: "testData", key: "firstName" } }),
      step("fill", "Type the same password into the 'Confirm password' field", { inputRef: { source: "testData", key: "password" } }),
    );
    const testData = { firstName: "Ana", password: "Pw-123456" };
    const textbox = () => ({ role: "textbox", name: null, text: null });

    it("is tried once more on the page before any recovery", async () => {
      const { ctx } = fakeCtx({ testData });
      let missed = false;
      const session = new FakeSession({
        observe: (instruction) => {
          if (instruction.startsWith("Find the link or button")) throw new Error("no recovery expected");
          if (instruction.includes("First name")) return [firstName];
          if (!missed) {
            missed = true;
            return [];
          }
          return [confirm];
        },
      });
      const { recorder, fills } = fakeRecorder({ describe: textbox });
      const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
      expect(outcome.stopReason).toBe("COMPLETED");
      expect(summary(outcome.steps)).toEqual([
        [0, "navigate", "PS-1", "SUCCESS", true],
        [1, "observe", "PS-2", "SUCCESS", false],
        [2, "fill", "PS-2", "SUCCESS", true],
        [3, "observe", "PS-3", "FAILED", false],
        [4, "observe", "PS-3", "SUCCESS", false],
        [5, "fill", "PS-3", "SUCCESS", true],
      ]);
      expect(fills.map((f) => f.selector)).toEqual([firstName.selector, confirm.selector]);
    });

    it("never follows a way there that links to the page already open; a link elsewhere is still followed", async () => {
      const run = async (destination: string) => {
        const { ctx } = fakeCtx({ testData });
        const session = new FakeSession({
          observe: (instruction) => (instruction.startsWith("Find the link or button") ? [headerLink] : instruction.includes("First name") ? [firstName] : []),
        });
        const { recorder, fills } = fakeRecorder({ describe: (selector) => (selector === headerLink.selector ? { role: "link", name: "Register", text: "Register" } : textbox()) });
        recorder.linkDestination = async () => destination;
        await runExploration(ctx, { plan: plan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
        return { session, fills };
      };
      // The start page, with only a fragment added: following it would reload the form.
      const same = await run("https://shop.test/products/1#top");
      expect(same.session.calls.filter((c) => c.op === "actOn")).toEqual([]);
      expect(same.fills.map((f) => f.selector)).toEqual([firstName.selector]);
      const elsewhere = await run("https://shop.test/register");
      expect(elsewhere.session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as { selector: string }).selector)).toContain(headerLink.selector);
    });

    it("types again what a way there emptied on the same page, but not after it opened another page", async () => {
      const run = async (navigates: boolean) => {
        const { ctx } = fakeCtx({ testData });
        let opened = false;
        const button = { ...headerLink, description: "Register button" };
        const session: FakeSession = new FakeSession({
          observe: (instruction) =>
            instruction.startsWith("Find the link or button") ? [button] : instruction.includes("First name") ? [firstName] : opened ? [confirm] : [],
          actOn: () => {
            opened = true;
            values.clear(); // the form re-renders empty
            if (navigates) session.url = "https://shop.test/login";
            return {};
          },
        });
        const values = new Map<string, string>();
        const { recorder, fills } = fakeRecorder({ describe: (selector) => (selector === button.selector ? { role: "button", name: "Register", text: "Register" } : textbox()) });
        recorder.fill = async (_page, selector, value) => {
          fills.push({ selector, value });
          values.set(selector, value);
        };
        recorder.value = async (_page, selector) => values.get(selector) ?? "";
        recorder.linkDestination = async () => null;
        const outcome = await runExploration(ctx, { plan: plan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
        return { outcome, fills };
      };
      const same = await run(false);
      expect(same.outcome.stopReason).toBe("COMPLETED");
      expect(same.fills).toEqual([
        { selector: firstName.selector, value: "Ana" },
        { selector: firstName.selector, value: "Ana" },
        { selector: confirm.selector, value: "Pw-123456" },
      ]);
      expect(same.outcome.steps.filter((s) => s.kind === "fill").map((s) => [s.plannedStepId, s.instruction])).toEqual([
        ["PS-2", "Type a first name into the 'First name' field"],
        ["PS-2", "Fill again, the page cleared it: Type a first name into the 'First name' field"],
        ["PS-3", "Type the same password into the 'Confirm password' field"],
      ]);
      const elsewhere = await run(true);
      expect(elsewhere.fills.map((f) => f.selector)).toEqual([firstName.selector, confirm.selector]);
    });
  });

  it("a secret fill the model finds no field for uses the page's only visible password field (KI-001)", async () => {
    // Flash answered "no element" for "Type the user's password into the password field" on a login page.
    const plan = planOf(step("navigate", "Open"), step("fill", "Type the password into the password field", { inputRef: { source: "secret", key: "password" } }));
    const noModelAnswer = () => new FakeSession({ observe: () => [] });

    const { ctx } = fakeCtx({ secrets: { password: SECRET } });
    const { recorder, fills } = fakeRecorder({ describe: () => ({ role: "textbox", name: "Password", text: null }) });
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session: noModelAnswer(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "SUCCESS", false],
      [3, "fill", "PS-2", "SUCCESS", true],
    ]);
    expect(outcome.steps[2]).toMatchObject({ instruction: expect.stringContaining("the page's only password field"), llm: null });
    expect(fills).toEqual([{ selector: 'input[type="password"] >> visible=true', value: SECRET }]);

    // Not exactly one password field, or a value that is not a secret: no fallback, the fill fails as before.
    const { ctx: two } = fakeCtx({ secrets: { password: SECRET } });
    const several = fakeRecorder({ unique: (selector) => !selector.includes("password") });
    const none = await runExploration(two, { plan, requirement: requirementWith([]), session: noModelAnswer(), budget: two.budgetSignal(1) }, { store: memoryStore().store, recorder: several.recorder });
    expect(several.fills).toEqual([]);
    expect(none.steps.filter((s) => s.kind === "fill")).toEqual([]);

    const { ctx: data } = fakeCtx({ testData: { email: "qa@demo.test" } });
    const typed = fakeRecorder();
    const emailPlan = planOf(step("navigate", "Open"), step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } }));
    await runExploration(data, { plan: emailPlan, requirement: requirementWith([]), session: noModelAnswer(), budget: data.budgetSignal(1) }, { store: memoryStore().store, recorder: typed.recorder });
    expect(typed.fills).toEqual([]);
  });

  it("a click located on an element that cannot be clicked (a status badge) asks once more for the link or button (KI-001)", async () => {
    // "Open the cart page from the cart indicator link": the explorer returned the "Cart (1)" badge, a status element.
    const { ctx } = fakeCtx();
    const badge = { selector: "xpath=/html[1]/body[1]/header[1]/span[2]", description: "Cart (1)", method: "click", arguments: [] };
    const link = { selector: "xpath=/html[1]/body[1]/header[1]/nav[1]/a[2]", description: "Cart", method: "click", arguments: [] };
    const session = new FakeSession({ observe: (instruction) => (instruction.startsWith("Find the link or button to click") ? [link] : [badge]) });
    const roles: Record<string, string> = { [badge.selector]: "status", [link.selector]: "link" };
    const { recorder } = fakeRecorder({ describe: (selector) => ({ role: roles[selector] ?? null, name: null, text: null }) });
    const plan = planOf(step("navigate", "Open"), step("click", "Open the cart page from the cart indicator link"));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as { selector: string }).selector)).toEqual([link.selector]);
    expect(session.calls.filter((c) => c.op === "observe").map((c) => (c.arg as string).split(":")[0])).toEqual([
      "Open the cart page from the cart indicator link",
      "Find the link or button to click, not text, a heading or a status",
    ]);
  });

  it("text found twice for a click: the one control next to it is clicked and recorded (KI-096: an accordion's plus icon)", async () => {
    // "Expand the 'Wheels / Tyres / Brakes' section": observe finds only the header's paragraph; the control is an
    // unnamed <i tabindex="0"> beside it, outside the accessibility tree.
    const { ctx } = fakeCtx();
    const text = { selector: "xpath=/html[1]/body[1]/div[1]/p[1]/p[1]", description: "Wheels / Tyres / Brakes", method: "click", arguments: [] };
    const icon = "xpath=/html[1]/body[1]/div[1]/i[1]";
    const session = new FakeSession({ observe: () => [text] });
    const { recorder } = fakeRecorder({ describe: (selector) => ({ role: selector === text.selector ? "paragraph" : null, name: null, text: null }) });
    recorder.nearbyControl = async (_page, selector) => (selector === text.selector ? icon : null);
    const plan = planOf(step("navigate", "Open"), step("click", "Expand the Modification section 'Wheels / Tyres / Brakes'"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.calls.filter((c) => c.op === "actOn").map((c) => (c.arg as { selector: string }).selector)).toEqual([icon]);
    expect(outcome.steps.find((s) => s.kind === "act")!.element).toEqual({ candidates: [{ strategy: "xpath", selector: icon }], chosenIndex: 0, framePath: [] });
  });

  it("text found twice and no single control next to it: the step fails as before (KI-001, KI-096)", async () => {
    const { ctx } = fakeCtx();
    const text = { selector: "xpath=/html[1]/body[1]/p[1]", description: "Total", method: "click", arguments: [] };
    const session = new FakeSession({ observe: () => [text] });
    const { recorder } = fakeRecorder({ describe: () => ({ role: "paragraph", name: null, text: null }) });
    recorder.nearbyControl = async () => null;
    const plan = planOf(step("navigate", "Open"), step("click", "Click the total"));
    await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(session.calls.filter((c) => c.op === "actOn")).toEqual([]);
  });

  it("a fact whose located element has nothing to read is looked for once more as the element that shows it itself (KI-001)", async () => {
    // "Number shown in the cart badge/link": the explorer returned the Cart link, whose text has no number.
    const { ctx } = fakeCtx();
    const link = { selector: "xpath=/html[1]/body[1]/header[1]/nav[1]/a[2]", description: "Cart", method: null, arguments: [] };
    const badge = { selector: "xpath=/html[1]/body[1]/header[1]/span[2]", description: "Cart (0)", method: null, arguments: [] };
    const session = new FakeSession({
      extract: () => ({ cartCount: 0 }),
      observe: (instruction) => (instruction.startsWith("Find the element whose own text shows") ? [badge] : [link]),
    });
    const { recorder } = fakeRecorder({ readings: { [link.selector]: null, [badge.selector]: 0 } });
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read the badge", { checkpoint: "after_add" }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartFact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.facts.find((f) => f.key === "cartCount")).toMatchObject({ value: 0, provenance: "DOM_VERIFIED", read: { element: { candidates: [{ selector: badge.selector }] } } });
  });

  it("a value the model read as null where the located element shows one is read once more, alone (KI-001)", async () => {
    // Extract said "not shown" while the explorer located the product link; the page reads "iPhone 17 Pro" there.
    const { ctx } = fakeCtx();
    let extracts = 0;
    const session = new FakeSession({ extract: () => (++extracts === 1 ? { productName: null, cartCount: 1 } : { productName: "iPhone 17 Pro" }) });
    const { recorder } = fakeRecorder({ dom: { productName: "iPhone 17 Pro" } });
    const facts = [
      { key: "productName", checkpoint: "results", description: "Name of the selected product", valueType: "string" as const },
      { key: "cartCount", checkpoint: "results", description: "Cart badge count", valueType: "number" as const },
    ];
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read the results", { checkpoint: "results" }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith(facts), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    expect(outcome.facts.filter((f) => f.key !== "url").map((f) => [f.key, f.value, f.provenance])).toEqual([
      ["productName", "iPhone 17 Pro", "DOM_VERIFIED"],
      ["cartCount", 1, "DOM_VERIFIED"],
    ]);
    const asked = session.calls.filter((c) => c.op === "extract").map((c) => c.arg as string);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("- productName: Name of the selected product (string)");
    expect(asked[1]).not.toContain("cartCount");
  });

  it("the model read the page before it loaded (a cart drawer read as empty): read once more, alone, verified by the DOM (KI-071)", async () => {
    // FD-09: the extract said [] while the drawer's line item rendered; the DOM read "Fred - 3 Burner Gas Grill".
    const { ctx } = fakeCtx();
    let extracts = 0;
    const session = new FakeSession({ extract: () => (++extracts === 1 ? { cartItems: [] } : { cartItems: ["Fred - 3 Burner Gas Grill"] }) });
    const { recorder } = fakeRecorder({ dom: { cartItems: ["Fred - 3 Burner Gas Grill"] } });
    const cartItems = { key: "cartItems", checkpoint: "cart_page", description: "Product names in the basket", valueType: "string_list" as const };
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read the basket", { checkpoint: "cart_page" }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartItems]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    expect(outcome.facts.filter((f) => f.key !== "url").map((f) => [f.key, f.value, f.provenance])).toEqual([
      ["cartItems", ["Fred - 3 Burner Gas Grill"], "DOM_VERIFIED"],
    ]);
    expect(session.calls.filter((c) => c.op === "extract")).toHaveLength(2);
    // The network is let settle before the second read.
    expect(session.loadStates.some(([state]) => state === "networkidle")).toBe(true);
  });

  it("a model answer that differs again from the DOM stays MODEL_EXTRACTED; no read when the DOM shows nothing (KI-071)", async () => {
    const run = async (dom: unknown, answers: unknown[]) => {
      const { ctx } = fakeCtx();
      let n = 0;
      const session = new FakeSession({ extract: () => ({ totalProductCount: answers[Math.min(n++, answers.length - 1)] }) });
      const { recorder } = fakeRecorder({ dom: { totalProductCount: dom as never } });
      const fact = { key: "totalProductCount", checkpoint: "search_results", description: "Number of products listed", valueType: "number" as const };
      const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read", { checkpoint: "search_results" }));
      const outcome = await runExploration(ctx, { plan, requirement: requirementWith([fact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
      return { fact: outcome.facts.find((f) => f.key === "totalProductCount")!, extracts: session.calls.filter((c) => c.op === "extract").length };
    };
    const disagree = await run(12, [4, 4]);
    expect([disagree.fact.value, disagree.fact.provenance, disagree.extracts]).toEqual([4, "MODEL_EXTRACTED", 2]);
    const empty = await run("", [4]); // the located element shows no text
    expect([empty.fact.provenance, empty.extracts]).toEqual(["MODEL_EXTRACTED", 1]);
  });

  it("a count of listed items that no element shows as a number is verified by counting the list's items (KI-071)", async () => {
    const { ctx } = fakeCtx();
    const grid = { selector: "xpath=/html[1]/body[1]/main[1]/div[2]", description: "Product grid", method: null, arguments: [] };
    const session = new FakeSession({
      extract: () => ({ resultCount: 5 }),
      observe: (instruction) => (instruction.startsWith("Find the list or container whose items are counted") ? [grid] : []),
    });
    const { recorder, captures } = fakeRecorder({ readings: { [grid.selector]: 5 } });
    const fact = { key: "resultCount", checkpoint: "search_results", description: "Number of products listed in the search results", valueType: "number" as const };
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read", { checkpoint: "search_results" }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([fact]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });

    const f = outcome.facts.find((x) => x.key === "resultCount")!;
    expect([f.value, f.provenance, f.read?.mode]).toEqual([5, "DOM_VERIFIED", "count"]);
    expect(captures.at(-1)).toMatchObject({ mode: "count", element: { candidates: [{ selector: grid.selector }] } });
  });

  it("a list fact whose container is not found is looked for once more as the element that shows it (KI-001)", async () => {
    const { ctx } = fakeCtx();
    const list = { selector: "xpath=/html[1]/body[1]/main[1]/ul[1]", description: "Cart items list", method: null, arguments: [] };
    const session = new FakeSession({
      extract: () => ({ cartItems: ["iPhone 17 Pro"] }),
      observe: (instruction) => (instruction.startsWith("Find the element that shows: The products listed in the cart") ? [list] : []),
    });
    const { recorder, captures } = fakeRecorder();
    const cartItems = { key: "cartItems", checkpoint: "cart_page", description: "The products listed in the cart", valueType: "string_list" as const };
    const plan = planOf(step("navigate", "Open"), step("capture_checkpoint", "Read the cart", { checkpoint: "cart_page" }));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([cartItems]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder });
    const observes = outcome.steps.filter((s) => s.kind === "observe").map((s) => [s.instruction.split(":")[0], s.outcome]);
    expect(observes).toEqual([
      ["Find the list or container whose items are", "FAILED"],
      ["Find the element that shows", "SUCCESS"],
    ]);
    expect(captures[0]).toMatchObject({ key: "cartItems", element: { candidates: [{ selector: list.selector }] }, mode: "text_list" });
  });

  it("a wait_for whose element never appears is recorded as failed and exploration goes on (KI-001)", async () => {
    // e.g. "Wait for the cart page to load": no element to find, but the page is there. The checkpoint's facts
    // decide the criteria; a step that needed the missing element fails on its own.
    const { ctx } = fakeCtx();
    const button = [{ selector: "xpath=/html[1]/body[1]/button[1]", description: "Add to cart", method: "click", arguments: [] }];
    const session = new FakeSession({ observe: (instruction) => (instruction.startsWith("Wait") ? [] : button) });
    const plan = planOf(step("navigate", "Open"), step("wait_for", "Wait for the product page to load"), step("click", "Click Add to cart"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, pollIntervalMs: 1 });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "FAILED", false],
      [2, "observe", "PS-2", "FAILED", false],
      [3, "observe", "PS-2", "FAILED", false],
      [4, "observe", "PS-3", "SUCCESS", false],
      [5, "act", "PS-3", "SUCCESS", true],
    ]);
  });
});

describe("exploration cache (V1.1 F8)", () => {
  function memoryCache(seed: Record<string, CachedElement> = {}, opts: { fail?: boolean } = {}) {
    const entries = new Map(Object.entries(seed));
    const touched: string[] = [];
    const puts: { key: string; where: CacheWhere; entry: CachedElement }[] = [];
    const cache: ObserveCache = {
      async get(key) {
        if (opts.fail) throw new Error("db down");
        return entries.get(key) ?? null;
      },
      async put(key, where, entry) {
        if (opts.fail) throw new Error("db down");
        puts.push({ key, where, entry });
        entries.set(key, entry);
      },
      async touch(key) {
        touched.push(key);
      },
    };
    return { cache, entries, touched, puts };
  }
  /** Never picks a hit for a recheck (the default rate is 10 %). */
  const NO_RECHECK = () => 1;
  const clickPlan = () => planOf(step("navigate", "Open the target URL"), step("click", "Click Add to cart"));
  const keyFor = (instruction: string) => observeCacheKey(TARGET, instruction)!.key;
  const cached = (selector: string): CachedElement => ({
    selector,
    description: "Add to cart button",
    method: "click",
    element: { candidates: [{ strategy: "xpath", selector }], chosenIndex: 0, framePath: [] },
  });

  it("keys on origin + path + the redacted instruction, never the query or fragment", () => {
    const a = observeCacheKey("https://shop.test/products/1?session=abc#x", "Click Add to cart")!;
    const b = observeCacheKey("https://shop.test/products/1", "Click Add to cart")!;
    expect(a.key).toBe(b.key);
    expect(a.where).toEqual({ origin: "https://shop.test", path: "/products/1" });
    expect(observeCacheKey("https://shop.test/products/2", "Click Add to cart")!.key).not.toBe(b.key);
    expect(observeCacheKey("about:blank", "x")).toBeNull();
  });

  it("a miss observes, and the lookup is written only after the planned step succeeded", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const mem = memoryCache();
    await runExploration(ctx, { plan: clickPlan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: mem.cache, random: NO_RECHECK });
    expect(session.ops().filter((o) => o === "observe")).toHaveLength(1);
    expect(mem.puts).toEqual([{ key: keyFor("Click Add to cart"), where: { origin: "https://shop.test", path: "/products/1" }, entry: { ...cached("xpath=/html[1]/body[1]/el[1]"), description: "an element" } }]);
  });

  it("a wait_for caches the element it found, and nothing when none appeared", async () => {
    const waitPlan = planOf(step("navigate", "Open the target URL"), step("wait_for", "Wait for the Added to cart message"));
    const { ctx } = fakeCtx();
    const mem = memoryCache();
    await runExploration(ctx, { plan: waitPlan, requirement: requirementWith([]), session: new FakeSession(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: mem.cache, random: NO_RECHECK, pollIntervalMs: 1 });
    expect(mem.puts.map((p) => p.key)).toEqual([keyFor("Wait for the Added to cart message")]);

    const none = memoryCache();
    await runExploration(ctx, { plan: waitPlan, requirement: requirementWith([]), session: new FakeSession({ observe: () => [] }), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: none.cache, random: NO_RECHECK, pollIntervalMs: 1 });
    expect(none.puts).toEqual([]);
  });

  it("a hit replaces the observe: no model call, recorded with cacheHit, and counted", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const mem = memoryCache({ [keyFor("Click Add to cart")]: cached("xpath=/html[1]/body[1]/button[3]") });
    const outcome = await runExploration(ctx, { plan: clickPlan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: mem.cache, random: NO_RECHECK });
    expect(session.ops()).not.toContain("observe");
    expect(session.calls.find((c) => c.op === "actOn")!.arg).toMatchObject({ selector: "xpath=/html[1]/body[1]/button[3]", method: "click", arguments: [] });
    expect(outcome.steps.find((s) => s.kind === "observe")).toMatchObject({ outcome: "SUCCESS", llm: { inputTokens: 0, outputTokens: 0, cacheHit: true } });
    expect(mem.touched).toEqual([keyFor("Click Add to cart")]);
    expect(mem.puts).toEqual([]);
  });

  it("a stale entry (another element's locator now) is a miss", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const stale = { ...cached("xpath=/html[1]/body[1]/button[3]"), element: { candidates: [{ strategy: "testId" as const, value: "old-button" }], chosenIndex: 0, framePath: [] } };
    const mem = memoryCache({ [keyFor("Click Add to cart")]: stale });
    await runExploration(ctx, { plan: clickPlan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: mem.cache, random: NO_RECHECK });
    expect(session.ops().filter((o) => o === "observe")).toHaveLength(1);
    expect(mem.puts.map((p) => p.entry.selector)).toEqual(["xpath=/html[1]/body[1]/el[1]"]);
  });

  it("never caches a failed or blocked step, and the policy still checks a cached element", async () => {
    const { ctx } = fakeCtx();
    const failing = new FakeSession({ actOn: () => ({ success: false, message: "detached" }) });
    const mem = memoryCache();
    await runExploration(ctx, { plan: clickPlan(), requirement: requirementWith([]), session: failing, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: mem.cache, random: NO_RECHECK });
    expect(mem.puts).toEqual([]);

    const { ctx: ctx2 } = fakeCtx();
    const destructive = memoryCache({ [keyFor("Click Add to cart")]: cached("xpath=/html[1]/body[1]/button[9]") });
    const session = new FakeSession();
    const outcome = await runExploration(
      ctx2,
      { plan: clickPlan(), requirement: requirementWith([]), session, budget: ctx2.budgetSignal(1) },
      { store: memoryStore().store, recorder: fakeRecorder({ describe: () => ({ role: "button", name: "Delete account", text: "Delete account" }) }).recorder, cache: destructive.cache, random: NO_RECHECK },
    );
    expect(outcome.stopReason).toBe("BLOCKED_BY_POLICY");
    expect(session.ops()).not.toContain("actOn");
  });

  it("a failing cache is only a miss", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const outcome = await runExploration(ctx, { plan: clickPlan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: memoryCache({}, { fail: true }).cache, random: NO_RECHECK });
    expect(outcome.stopReason).toBe("COMPLETED");
    expect(session.ops()).toContain("actOn");
  });

  it("a hit whose element now does something else is a miss (KI-032)", async () => {
    const actions: Record<string, string> = { "xpath=/html[1]/body[1]/button[3]": "a||https://shop.test/account/delete||" };
    const recorder = { ...fakeRecorder().recorder, action: async (_page: unknown, selector: string) => actions[selector] ?? "button|submit|||" };
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const moved = { ...cached("xpath=/html[1]/body[1]/button[3]"), action: "a||https://shop.test/cart/add||" };
    const mem = memoryCache({ [keyFor("Click Add to cart")]: moved });
    await runExploration(ctx, { plan: clickPlan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder, cache: mem.cache, random: NO_RECHECK });
    expect(session.ops().filter((o) => o === "observe")).toHaveLength(1);
    // The fresh lookup replaces the entry, with its own action.
    expect(mem.puts.map((p) => [p.entry.selector, p.entry.action])).toEqual([["xpath=/html[1]/body[1]/el[1]", "button|submit|||"]]);

    // Unchanged, the same entry is a hit; an entry written before KI-032 (no action) is a miss.
    const { ctx: ctx2 } = fakeCtx();
    const same = new FakeSession();
    const hit = memoryCache({ [keyFor("Click Add to cart")]: { ...moved, action: "a||https://shop.test/account/delete||" } });
    await runExploration(ctx2, { plan: clickPlan(), requirement: requirementWith([]), session: same, budget: ctx2.budgetSignal(1) }, { store: memoryStore().store, recorder, cache: hit.cache, random: NO_RECHECK });
    expect(same.ops()).not.toContain("observe");
    const { ctx: ctx3 } = fakeCtx();
    const legacy = new FakeSession();
    const old = memoryCache({ [keyFor("Click Add to cart")]: cached("xpath=/html[1]/body[1]/button[3]") });
    await runExploration(ctx3, { plan: clickPlan(), requirement: requirementWith([]), session: legacy, budget: ctx3.budgetSignal(1) }, { store: memoryStore().store, recorder, cache: old.cache, random: NO_RECHECK });
    expect(legacy.ops().filter((o) => o === "observe")).toHaveLength(1);
  });

  it("a sampled hit is looked up again and the fresh lookup replaces it (KI-032)", async () => {
    const { ctx } = fakeCtx();
    const session = new FakeSession();
    const mem = memoryCache({ [keyFor("Click Add to cart")]: cached("xpath=/html[1]/body[1]/button[3]") });
    const outcome = await runExploration(
      ctx,
      { plan: clickPlan(), requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) },
      { store: memoryStore().store, recorder: fakeRecorder().recorder, cache: mem.cache, cacheRecheckRate: 0.1, random: () => 0.05 },
    );
    expect(session.ops().filter((o) => o === "observe")).toHaveLength(1);
    expect(outcome.steps.find((s) => s.kind === "observe")!.llm).toEqual(USAGE);
    expect(mem.touched).toEqual([]);
    expect(mem.puts.map((p) => p.entry.selector)).toEqual(["xpath=/html[1]/body[1]/el[1]"]);
  });
});

describe("several scenarios (V1.1 F9)", () => {
  function twoScenarioPlan(first: PlannedStep[], second: PlannedStep[]): TestPlan {
    let n = 0;
    const ids = (steps: PlannedStep[]) => steps.map((s) => ({ ...s, id: `PS-${++n}` }));
    return {
      runId: "run_exec",
      requirementRevision: 1,
      scenarios: [
        { id: "SC-1", title: "signed out", criterionIds: ["AC-1"], steps: ids(first) },
        { id: "SC-2", title: "signed in", criterionIds: ["AC-2"], steps: ids(second) },
      ],
      blockedCriteria: [],
      stopConditions: [],
    };
  }
  const run = (plan: TestPlan, session: FakeSession, extra: { resetSession?: (page: unknown, url: string) => Promise<void>; max?: number } = {}) => {
    const { ctx } = fakeCtx(extra.max ? { options: { maxExplorationSteps: extra.max } } : {});
    const resets: string[] = [];
    const resetSession = extra.resetSession ?? (async (_page: unknown, url: string) => void resets.push(url));
    const outcome = runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, resetSession });
    return { outcome, resets };
  };

  it("runs the scenarios in order, each from a cleared session at the target, and tags each step with its scenario", async () => {
    const session = new FakeSession();
    const { outcome, resets } = run(twoScenarioPlan([step("navigate", "Open the target URL"), step("click", "Open the banner")], [step("navigate", "Open the target URL"), step("click", "Open My orders")]), session);
    const result = await outcome;
    expect(resets).toEqual([TARGET]);
    expect(session.calls.filter((c) => c.op === "navigate").map((c) => c.arg)).toEqual([TARGET, TARGET]);
    expect(result.steps.map((s) => [s.scenarioId, s.kind, s.plannedStepId])).toEqual([
      ["SC-1", "navigate", "PS-1"],
      ["SC-1", "observe", "PS-2"],
      ["SC-1", "act", "PS-2"],
      ["SC-2", "navigate", "PS-3"],
      ["SC-2", "observe", "PS-4"],
      ["SC-2", "act", "PS-4"],
    ]);
    expect(result).toMatchObject({ stopReason: "COMPLETED", scenarioStops: { "SC-1": "COMPLETED", "SC-2": "COMPLETED" } });
  });

  it("a step that fails or is blocked ends only its own scenario", async () => {
    const session = new FakeSession();
    const blocked = step("click", "Click Delete account", { destructive: true });
    const { outcome } = run(twoScenarioPlan([step("navigate", "Open the target URL"), blocked], [step("navigate", "Open the target URL"), step("click", "Open My orders")]), session);
    const result = await outcome;
    expect(result).toMatchObject({ stopReason: "BLOCKED_BY_POLICY", scenarioStops: { "SC-1": "BLOCKED_BY_POLICY", "SC-2": "COMPLETED" } });
    expect(result.steps.filter((s) => s.scenarioId === "SC-2").map((s) => s.outcome)).toEqual(["SUCCESS", "SUCCESS", "SUCCESS"]);
  });

  it("the step limit ends exploration: later scenarios are not explored", async () => {
    const session = new FakeSession();
    const { outcome, resets } = run(twoScenarioPlan([step("navigate", "Open the target URL"), step("click", "A"), step("click", "B")], [step("navigate", "Open the target URL")]), session, { max: 2 });
    const result = await outcome;
    expect(result).toMatchObject({ stopReason: "STEP_LIMIT_REACHED", scenarioStops: { "SC-1": "STEP_LIMIT_REACHED", "SC-2": "STEP_LIMIT_REACHED" } });
    expect(resets).toEqual([]);
    expect(result.steps.every((s) => s.scenarioId === "SC-1")).toBe(true);
    expect(result.steps.some((s) => s.plannedStepId === "PS-3")).toBe(false);
  });

  it("the step limit counts the planned steps of every scenario together", async () => {
    const session = new FakeSession();
    const { outcome } = run(twoScenarioPlan([step("navigate", "Open the target URL"), step("click", "A")], [step("navigate", "Open the target URL"), step("click", "B")]), session, { max: 3 });
    const result = await outcome;
    expect(result).toMatchObject({ stopReason: "STEP_LIMIT_REACHED", scenarioStops: { "SC-1": "COMPLETED", "SC-2": "STEP_LIMIT_REACHED" } });
    expect(result.steps.some((s) => s.plannedStepId === "PS-4")).toBe(false);
  });

  it("a session that cannot be cleared is the browser's failure, never a guess", async () => {
    const session = new FakeSession();
    const { outcome } = run(twoScenarioPlan([step("navigate", "Open the target URL")], [step("navigate", "Open the target URL")]), session, {
      resetSession: async () => {
        throw new Error("CDP gone");
      },
    });
    await expect(outcome).rejects.toBeInstanceOf(BrowserProviderError);
  });

  it("a one-scenario plan records no scenario ids or scenario stops (unchanged)", async () => {
    const { ctx } = fakeCtx();
    const result = await runExploration(ctx, { plan: planOf(step("navigate", "Open")), requirement: requirementWith([]), session: new FakeSession(), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder });
    expect(result.steps[0]).not.toHaveProperty("scenarioId");
    expect(result).not.toHaveProperty("scenarioStops");
  });
});

// ---------------------------------------------------------------------------------------------
// Unclear (semantic) criteria judged from the page (2026-10-07)
// ---------------------------------------------------------------------------------------------

describe("judging unclear criteria from what the page shows", () => {
  const judged = (verdict: "HOLDS" | "DOES_NOT_HOLD" = "HOLDS") => {
    const requests: JudgeRequest[] = [];
    const judge: CriterionJudge = {
      async judge(req) {
        requests.push(req);
        return { judgment: { relevant: true, verdict, observed: "The cart shows 1 item", reasoning: "Read as: the count went up" }, llm: USAGE };
      },
    };
    return { judge, requests };
  };
  /** A page with a body to read: the judge's page scan. */
  const withPage = (session: FakeSession, text = "Cart (1)\nCheckout") => {
    Object.assign(session.page, {
      evaluate: async (script: string) => (script.includes("innerText") && !script.includes("headings") ? text : { title: "Cart", headings: [{ level: 1, text: "Your cart" }] }),
    });
    return session;
  };

  it("after the last step that names it: page scan + viewport screenshot, one judge step with the judgment (off the golden path)", async () => {
    const { ctx } = fakeCtx();
    const session = withPage(new FakeSession());
    const mem = memoryStore();
    const { judge, requests } = judged();
    const plan = planOf(
      step("navigate", "Open the target URL"),
      step("click", "Click Add to cart", { criterionIds: ["AC-1"] }),
      step("click", "Open the cart", { criterionIds: ["AC-1"] }),
      step("click", "Go back"),
    );

    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: mem.store, recorder: fakeRecorder().recorder, judge });

    expect(summary(outcome.steps)).toEqual([
      [0, "navigate", "PS-1", "SUCCESS", true],
      [1, "observe", "PS-2", "SUCCESS", false],
      [2, "act", "PS-2", "SUCCESS", true],
      [3, "observe", "PS-3", "SUCCESS", false],
      [4, "act", "PS-3", "SUCCESS", true],
      [5, "judge", "PS-3", "SUCCESS", false], // after "Open the cart", the last step naming AC-1
      [6, "observe", "PS-4", "SUCCESS", false],
      [7, "act", "PS-4", "SUCCESS", true],
    ]);
    const judgeStep = outcome.steps[5]!;
    expect(judgeStep).toMatchObject({
      judgment: { criterionId: "AC-1", relevant: true, verdict: "HOLDS", observed: "The cart shows 1 item" },
      llm: USAGE,
      artifactIds: ["art_6"],
    });
    expect(mem.screenshots[5]).toMatchObject({ fileName: "judge-AC-1.png" });
    expect(session.calls.filter((c) => c.op === "screenshot").map((c) => c.arg)).toEqual(Array.from({ length: outcome.steps.length }, () => ({ fullPage: false }))); // what is on screen
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      requirement: "Add iPhone 17 Pro to the cart; the cart count increases.",
      criterion: { id: "AC-1" },
      stepDescription: "Open the cart",
      text: "Cart (1)\nCheckout",
      inventory: { title: "Cart", headings: [{ level: 1, text: "Your cart" }] },
    });
    expect(requests[0]!.screenshot).toBeInstanceOf(Buffer);
  });

  it("a criterion no step names is judged once the scenario's last step is done", async () => {
    const { ctx } = fakeCtx();
    const session = withPage(new FakeSession());
    const { judge, requests } = judged("DOES_NOT_HOLD");
    const plan = planOf(step("navigate", "Open the target URL"), step("click", "Click Add to cart"));
    const outcome = await runExploration(ctx, { plan, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, judge });
    expect(outcome.steps.at(-1)).toMatchObject({ kind: "judge", plannedStepId: null, judgment: { verdict: "DOES_NOT_HOLD" } });
    expect(requests[0]!.stepDescription).toBeNull();
  });

  it("a model failure records a FAILED judge step and exploration goes on; no judge, no judge step; criteria with rules are never judged", async () => {
    const failing: CriterionJudge = {
      judge: async () => {
        throw new Error("model said nonsense");
      },
    };
    const plan = () => planOf(step("navigate", "Open the target URL"), step("click", "Click Add to cart", { criterionIds: ["AC-1"] }));
    const a = fakeCtx();
    const failed = await runExploration(a.ctx, { plan: plan(), requirement: requirementWith([]), session: withPage(new FakeSession()), budget: a.ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, judge: failing });
    expect(failed.stopReason).toBe("COMPLETED");
    expect(failed.steps.at(-1)).toMatchObject({ kind: "judge", outcome: "FAILED", error: "model said nonsense" });
    expect(failed.steps.at(-1)!.judgment).toBeUndefined();

    const b = fakeCtx();
    const none = await runExploration(b.ctx, { plan: plan(), requirement: requirementWith([]), session: withPage(new FakeSession()), budget: b.ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, judge: null });
    expect(none.steps.map((s) => s.kind)).not.toContain("judge");

    const c = fakeCtx();
    const { judge, requests } = judged();
    const visible = { kind: "visible", fact: { key: "cartCount", checkpoint: "after_add" }, expected: true } as const;
    await runExploration(c.ctx, { plan: plan(), requirement: requirementWith([], visible), session: withPage(new FakeSession()), budget: c.ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, judge });
    expect(requests).toEqual([]);
  });

  it("a criterion the plan blocked is not judged", async () => {
    const { ctx } = fakeCtx();
    const { judge, requests } = judged();
    const plan = { ...planOf(step("navigate", "Open the target URL")), blockedCriteria: [{ criterionId: "AC-1", reason: "DESTRUCTIVE_ACTION_NOT_AUTHORIZED" as const, detail: "x" }] };
    await runExploration(ctx, { plan, requirement: requirementWith([]), session: withPage(new FakeSession()), budget: ctx.budgetSignal(1) }, { store: memoryStore().store, recorder: fakeRecorder().recorder, judge });
    expect(requests).toEqual([]);
  });
});


describe("arrival refinement (KI-089, 2026-11-22)", () => {
  it("uses path identity for queries, fragments, trailing slashes and SPA history routes", () => {
    expect(pagePath("https://shop.test/cart/?token=secret#billing")).toBe("/cart");
    expect(pagePath("https://shop.test/cart#shipping")).toBe("/cart");
    expect(pagePath("https://shop.test/checkout")).not.toBe(pagePath("https://shop.test/cart"));
    expect(pagePath("about:blank")).toBeNull();
  });

  const exercise = async (seenUrls: string[], usable = true, enabled = true, destructive = false, matching = false) => {
    const { ctx, events } = fakeCtx({ options: { allowDestructiveActions: true } });
    const session = new FakeSession();
    const asked: ReplanInput[] = [];
    const original = planOf(step("navigate", `Open ${TARGET}`), step("navigate", "Open https://shop.test/checkout"), step(destructive ? "click" : "navigate", destructive ? "Click the Confirm order button" : "Open https://shop.test/done", { destructive }));
    const r: Replanner = { async replan(input) {
      asked.push(input);
      return usable ? { steps: [{ id: `PS-${input.firstId}`, kind: "navigate", description: destructive ? (matching ? "Click the Confirm order button" : "Click delete my account") : "Open https://shop.test/refined", criterionIds: [], destructive }] } : { steps: null, reason: "model_failed" };
    } };
    const outcome = await runExploration(ctx, { plan: original, requirement: requirementWith([]), session, budget: ctx.budgetSignal(1), seenUrls }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: enabled ? r : null });
    return { outcome, events, asked, session };
  };

  it("refines the pending steps on arrival and executes and retains the revision", async () => {
    const { outcome, events, asked, session } = await exercise([TARGET]);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.arrived).toBe(true);
    expect(asked[0]!.url).toBe("https://shop.test/checkout");
    expect(asked[0]!.done).toHaveLength(2);
    expect(session.calls.some((c) => c.op === "navigate" && c.arg === "https://shop.test/refined")).toBe(true);
    expect(outcome.revisedPlan?.scenarios[0]!.steps.at(-1)?.description).toContain("/refined");
    expect(events.find((e) => e.type === "plan.revised")?.message).toContain("from the page as it is");
  });

  it("does not refine a seen page or without a replanner", async () => {
    expect((await exercise([TARGET, "https://shop.test/checkout/?x=1"])).asked).toHaveLength(0);
    expect((await exercise([TARGET], true, false)).events.some((e) => e.type.startsWith("plan."))).toBe(false);
  });

  it("keeps an unusable plan with an arrival diagnostic", async () => {
    const { outcome, events } = await exercise([TARGET], false);
    expect(outcome.revisedPlan).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ type: "plan.not_revised", payload: expect.objectContaining({ reason: "arrival_unusable", detail: expect.stringContaining("model_failed") }) }));
  });

  it("rejects an unrelated destructive action on arrival", async () => {
    const { outcome, events } = await exercise([TARGET], true, true, true);
    // Rewording an unrelated destructive action is rejected by the shared KI-084 guard.
    expect(outcome.revisedPlan).toBeUndefined();
    expect(events).toContainEqual(expect.objectContaining({ type: "plan.not_revised", payload: expect.objectContaining({ detail: expect.stringContaining("destructive_not_planned") }) }));
  });

  it("retains the pending authorized Confirm action", async () => {
    const { outcome, events } = await exercise([TARGET], true, true, true, true);
    expect(outcome.revisedPlan?.scenarios[0]!.steps.at(-1)?.description).toBe("Click the Confirm order button");
    expect(events.some((e) => e.type === "plan.revised")).toBe(true);
  });

  it("attempts once per path and at most three times per scenario", async () => {
    const { ctx } = fakeCtx();
    const asked: ReplanInput[] = [];
    const routes = [TARGET, "/a", "/b", "/a?again=1", "/c", "/d", "/done"];
    const original = planOf(...routes.map((route) => step("navigate", `Open ${route.startsWith("https:") ? route : `https://shop.test${route}`}`)));
    await runExploration(ctx, { plan: original, requirement: requirementWith([]), session: new FakeSession(), budget: ctx.budgetSignal(1), seenUrls: [TARGET] }, { store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: { async replan(input) { asked.push(input); return { steps: null, reason: "model_failed" }; } } });
    expect(asked.map((i) => pagePath(i.url))).toEqual(["/a", "/b", "/c"]);
  });
});

describe("recovery scout", () => {
  const grills = "Click the 'Grills' link";
  const found: RecoveryResult = {
    schemaVersion: "recovery.v1", runId: "run_exec", status: "COMPLETED",
    route: { outcome: "found", steps: [{ action: "click", control: "button 'Continue to payment'", path: "/checkout" }], reached: "Payment section", },
  };
  const lost = (url = TARGET, missing = "Grills") => {
    const session = new FakeSession({ observe: (instruction) => (instruction.includes(missing) ? [] : [{ selector: "xpath=/html[1]/body[1]/a[1]", description: "x", method: "click", arguments: [] }]), extract: () => ({ cartCount: 1 }) });
    Object.assign(session.page, {
      evaluate: async () => [],
      context: () => ({ storageState: async () => ({
        cookies: [
          { name: "sid", value: "mine", domain: "shop.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
          { name: "other", value: "theirs", domain: "ads.example", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" },
        ],
        origins: [],
      }) }),
    });
    session.url = url;
    return session;
  };
  const plan = () => planOf(step("navigate", "Open"), step("click", grills), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
  const after = (id: number): PlannedStep[] => [
    { id: `PS-${id}`, kind: "navigate", description: "Open https://shop.test/grills", criterionIds: [], destructive: false },
    { id: `PS-${id + 1}`, kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false },
  ];
  /** Null for every automatic call; a guided call gets steps. */
  const replanner = () => {
    const asked: ReplanInput[] = [];
    const r: Replanner = {
      async replan(input) {
        asked.push(input);
        return input.guidance ? { steps: after(input.firstId) } : { steps: null, reason: "model_failed" };
      },
    };
    return { r, asked };
  };
  const scoutDeps = (over: Partial<RecoveryScoutDeps> = {}, answer: (input: RecoveryScoutInput) => Promise<RecoveryResult> | RecoveryResult = () => found) => {
    const inputs: RecoveryScoutInput[] = [];
    const deps: RecoveryScoutDeps = {
      // Every test checks the input the executor built against the contract.
      port: { async scout(input) { inputs.push(RecoveryScoutInputSchema.parse(input)); return answer(input); } },
      allowanceSeconds: 180, live: true, reachable: true,
      enabled: async () => true, quotaOk: async () => true, model: async () => ({ provider: "anthropic", model: "claude-test", apiKey: "sk-test-12345678" }),
      ...over,
    };
    return { deps, inputs };
  };
  const run = async (opts: { deps?: RecoveryScoutDeps | null; plan?: TestPlan; session?: FakeSession; ctxOptions?: CtxOptions; replanner?: Replanner | null; assistance?: { ask: () => Promise<{ kind: "stop" }> }; deadline?: number; requirement?: NormalizedRequirement; recorder?: RecorderPort; inputs?: InputGenerator; onCtx?: (c: ReturnType<typeof fakeCtx>) => void } = {}) => {
    const c = fakeCtx(opts.ctxOptions);
    opts.onCtx?.(c);
    if (opts.deadline !== undefined) c.ctx.deadlineAt = new Date(c.ctx.now().getTime() + opts.deadline);
    const logged: object[] = [];
    const outcome = await runExploration(c.ctx, { plan: opts.plan ?? plan(), requirement: opts.requirement ?? requirementWith([cartFact]), session: opts.session ?? lost(), budget: ctx0(c), }, {
      resetSession: async () => {},
      store: memoryStore().store, recorder: opts.recorder ?? fakeRecorder().recorder, replanner: opts.replanner === undefined ? replanner().r : opts.replanner, judge: null, stepReviewer: null,
      ...(opts.inputs ? { inputs: opts.inputs } : {}),
      logger: { warn: (obj) => void logged.push(obj) },
      ...(opts.deps !== undefined ? { recoveryScout: opts.deps } : {}),
      ...(opts.assistance ? { assistance: opts.assistance as never } : {}),
    });
    return { ...c, outcome, logged };
  };
  const ctx0 = (c: { ctx: StageContext }) => c.ctx.budgetSignal(1);
  const types = (events: EventDraft[], prefix: string[]) => events.filter((e) => prefix.some((p) => e.type.startsWith(p))).map((e) => e.type);

  it.each(["selected", "ambiguous", "stale", "invalid", "destructive"])("handles %s snapshot advice without giving the scout a live session", async (mode) => {
    const label = mode === "destructive" ? "Place order" : "Next: choose delivery";
    const selector = "xpath=/html[1]/body[1]/button[1]";
    const session = lost(TARGET, "Continue to delivery");
    const storageState = vi.fn();
    let count = 1;
    Object.assign(session.page, {
      evaluate: async (script: unknown) => script === INVENTORY_SCRIPT ? { title: "Private page title", buttons: [label] } : [],
      context: () => ({ storageState }),
      getByRole: () => ({ count: async () => count, isVisible: async () => true, isEnabled: async () => true }),
    });
    const recorder = fakeRecorder({ describe: () => ({ role: "button", name: label, text: label }) }).recorder;
    recorder.exactControl = async (_page, name) => name === label ? selector : null;
    const input = planOf(step("navigate", "Open"), step("click", "Click the 'Continue to delivery' button"),
      step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
    const snapshotScout = vi.fn(async () => {
      if (mode === "ambiguous") count = 2;
      if (mode === "stale") session.url += "?changed=yes";
      return mode === "invalid" ? 99 : 0;
    });
    const { deps, inputs } = scoutDeps({ snapshotScout });
    const { events, outcome } = await run({ deps, session, recorder, plan: input });
    expect(snapshotScout).toHaveBeenCalledWith({ wanted: "Continue to delivery", buttons: [label] }, expect.any(AbortSignal));
    expect(storageState).not.toHaveBeenCalled();
    expect(inputs).toEqual([]);
    expect(session.actOnCount).toBe(mode === "selected" ? 1 : 0);
    expect(events.find((e) => e.type === "recovery.completed")?.payload).toMatchObject({
      outcome: mode === "selected" ? "found" : "not_found", siteWrites: 0,
    });
    if (mode === "selected") {
      expect(outcome.facts.find((f) => f.key === "cartCount")).toMatchObject({ value: 1 });
      expect(outcome.facts.find((f) => f.key === "cartCount")?.affectedByRecoveryScout).toBeUndefined();
    }
  });

  it("a failed step with no replan asks the scout before the user", async () => {
    const { r, asked } = replanner();
    const { deps } = scoutDeps();
    let asks = 0;
    const { events, outcome } = await run({ deps, replanner: r, assistance: { async ask() { asks++; return { kind: "stop" }; } } });
    expect(types(events, ["recovery.", "plan.revised"])).toEqual(["recovery.started", "recovery.completed", "plan.revised"]);
    expect(asks).toBe(0);
    expect(asked[1]!.guidance).toContain("Continue to payment");
    expect(outcome.facts.map((f) => f.key)).toContain("cartCount");
  });

  it.each([
    [1, true], [undefined, true], [0, undefined],
  ])("marks post-scout facts when the proxy write count is %s", async (siteWrites, affected) => {
    const { deps } = scoutDeps({}, () => ({ ...found, siteWrites }));
    const { outcome } = await run({ deps });
    expect(outcome.facts.find((f) => f.key === "cartCount")).toBeDefined();
    expect(outcome.facts.find((f) => f.key === "cartCount")?.affectedByRecoveryScout).toBe(affected);
  });

  it.each([
    ["not_found", 1, true], ["blocked", 1, true], ["lost_reply", undefined, true],
    ["busy", undefined, undefined], ["not_found", 0, undefined],
  ] as const)("preserves earlier facts and handles later scenarios after %s with count %s", async (kind, siteWrites, affected) => {
    const before = { ...cartFact, checkpoint: "before_add" };
    const first = planOf(step("navigate", "Open"), step("capture_checkpoint", "Capture before the scout", {
      checkpoint: before.checkpoint, criterionIds: ["AC-1"],
    }), step("click", grills));
    const later = {
      ...planOf(step("navigate", "Open"), step("capture_checkpoint", "Capture after the reset", {
        checkpoint: cartFact.checkpoint, criterionIds: ["AC-1"],
      })).scenarios[0]!,
      id: "SC-2",
    };
    later.steps = later.steps.map((s, index) => ({ ...s, id: `PS-${index + 4}` }));
    const { deps } = scoutDeps({}, () => {
      if (kind === "busy") throw new DiscoveryPortError("busy", "No slot");
      if (kind === "lost_reply") throw new DiscoveryPortError("invalid_result", "Lost reply");
      return { ...found, siteWrites, route: { outcome: kind, steps: [], reason: kind === "blocked" ? "sign_in" : "no_route" } };
    });
    const { outcome } = await run({
      deps, plan: { ...first, scenarios: [...first.scenarios, later] }, requirement: requirementWith([before, cartFact]),
    });
    const recorded = outcome.facts.filter((f) => f.key === "cartCount");
    expect(recorded.map((f) => [f.checkpoint, f.affectedByRecoveryScout])).toEqual([
      [before.checkpoint, undefined], [cartFact.checkpoint, affected],
    ]);
  });

  it("asks the user when the scout-guided replanner fails with a provider error", async () => {
    const { deps } = scoutDeps();
    const { events } = await run({
      deps,
      replanner: { async replan(input) {
        if (input.guidance) throw new ModelProviderError("Scout replan provider failed");
        return { steps: null, reason: "model_failed" };
      } },
      assistance: { async ask() { return { kind: "stop" }; } },
    });
    expect(types(events, ["recovery.", "assistance.requested"])).toEqual(["recovery.started", "recovery.completed", "assistance.requested"]);
  });

  it("drops session entries carrying known run credentials", async () => {
    const credential = "my-session-test-credential";
    const session = lost();
    Object.assign(session.page, { context: () => ({ storageState: async () => ({
      cookies: [],
      origins: [{ origin: "https://shop.test", localStorage: [
        { name: "profile", value: JSON.stringify({ password: credential }) }, { name: "cart", value: "[]" },
      ] }],
    }) }) });
    const { deps, inputs } = scoutDeps();
    const { events } = await run({ deps, session, ctxOptions: { secrets: { password: credential } } });
    expect(inputs[0]?.session.origins[0]?.localStorage).toEqual([{ name: "cart", value: "[]" }]);
    expect(events.find((e) => e.type === "recovery.completed")?.payload).toMatchObject({ sessionTruncated: true });
  });

  it("a scout-guided replan does not use up MAX_REPLANS", async () => {
    const { deps } = scoutDeps();
    // The guided plan fails again; with MAX_REPLANS unspent, the automatic replan still runs before the scout is out.
    const asked: ReplanInput[] = [];
    const r: Replanner = { async replan(input) { asked.push(input); return input.guidance || asked.length === 3 ? { steps: [{ id: `PS-${input.firstId}`, kind: "click", description: grills, criterionIds: [], destructive: false }, { id: `PS-${input.firstId + 1}`, kind: "capture_checkpoint", description: "Capture", checkpoint: "after_add", criterionIds: ["AC-1"], destructive: false }] } : { steps: null, reason: "model_failed" }; } };
    await run({ deps, replanner: r });
    // call 1 automatic (null), 2 guided (scout), 3 automatic after the guided plan failed again: it was not counted.
    expect(asked.map((i) => Boolean(i.guidance))).toEqual([false, true, false, false]);
  });

  it("plan.revised says the steps came from Browser Use", async () => {
    const { events } = await run({ deps: scoutDeps().deps });
    expect(events.find((e) => e.type === "plan.revised")?.message).toBe("Step PS-2 failed: Browser Use found a way past it; the rest of the scenario was planned again (2 steps)");
  });

  it("a tenant with recovery off gets no scout and no recovery event", async () => {
    const { deps, inputs } = scoutDeps({ enabled: async () => false });
    const { events } = await run({ deps });
    expect(inputs).toHaveLength(0);
    expect(types(events, ["recovery."])).toEqual([]);
  });

  it("not_found falls through to askForHelp", async () => {
    const { deps } = scoutDeps({}, () => ({ schemaVersion: "recovery.v1", runId: "run_exec", status: "COMPLETED", route: { outcome: "not_found", steps: [], reason: "no_route" } }));
    const { events } = await run({ deps, assistance: { async ask() { return { kind: "stop" }; } } });
    expect(types(events, ["recovery.", "assistance.requested"])).toEqual(["recovery.started", "recovery.completed", "assistance.requested"]);
    expect(events.find((e) => e.type === "recovery.completed")?.payload).toMatchObject({ outcome: "not_found", stepCount: 0, reason: "no_route" });
  });

  it("a port error falls through", async () => {
    const { deps } = scoutDeps({}, () => { throw new DiscoveryPortError("busy", "busy"); });
    const { events } = await run({ deps, assistance: { async ask() { return { kind: "stop" }; } } });
    expect(types(events, ["recovery.", "assistance.requested"])).toEqual(["recovery.started", "recovery.failed", "assistance.requested"]);
    expect(events.find((e) => e.type === "recovery.failed")?.payload).toMatchObject({ reason: "broker_busy" });
  });

  it("a result that is not COMPLETED is a failure with its reason", async () => {
    const { deps } = scoutDeps({}, () => ({ schemaVersion: "recovery.v1", runId: "run_exec", status: "PARTIAL", reason: "timeout" }));
    const { events } = await run({ deps, assistance: { async ask() { return { kind: "stop" }; } } });
    expect(types(events, ["recovery.", "assistance.requested"])).toEqual(["recovery.started", "recovery.failed", "assistance.requested"]);
    expect(events.find((e) => e.type === "recovery.failed")?.payload).toMatchObject({ reason: "timeout" });
  });

  it("each scout of a run is its own job, with an id within the contract's limit", async () => {
    const scenario = (id: string, n: number) => ({ id, title: `scenario ${id}`, criterionIds: [`AC-${id.slice(3)}`], steps: [
      { id: `PS-${n}`, kind: "navigate" as const, description: "Open", criterionIds: [], destructive: false },
      { id: `PS-${n + 1}`, kind: "click" as const, description: grills, criterionIds: [], destructive: false },
      { id: `PS-${n + 2}`, kind: "capture_checkpoint" as const, description: "Capture", checkpoint: "after_add", criterionIds: [`AC-${id.slice(3)}`], destructive: false },
    ] });
    const two: TestPlan = { runId: "run_exec", requirementRevision: 1, scenarios: [scenario("SC-1", 1), scenario("SC-2", 4)], blockedCriteria: [], stopConditions: [] };
    const first = scoutDeps();
    await run({ deps: first.deps, plan: two });
    expect(first.inputs.map((i) => i.runId)).toEqual(["run_exec-r1", "run_exec-r2"]);
    const long = scoutDeps(); // scoutDeps parses every input against the contract
    await run({ deps: long.deps, plan: two, onCtx: (c) => { c.ctx.runId = `run_${"x".repeat(124)}`; } });
    expect(new Set(long.inputs.map((i) => i.runId)).size).toBe(2);
  });

  it("a large session and long steps still give a valid request within the limit, with the cookies and sessionTruncated", async () => {
    const session = lost();
    const cookies = [{ name: "sid", value: "mine", domain: "shop.test", path: "/", expires: -1, httpOnly: true, secure: true, sameSite: "Lax" }];
    const localStorage = Array.from({ length: 20 }, (_, i) => ({ name: `k${i}`, value: "x".repeat(900) }));
    Object.assign(session.page, { context: () => ({ storageState: async () => ({ cookies, origins: [{ origin: "https://shop.test", localStorage }] }) }) });
    const { deps, inputs } = scoutDeps();
    const later = Array.from({ length: 15 }, (_, i) => step("click", `Open section ${i} ${"é".repeat(200)}`));
    const requirement = { ...requirementWith([cartFact]), originalText: "é".repeat(2000) };
    const { events } = await run({ deps, session, requirement, plan: planOf(step("navigate", "Open"), step("click", grills), ...later) });
    expect(inputs).toHaveLength(1);
    expect(Buffer.byteLength(recoveryJobLine(inputs[0]!), "utf8")).toBeLessThanOrEqual(MAX_RECOVERY_REQUEST_BYTES);
    expect(inputs[0]!.session.cookies).toEqual(cookies);
    expect(events.find((e) => e.type === "recovery.completed")?.payload).toMatchObject({ sessionTruncated: true });
  });

  it("an unsupported target uses no quota and sends no session", async () => {
    const session = lost();
    let read = 0;
    Object.assign(session.page, { context: () => ({ storageState: async () => { read++; return { cookies: [], origins: [] }; } }) });
    let asked = 0;
    const { deps, inputs } = scoutDeps({ live: false, reachable: false, quotaOk: async () => { asked++; return true; } });
    const { events } = await run({ deps, session });
    expect(events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "unsupported_target" });
    expect([asked, read, inputs.length]).toEqual([0, 0, 0]);
  });

  it.each(["https://shop.test/a,b", "https://shop.test/cart?f[a]=1", "https://shop.test:8443/cart", "http://shop.test/cart"])(
    "a stuck page the job service refuses uses no quota and sends no session: %s", async (url) => {
      const session = lost(url);
      // The plan's first step would leave the stuck page for another one.
      session.navigate = async () => ({ url });
      let read = 0;
      Object.assign(session.page, { context: () => ({ storageState: async () => { read++; return { cookies: [], origins: [] }; } }) });
      let asked = 0;
      const { deps, inputs } = scoutDeps({ quotaOk: async () => { asked++; return true; } });
      const { events } = await run({ deps, session });
      expect(events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "unsupported_target" });
      expect([asked, read, inputs.length]).toEqual([0, 0, 0]);
    });

  it("text cut through an emoji is still well-formed", async () => {
    const { deps, inputs } = scoutDeps();
    const requirement = { ...requirementWith([cartFact]), originalText: "\u{1F600}".repeat(600) };
    for (const pad of ["", "x"]) await run({ deps, requirement: { ...requirement, originalText: pad + requirement.originalText } });
    expect(inputs).toHaveLength(2);
    for (const input of inputs) expect(recoveryJobLine(input)).not.toMatch(/\\ud[89a-f]/);
  });

  it("one scout per scenario, two per run", async () => {
    let n = 0;
    const scenario = (id: string) => ({ id, title: `scenario ${id}`, criterionIds: [`AC-${id.slice(3)}`], steps: [
      { id: `PS-${++n}`, kind: "navigate" as const, description: "Open", criterionIds: [], destructive: false },
      { id: `PS-${++n}`, kind: "click" as const, description: grills, criterionIds: [], destructive: false },
      { id: `PS-${++n}`, kind: "capture_checkpoint" as const, description: "Capture", checkpoint: "after_add", criterionIds: [`AC-${id.slice(3)}`], destructive: false },
    ] });
    const three: TestPlan = { runId: "run_exec", requirementRevision: 1, scenarios: [scenario("SC-1"), scenario("SC-2"), scenario("SC-3")], blockedCriteria: [], stopConditions: [] };
    const { deps, inputs } = scoutDeps();
    const { events } = await run({ deps, plan: three });
    expect(inputs).toHaveLength(2);
    expect(events.filter((e) => e.type === "recovery.skipped").map((e) => [(e.payload as { scenarioId: string }).scenarioId, (e.payload as { reason: string }).reason])).toEqual([["SC-3", "run_limit"]]);
  });

  it("no scout when too little time is left", async () => {
    const { deps, inputs } = scoutDeps();
    const { events } = await run({ deps, deadline: 200_000 });
    expect(inputs).toHaveLength(0);
    expect(events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "no_budget" });
  });

  it("a skipped scout does not consume quota; a quota refusal is skipped", async () => {
    let asked = 0;
    const { deps } = scoutDeps({ quotaOk: async () => { asked++; return false; } });
    const refused = await run({ deps });
    expect(refused.events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "quota" });
    asked = 0;
    await run({ deps, deadline: 200_000 });
    expect(asked).toBe(0);
  });

  it("no scout for a step whose value is a secret", async () => {
    const secretPlan = planOf(step("navigate", "Open"), step("click", grills, { inputRef: { source: "secret", key: "password" } }), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
    const { deps, inputs } = scoutDeps();
    const { events } = await run({ deps, plan: secretPlan, session: lost(), ctxOptions: { secrets: { password: SECRET } } });
    expect(inputs).toHaveLength(0);
    expect(events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "secret_step" });
  });

  it("no scout when the stuck page is on another host", async () => {
    const session = lost();
    // The page lands on another host (a redirect) and the step is stuck there.
    session.navigate = async (url: string) => { session.url = "https://elsewhere.example/page"; return { url }; };
    const { deps, inputs } = scoutDeps();
    const { events } = await run({ deps, session });
    expect(inputs).toHaveLength(0);
    expect(events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "unsupported_target" });
  });

  it("recoveryScout null leaves the chain unchanged", async () => {
    const withNull = await run({ deps: null, assistance: { async ask() { return { kind: "stop" }; } } });
    const without = await run({ assistance: { async ask() { return { kind: "stop" }; } } });
    expect(withNull.events.map((e) => e.type)).toEqual(without.events.map((e) => e.type));
    expect(types(withNull.events, ["recovery."])).toEqual([]);
  });

  it("recovery events never carry the stuck URL", async () => {
    const stuck = `${TARGET}/checkout?token=abc123`;
    const session = lost();
    session.navigate = async (url: string) => { session.url = stuck; return { url }; };
    const failing = scoutDeps({}, () => { throw new DiscoveryPortError("unavailable", "down abc123"); });
    const { events, logged } = await run({ deps: failing.deps, session });
    expect(failing.inputs[0]!.startUrl).toBe(stuck);
    expect(events.filter((e) => e.type.startsWith("recovery.")).length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain("abc123");
    expect(JSON.stringify(logged)).not.toContain("abc123");
  });

  it("a found route whose replan is rejected falls through to askForHelp", async () => {
    const { deps } = scoutDeps();
    const r: Replanner = { async replan() { return { steps: null, reason: "model_failed" }; } };
    const { events } = await run({ deps, replanner: r, assistance: { async ask() { return { kind: "stop" }; } } });
    expect(types(events, ["recovery.", "assistance.requested"])).toEqual(["recovery.started", "recovery.completed", "assistance.requested"]);
    expect(events.map((e) => e.type)).toContain("assistance.requested");
    expect(events.map((e) => e.type)).not.toContain("plan.revised");
  });

  it("cancellation during a scout propagates", async () => {
    const c = fakeCtx();
    const { deps } = scoutDeps({}, () => { c.run.abort(new CancelledError()); throw new Error("aborted"); });
    let asked = false;
    await expect(runExploration(c.ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: c.ctx.budgetSignal(1) }, {
      store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: replanner().r, judge: null, stepReviewer: null, recoveryScout: deps,
      assistance: { async ask() { asked = true; return { kind: "stop" }; } },
    })).rejects.toBeInstanceOf(CancelledError);
    expect(asked).toBe(false);
    expect(c.events.map((e) => e.type)).not.toContain("assistance.requested");
  });

  describe("fix round 1", () => {
    const stepsWith = (...more: PlannedStep[]) => planOf(step("navigate", "Open"), ...more, step("click", grills), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
    const wait = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    const stop = { async ask() { return { kind: "stop" as const }; } };

    it("secret values never reach the scout, in the goal, the steps, the error or the guidance (R12)", async () => {
      const generatedSecret = "Gen-Pass-1!aB";
      const recorder = fakeRecorder().recorder;
      const inputs: InputGenerator = { generate: async () => ({ value: generatedSecret, llm: USAGE }) };
      const requirement = { ...requirementWith([cartFact]), originalText: `Sign in with ${SECRET}, then add the grill` };
      const secretClick = `Click the 'Grills' link after typing ${SECRET} and ${generatedSecret}`;
      const withSecrets = planOf(
        step("navigate", "Open"),
        step("fill", `Type the new password ${generatedSecret} into the field`, { inputRef: { source: "secret", key: "fresh" } }),
        step("click", secretClick),
        step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }),
      );
      const route: RecoveryResult = { schemaVersion: "recovery.v1", runId: "run_exec", status: "COMPLETED", route: { outcome: "found", steps: [{ action: "click", control: `button '${SECRET}'`, path: "/checkout" }], reached: `Page for ${generatedSecret}` } };
      const { deps, inputs: sent } = scoutDeps({}, () => route);
      const r = replanner();
      await run({ deps, plan: withSecrets, requirement, recorder, inputs, replanner: r.r, ctxOptions: { secrets: { password: SECRET } }, session: lost(TARGET, "Click the") });
      expect(sent).toHaveLength(1);
      const text = JSON.stringify(sent[0]);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(generatedSecret);
      expect(JSON.stringify(r.asked.map((a) => a.guidance))).not.toContain(SECRET);
      expect(JSON.stringify(r.asked.map((a) => a.guidance))).not.toContain(generatedSecret);
      expect(sent[0]!.goal).toContain("Sign in with");
    });

    it("never sends a password field's value, in any language, or a key a secret used in another scenario (R13)", async () => {
      let n = 0;
      const typed = (id: string, steps: PlannedStep[]) => ({ id, title: `scenario ${id}`, criterionIds: [`AC-${id.slice(3)}`], steps: steps.map((s) => ({ ...s, id: `PS-${++n}` })) });
      const two: TestPlan = {
        runId: "run_exec", requirementRevision: 1, blockedCriteria: [], stopConditions: [],
        scenarios: [
          typed("SC-1", [step("navigate", "Open"), step("fill", "Fill the token", { inputRef: { source: "secret", key: "tok" } }), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] })]),
          typed("SC-2", [
            step("navigate", "Open"),
            step("fill", "Fill the token", { inputRef: { source: "testData", key: "tok" } }),
            step("fill", "Fill Contrasena", { inputRef: { source: "testData", key: "clave" } }),
            step("fill", "Fill the email", { inputRef: { source: "testData", key: "email" } }),
            step("click", grills),
            step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-2"] }),
          ]),
        ],
      };
      const recorder = fakeRecorder().recorder;
      recorder.describeField = async (_page, selector) => ({ ...FIELD, ...(/f\[\d+\]$/.test(selector) ? { label: "Contrasena" } : {}), type: selector.includes("secretish") ? "password" : "text" });
      // The "clave" field is a type=password input; its label and key are not English words for a password.
      const session = new FakeSession({
        observe: (instruction) => (instruction.includes("Click the") ? [] : [{ selector: `xpath=/html[1]/body[1]/${instruction.includes("Contrasena") ? "secretish" : "plain"}[1]`, description: "field", method: "fill", arguments: [] }]),
        extract: () => ({ cartCount: 1 }),
      });
      Object.assign(session.page, lost().page);
      const { deps, inputs } = scoutDeps();
      await run({ deps, plan: two, session, recorder, ctxOptions: { testData: { tok: "tokval-12345", clave: "hunter2-value", email: "me@shop.test" }, secrets: { tok: "tokval-12345" } } });
      expect(inputs).toHaveLength(1);
      expect(inputs[0]!.values.map((v) => v.key)).toEqual(["email"]);
      expect(JSON.stringify(inputs[0])).not.toContain("hunter2-value");
      expect(JSON.stringify(inputs[0])).not.toContain("tokval-12345");
    });

    it("drops a plain fragment from the page address; a route-like fragment skips the scout (R14)", async () => {
      const anchored = lost();
      anchored.navigate = async (url: string) => { anchored.url = `${url}#reviews`; return { url }; };
      const first = scoutDeps();
      await run({ deps: first.deps, session: anchored });
      expect(first.inputs).toHaveLength(1);
      expect(first.inputs[0]!.startUrl).toBe(TARGET);
      for (const hash of ["#/cart", "#!/cart"]) {
        const routed = lost();
        routed.navigate = async (url: string) => { routed.url = `${url}${hash}`; return { url }; };
        const second = scoutDeps();
        const { events } = await run({ deps: second.deps, session: routed });
        expect(second.inputs).toHaveLength(0);
        expect(events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "unsupported_target" });
      }
    });

    it("the allowance covers the whole call: the job gets the allowance minus the result grace, our own timeout is worker_deadline (R15)", async () => {
      const normal = scoutDeps();
      await run({ deps: normal.deps });
      expect(normal.inputs[0]!.timeoutSeconds).toBe(175);
      const tiny = scoutDeps({ allowanceSeconds: 0.05 }, undefined);
      const hanging = scoutDeps({ allowanceSeconds: 0.05, port: { async scout(input, { signal }) { tiny.inputs.push(RecoveryScoutInputSchema.parse(input)); return wait(signal); } } });
      const { events } = await run({ deps: hanging.deps, assistance: stop });
      expect(tiny.inputs[0]!.timeoutSeconds).toBe(10);
      expect(types(events, ["recovery.", "assistance.requested"])).toEqual(["recovery.started", "recovery.failed", "assistance.requested"]);
      expect(events.find((e) => e.type === "recovery.failed")?.payload).toMatchObject({ reason: "worker_deadline" });
    });

    it.each([["busy", "broker_busy"], ["unavailable", "broker_unavailable"], ["invalid_result", "invalid_result"]] as const)("a %s port error is reported as %s (R15)", async (failure, reason) => {
      const { deps } = scoutDeps({}, () => { throw new DiscoveryPortError(failure, "x"); });
      const { events } = await run({ deps, assistance: stop });
      expect(events.find((e) => e.type === "recovery.failed")?.payload).toMatchObject({ reason });
    });

    it("the exploration budget ending during the scout stops the run as budget exhausted (R15)", async () => {
      let abort = () => {};
      const { deps } = scoutDeps({}, () => { abort(); throw new DiscoveryPortError("unavailable", "x"); });
      let asked = false;
      const { events, outcome } = await run({ deps, onCtx: (c) => { abort = () => c.budget.abort(); }, assistance: { async ask() { asked = true; return { kind: "stop" }; } } });
      expect(events.find((e) => e.type === "recovery.failed")).toBeDefined();
      expect(outcome.stopReason).toBe("EXPLORATION_BUDGET_EXHAUSTED");
      expect(asked).toBe(false);
    });

    it("a failing enabled(), quotaOk() or model() never ends exploration (R16)", async () => {
      const boom = async (): Promise<never> => { throw new Error("redis down"); };
      const off = scoutDeps({ enabled: boom });
      const first = await run({ deps: off.deps, assistance: stop });
      expect(off.inputs).toHaveLength(0);
      expect(types(first.events, ["recovery."])).toEqual([]);
      expect(first.logged.length).toBeGreaterThan(0);
      expect(types(first.events, ["assistance.requested"])).toEqual(["assistance.requested"]);

      const quota = scoutDeps({ quotaOk: boom });
      const second = await run({ deps: quota.deps, assistance: stop });
      expect(quota.inputs).toHaveLength(0);
      expect(second.events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "quota" });

      const model = scoutDeps({ model: boom });
      const third = await run({ deps: model.deps, assistance: stop });
      expect(model.inputs).toHaveLength(0);
      expect(third.events.find((e) => e.type === "recovery.failed")?.payload).toMatchObject({ reason: "model_not_configured" });
    });

    it("no model configured: the scout still runs, without a model in its input (R16)", async () => {
      const { deps, inputs } = scoutDeps({ model: async () => null });
      await run({ deps });
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).not.toHaveProperty("model");
    });

    it("cancellation while checking enabled() propagates (R16)", async () => {
      const c = fakeCtx();
      const { deps } = scoutDeps({ enabled: async () => { c.run.abort(new CancelledError()); throw new Error("aborted"); } });
      await expect(runExploration(c.ctx, { plan: plan(), requirement: requirementWith([cartFact]), session: lost(), budget: c.ctx.budgetSignal(1) }, {
        store: memoryStore().store, recorder: fakeRecorder().recorder, replanner: replanner().r, judge: null, stepReviewer: null, recoveryScout: deps,
      })).rejects.toBeInstanceOf(CancelledError);
    });

    it("a literal in a control's name does not corrupt the guidance, and a checkbox the executor ticked is not a value (R17)", async () => {
      const route: RecoveryResult = { schemaVersion: "recovery.v1", runId: "run_exec", status: "COMPLETED", route: { outcome: "found", steps: [{ action: "click", control: "link 'Grills'", path: "/grills" }] } };
      const { deps, inputs } = scoutDeps({}, () => route);
      const r = replanner();
      const literal = stepsWith(step("fill", "Type the search term", { inputRef: { source: "literal", key: "Grills" } }));
      await run({ deps, plan: literal, replanner: r.r, session: lost(TARGET, "Click the") });
      expect(inputs).toHaveLength(1);
      const guidance = r.asked.find((a) => a.guidance)!.guidance!;
      expect(guidance).toContain("link 'Grills'");
      expect(guidance).not.toContain("the value for Grills");
    });

    it("no replanner: no scout is asked at all", async () => {
      const calls: string[] = [];
      const { deps, inputs } = scoutDeps({ enabled: async () => { calls.push("enabled"); return true; } });
      await run({ deps, replanner: null, assistance: stop });
      expect(calls).toEqual([]);
      expect(inputs).toHaveLength(0);
    });
  });

  describe("fix round 2", () => {
    const stepsWith = (...more: PlannedStep[]) => planOf(step("navigate", "Open"), ...more, step("click", grills), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
    const readable = (type: string | null = "text") => {
      const { recorder } = fakeRecorder();
      const reads: string[] = [];
      recorder.describeField = async (_page, selector) => { reads.push(selector); if (type === null) throw new Error("the field is gone"); return { ...FIELD, type }; };
      return { recorder, reads };
    };
    const stuck = () => lost(TARGET, "Click the");
    const stop = { async ask() { return { kind: "stop" as const }; } };

    it("no secret value crosses in a value's field, key or value (R12)", async () => {
      const first = scoutDeps();
      const named = stepsWith(step("fill", `Type the email to sign in with ${SECRET}`, { inputRef: { source: "testData", key: "email" } }));
      await run({ deps: first.deps, plan: named, session: stuck(), recorder: readable().recorder, ctxOptions: { testData: { email: "me@shop.test" }, secrets: { password: SECRET } } });
      expect(first.inputs).toHaveLength(1);
      expect(first.inputs[0]!.values).toEqual([expect.objectContaining({ key: "email", value: "me@shop.test" })]);
      expect(JSON.stringify(first.inputs[0])).not.toContain(SECRET);

      const second = scoutDeps();
      const literal = stepsWith(step("fill", "Type the term", { inputRef: { source: "literal", key: SECRET } }));
      await run({ deps: second.deps, plan: literal, session: stuck(), recorder: readable().recorder, ctxOptions: { secrets: { password: SECRET } } });
      expect(second.inputs).toHaveLength(1);
      expect(second.inputs[0]!.values).toEqual([]);
      expect(JSON.stringify(second.inputs[0])).not.toContain(SECRET);
    });

    it("a fill whose field type cannot be read is left out (R13)", async () => {
      const gone = readable(null);
      const { deps, inputs } = scoutDeps();
      await run({ deps, plan: stepsWith(step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } })), session: stuck(), recorder: gone.recorder, ctxOptions: { testData: { email: "me@shop.test" } } });
      expect(inputs).toHaveLength(1);
      expect(inputs[0]!.values).toEqual([]);
      expect(JSON.stringify(inputs[0])).not.toContain("me@shop.test");
    });

    it("a provider error from the extra scout field read leaves the original fill running", async () => {
      const { recorder } = readable();
      recorder.describeField = async () => { throw new ModelProviderError("Extra field read failed"); };
      const { deps, inputs } = scoutDeps();
      const { outcome } = await run({
        deps, recorder, session: stuck(),
        plan: stepsWith(step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } })),
        ctxOptions: { testData: { email: "me@shop.test" } },
      });
      expect(outcome.steps).toContainEqual(expect.objectContaining({ kind: "fill", outcome: "SUCCESS" }));
      expect(inputs[0]?.values).toEqual([]);
    });

    it("reads the field type before typing, and not at all without a scout (R13)", async () => {
      const calls: string[] = [];
      const { recorder } = readable();
      const read = recorder.describeField!;
      recorder.describeField = async (page, selector) => { calls.push("describe"); return read(page, selector); };
      const fill = recorder.fill;
      recorder.fill = async (page, selector, value) => { calls.push("fill"); return fill(page, selector, value); };
      const { deps } = scoutDeps();
      await run({ deps, plan: stepsWith(step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } })), session: stuck(), recorder, ctxOptions: { testData: { email: "me@shop.test" } } });
      expect(calls.slice(0, 2)).toEqual(["describe", "fill"]);

      const without = readable();
      await run({ deps: null, plan: stepsWith(step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } })), session: stuck(), recorder: without.recorder, ctxOptions: { testData: { email: "me@shop.test" } }, assistance: stop });
      expect(without.reads).toEqual([]);
    });

    it("a failing dependency that is an engine error never ends exploration (R16)", async () => {
      const first = scoutDeps({ model: async () => { throw new ModelProviderError("the provider key is missing"); } });
      const a = await run({ deps: first.deps, assistance: stop });
      expect(first.inputs).toHaveLength(0);
      expect(a.events.find((e) => e.type === "recovery.failed")?.payload).toMatchObject({ reason: "model_not_configured" });
      expect(types(a.events, ["assistance.requested"])).toEqual(["assistance.requested"]);

      const broken = async (): Promise<never> => { throw new StorageError("redis is down"); };
      const second = scoutDeps({ enabled: broken });
      const b = await run({ deps: second.deps, assistance: stop });
      expect(types(b.events, ["recovery.", "assistance.requested"])).toEqual(["assistance.requested"]);

      const third = scoutDeps({ quotaOk: broken });
      const c = await run({ deps: third.deps, assistance: stop });
      expect(c.events.find((e) => e.type === "recovery.skipped")?.payload).toMatchObject({ reason: "quota" });
      expect(types(c.events, ["assistance.requested"])).toEqual(["assistance.requested"]);
    });

    it("an engine error from the scout port is a failed scout, not the end of exploration (R15)", async () => {
      const { deps } = scoutDeps({}, () => { throw new StorageError("the broker's store failed"); });
      const { events } = await run({ deps, assistance: stop });
      expect(events.find((e) => e.type === "recovery.failed")?.payload).toMatchObject({ reason: "broker_unavailable" });
      expect(types(events, ["assistance.requested"])).toEqual(["assistance.requested"]);
    });

    it("a box the executor ticked is not a value (R17)", async () => {
      const box = "xpath=/html[1]/body[1]/r[1]";
      const { recorder } = readable();
      const checks: string[] = [];
      recorder.check = async (_page, selector) => void checks.push(selector);
      let asked = 0;
      recorder.requiredEmptyFields = async (_page, _submit, typed) => (asked++ === 0 ? { touched: typed.length > 0, fields: [{ selector: box, how: "check" as const }] } : { touched: true, fields: [] });
      const describe = recorder.describeField!;
      recorder.describeField = async (page, selector) => (selector === box ? { ...FIELD, type: "checkbox", label: "I accept the terms" } : describe(page, selector));
      const { deps, inputs } = scoutDeps();
      const form = stepsWith(
        step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } }),
        step("submit", "Submit the registration form"),
      );
      await run({ deps, plan: form, session: stuck(), recorder, ctxOptions: { testData: { email: "me@shop.test" } } });
      expect(checks).toEqual([box]);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]!.values.map((v) => v.key)).toEqual(["email"]);
    });
  });

  describe("which typed values reach the scout (R13)", () => {
    const VALUE = "hunter2-value";
    const stepsWith = (...more: PlannedStep[]) => planOf(step("navigate", "Open"), ...more, step("click", grills), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }));
    const stuck = () => lost(TARGET, "Click the");
    /** A recorder whose every field reads as `facts`; null: the read fails. */
    const reading = (facts: Partial<FieldFacts> | null, opts: FakeRecorderOptions = {}) => {
      const { recorder } = fakeRecorder(opts);
      recorder.describeField = async () => {
        if (!facts) throw new Error("the field is gone");
        return { ...FIELD, ...facts };
      };
      return recorder;
    };
    const sent = async (opts: Parameters<typeof run>[0]) => {
      const { deps, inputs } = scoutDeps();
      await run({ session: stuck(), ...opts, deps });
      expect(inputs).toHaveLength(1);
      return inputs[0]!;
    };

    // No key, label or step text here is an English word for a password: only the field itself can tell.
    const rows: { name: string; kind?: "fill" | "select"; facts: Partial<FieldFacts> | null; role?: string; required?: boolean; crosses: boolean }[] = [
      { name: "a text input, or one with no type attribute (read as text)", facts: { type: "text" }, crosses: true },
      { name: "an email input", facts: { type: "email" }, crosses: true },
      { name: "a textarea", facts: { tag: "textarea", type: null }, crosses: true },
      { name: "a password input", facts: { type: "password" }, crosses: false },
      { name: "a password input with an upper-case type", facts: { type: "PASSWORD" }, crosses: false },
      { name: "a label (the input it labels is typed into)", facts: { tag: "label", type: null }, crosses: false },
      { name: "a span inside a label", facts: { tag: "span", type: null }, crosses: false },
      { name: "a contenteditable element", facts: { tag: "div", type: null }, crosses: false },
      { name: "a field that cannot be read", facts: null, crosses: false },
      { name: "a radio button (ticked, not typed)", facts: { type: "radio" }, role: "radio", crosses: false },
      { name: "a native select", kind: "select", facts: { tag: "select", type: null }, crosses: true },
      { name: "a custom dropdown's input", kind: "select", facts: { type: "text" }, role: "combobox", crosses: true },
      { name: "a custom dropdown's div", kind: "select", facts: { tag: "div", type: null }, role: "combobox", crosses: true },
      { name: "a select step on a password input", kind: "select", facts: { type: "password" }, crosses: false },
      { name: "a select step on a field that cannot be read", kind: "select", facts: null, crosses: false },
      { name: "a required text input the plan left empty", facts: { type: "text", label: "Clave" }, required: true, crosses: true },
      { name: "a required select the plan left empty", kind: "select", facts: { tag: "select", type: null, label: "Clave" }, required: true, crosses: true },
      { name: "a required PASSWORD input the plan left empty", facts: { type: "PASSWORD", label: "Clave" }, required: true, crosses: false },
    ];
    it.each(rows)("$name: crosses $crosses", async ({ kind = "fill", facts, role, required, crosses }) => {
      const recorder = reading(facts, role ? { describe: () => ({ role, name: VALUE, text: null }) } : {});
      const typed: string[] = [];
      recorder.fill = async (_page, _selector, value) => void typed.push(value);
      recorder.select = async (_page, _selector, value) => void typed.push(value);
      recorder.check = async () => void typed.push(VALUE);
      let scans = 0;
      if (required) recorder.requiredEmptyFields = async () => ({ touched: true, fields: scans++ === 0 ? [{ selector: "xpath=/html[1]/body[1]/r[1]", how: kind }] : [] });
      const input = await sent({
        plan: stepsWith(required ? step("submit", "Submit the form") : step(kind, "Fill Contrasena", { inputRef: { source: "testData", key: "clave" } })),
        recorder, ctxOptions: { testData: { clave: VALUE } },
      });
      expect(typed).toContain(VALUE);
      expect(input.values.map((v) => v.value)).toEqual(crosses ? [VALUE] : []);
      expect(JSON.stringify(input).includes(VALUE)).toBe(crosses);
    });

    it.each([
      { name: "a password input", facts: { type: "password" } },
      { name: "a label", facts: { tag: "label", type: null } },
    ])("a password typed into $name stays out of the goal and the step texts too", async ({ facts }) => {
      const input = await sent({
        plan: stepsWith(step("fill", `Fill Contrasena with ${VALUE}`, { inputRef: { source: "literal", key: VALUE } })),
        recorder: reading(facts),
        requirement: { ...requirementWith([cartFact]), originalText: `Entrar con ${VALUE}, then add the grill` },
      });
      expect(JSON.stringify(input)).not.toContain(VALUE);
      expect(input.goal).toContain("then add the grill");
    });

    it("a short value typed through a label is left out as a word, not inside other words", async () => {
      const input = await sent({
        plan: stepsWith(step("fill", "Fill Cantidad with 1", { inputRef: { source: "literal", key: "1" } })),
        recorder: reading({ tag: "label", type: null }),
        requirement: { ...requirementWith([cartFact]), originalText: "Add 1 iPhone 17 Pro" },
      });
      expect(input.goal).toContain("Add [REDACTED] iPhone 17 Pro");
      expect(input.done.at(-1)).toBe("Fill Cantidad with [REDACTED]");
    });

    it("a password also typed into a text field under another key stays out", async () => {
      const recorder = reading({});
      const types = ["password", "text", "text"];
      let current = -1;
      const session = stuck();
      const observe = session.observe.bind(session);
      session.observe = async (...args: Parameters<typeof observe>) => { if (args[0].includes("Fill")) current++; return observe(...args); };
      recorder.describeField = async () => ({ ...FIELD, type: types[current]! });
      const input = await sent({
        plan: stepsWith(
          step("fill", "Fill Contrasena", { inputRef: { source: "testData", key: "clave" } }),
          step("fill", "Fill Repetir", { inputRef: { source: "testData", key: "repetir" } }),
          step("fill", "Fill Correo", { inputRef: { source: "testData", key: "correo" } }),
        ),
        session, recorder, ctxOptions: { testData: { clave: VALUE, repetir: VALUE, correo: "me@shop.test" } },
      });
      expect(input.values.map((v) => v.key)).toEqual(["correo"]);
      expect(JSON.stringify(input)).not.toContain(VALUE);
    });

    it.each([{ required: false }, { required: true }])("a text input that turns into a password input when typed into stays out (required: $required)", async ({ required }) => {
      const recorder = reading({});
      let type = "text";
      recorder.describeField = async () => ({ ...FIELD, label: "Clave", type });
      recorder.fill = async () => { type = "password"; };
      let scans = 0;
      if (required) recorder.requiredEmptyFields = async () => ({ touched: true, fields: scans++ === 0 ? [{ selector: "xpath=/html[1]/body[1]/r[1]", how: "fill" }] : [] });
      const input = await sent({
        plan: stepsWith(required ? step("submit", "Submit the form") : step("fill", "Fill Contrasena", { inputRef: { source: "testData", key: "clave" } })),
        recorder, ctxOptions: { testData: { clave: VALUE } },
      });
      expect(type).toBe("password");
      expect(JSON.stringify(input)).not.toContain(VALUE);
    });

    it.each([{ type: "password", asked: 0 }, { type: "text", asked: 1 }])("a page address with the value of a $type input in its query: scouts asked $asked", async ({ type, asked }) => {
      const session = stuck();
      const recorder = reading({ type });
      // A form without a method submits its fields in the address.
      recorder.fill = async (_page, _selector, value) => { session.url = `${TARGET}?clave=${encodeURIComponent(value)}`; };
      const { deps, inputs } = scoutDeps();
      const { events } = await run({ deps, session, recorder, plan: stepsWith(step("fill", "Fill Contrasena", { inputRef: { source: "testData", key: "clave" } })), ctxOptions: { testData: { clave: "hunter 2&value" } } });
      expect(inputs).toHaveLength(asked);
      expect(events.filter((e) => e.type === "recovery.skipped").map((e) => e.payload)).toEqual(asked ? [] : [expect.objectContaining({ reason: "unsupported_target" })]);
    });

    it("a password whose typing failed stays out of the failed step's text", async () => {
      const recorder = reading({ type: "password" });
      recorder.fill = async () => { throw new Error("recorder: fill failed: element is not enabled"); };
      const input = await sent({ plan: stepsWith(step("fill", `Fill Contrasena with ${VALUE}`, { inputRef: { source: "literal", key: VALUE } })), recorder });
      expect(input.failed.error).toContain("not enabled");
      expect(JSON.stringify(input)).not.toContain(VALUE);
    });
  });

  describe("what a withheld value hides (R13)", () => {
    const LABEL: Partial<FieldFacts> = { tag: "label", type: null };
    const PASSWORD: Partial<FieldFacts> = { type: "password" };
    const UNREADABLE = null;
    /**
     * Types `value` into a field that reads as `facts` ("Fill Uno"), and `other` into a text input ("Fill Dos"), then gets
     * stuck on the page at `address`.
     */
    const typing = async (o: { facts?: Partial<FieldFacts> | null; value: string; source?: "testData" | "secret" | "literal"; other?: string; requirement?: string; address?: string; fails?: boolean; step?: string; route?: RecoveryResult }) => {
      const session = lost(TARGET, "Click the");
      const observe = session.observe.bind(session);
      session.observe = async (instruction: string) => {
        const seen = await observe(instruction);
        return instruction.includes("Fill Uno") ? { ...seen, elements: seen.elements.map((e) => ({ ...e, selector: "xpath=/html[1]/body[1]/uno[1]" })) } : seen;
      };
      const { recorder } = fakeRecorder();
      recorder.describeField = async (_page, selector) => {
        const facts = selector.includes("uno") ? (o.facts === undefined ? {} : o.facts) : {};
        if (!facts) throw new Error("the field is gone");
        return { ...FIELD, ...facts };
      };
      recorder.fill = async () => {
        if (o.fails) throw new Error("recorder: fill failed: element is not enabled");
        if (o.address) session.url = new URL(o.address, TARGET).href;
      };
      const source = o.source ?? "testData";
      const { deps, inputs } = scoutDeps({}, () => o.route ?? found);
      const r = replanner();
      const { events } = await run({
        deps, session, recorder, replanner: r.r,
        plan: planOf(
          step("navigate", "Open"),
          step("fill", o.step ?? "Fill Uno", { inputRef: { source, key: source === "literal" ? o.value : "uno" } }),
          ...(o.other === undefined ? [] : [step("fill", "Fill Dos", { inputRef: { source: "testData" as const, key: "dos" } })]),
          step("click", grills),
          step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }),
        ),
        requirement: { ...requirementWith([cartFact]), originalText: o.requirement ?? "Add the grill" },
        ctxOptions: { testData: { uno: o.value, dos: o.other ?? "" }, ...(source === "secret" ? { secrets: { uno: o.value } } : {}) },
      });
      return { input: inputs[0], guidance: r.asked.find((a) => a.guidance)?.guidance, skipped: events.filter((e) => e.type === "recovery.skipped").map((e) => (e.payload as { reason: string }).reason) };
    };

    it.each([
      { value: "1", facts: LABEL, other: "1 Main Street", text: "Add 1 iPhone 17", goal: "Add [REDACTED] iPhone 17" },
      { value: "test", facts: PASSWORD, other: "test@shop.test", text: "See the latest offers", goal: "See the latest offers" },
      { value: "Anna", facts: LABEL, other: "Anna Smith", text: "Greet Annabel, not Anna", goal: "Greet Annabel, not [REDACTED]" },
      { value: "hunter2", facts: PASSWORD, other: "my-hunter2", text: "Type hunter2.", goal: "Type [REDACTED]." },
      { value: "oath-code-2387", facts: { ...PASSWORD, type: "text", autocomplete: "one-time-code" }, other: "plain", text: "Type oath-code-2387.", goal: "Type [REDACTED]." },
      { value: "hunter2-value", facts: PASSWORD, other: "plain", text: "Type hunter2-values, hunter2-value", goal: "Type [REDACTED]s, [REDACTED]" },
      { value: "\u0410\u043d\u043d\u0430", facts: LABEL, other: "plain", text: "\u0410\u043d\u043d\u0430\u0431\u0435\u043b\u044c \u0410\u043d\u043d\u0430", goal: "\u0410\u043d\u043d\u0430\u0431\u0435\u043b\u044c [REDACTED]" },
      // Korean, Japanese and Chinese put no space between a value and the words around it.
      { value: "hunter2", facts: PASSWORD, other: "plain", text: "hunter2\ub97c \uc785\ub825, \u5bc6\u7801hunter2\u7136\u540e, hunter2\u3092", goal: "[REDACTED]\ub97c \uc785\ub825, \u5bc6\u7801[REDACTED]\u7136\u540e, [REDACTED]\u3092" },
    ])("$value hides only itself: $other crosses, the goal reads $goal", async ({ value, facts, other, text, goal }) => {
      const { input } = await typing({ value, facts, other, requirement: text });
      expect(input!.values.map((v) => v.value)).toEqual([other]);
      expect(input!.goal).toContain(goal);
    });

    it.each([
      { value: "hunter2", other: "hunter2", crosses: false },
      { value: "hunter2", other: "a hunter2 b", crosses: true },
      { value: "hunter22", other: "a-hunter22-b", crosses: false },
    ])("a value $other, with $value typed into a password input: crosses $crosses", async ({ value, other, crosses }) => {
      const { input } = await typing({ value, facts: PASSWORD, other });
      expect(input!.values.map((v) => v.value)).toEqual(crosses ? [other] : []);
    });

    it.each([
      { name: "a short value typed through a label", value: "1", facts: LABEL, address: "?step=1", skips: false },
      { name: "a short value typed into an unreadable field", value: "de", facts: UNREADABLE, address: "?lang=de", skips: false },
      { name: "a long value typed through a label", value: "hunter22", facts: LABEL, address: "?clave=x-hunter22", skips: true },
      { name: "a short password, as a query value", value: "test", facts: PASSWORD, address: "?clave=test", skips: true },
      { name: "a short password, as a path segment", value: "t st", facts: PASSWORD, address: "/login/t%20st/next", skips: true },
      { name: "a short password inside another word", value: "test", facts: PASSWORD, address: "/latest?q=tests", skips: false },
      { name: "a long password inside a path segment", value: "hunter22", facts: PASSWORD, address: "/in/x-hunter22", skips: true },
      { name: "a saved secret, as a query value", value: "tokval-12345", source: "secret" as const, address: "?tok=tokval-12345", skips: true },
      { name: "a saved secret inside a query value", value: "tokval-12345", source: "secret" as const, address: "?next=a:tokval-12345", skips: true },
      { name: "a short saved secret, as a path segment", value: "tok", source: "secret" as const, address: "/in/tok", skips: true },
      { name: "a short saved secret inside another word", value: "tok", source: "secret" as const, address: "/tokyo?q=stoke", skips: true },
      { name: "a saved secret in a query name", value: "tokval-12345", source: "secret" as const, address: "?tokval-12345=1", skips: true },
      { name: "a malformed path", value: "hunter22", facts: PASSWORD, address: "/in/%E0%A4%A/hunter22", skips: true },
      { name: "a value typed into a text input", value: "me@shop.test", address: "?email=me%40shop.test", skips: false },
    ])("$name in the page address: skips the scout $skips", async ({ value, facts, source, address, skips }) => {
      const { input, skipped } = await typing({ value, address, ...(facts === undefined ? {} : { facts }), ...(source ? { source } : {}) });
      expect(skipped).toEqual(skips ? ["unsupported_target"] : []);
      expect(input === undefined).toBe(skips);
    });

    it.each([{ name: "a label", facts: LABEL }, { name: "an unreadable field", facts: UNREADABLE }])("failed typing into $name does not leak the literal", async ({ facts }) => {
      const { input } = await typing({ value: "hunter2", source: "literal", facts, fails: true, step: "Fill Uno with hunter2" });
      expect(input!.failed.description).toBe("Fill Uno with [REDACTED]");
      expect(JSON.stringify(input)).not.toContain("hunter2");
    });

    it("failed typing into a required field the plan left empty withholds its value", async () => {
      const { recorder } = fakeRecorder();
      recorder.describeField = async () => ({ ...FIELD, type: "PASSWORD", label: "Clave" });
      recorder.fill = async () => { throw new Error("recorder: fill failed: element is not enabled"); };
      let scans = 0;
      recorder.requiredEmptyFields = async () => ({ touched: true, fields: scans++ === 0 ? [{ selector: "xpath=/html[1]/body[1]/r[1]", how: "fill" }] : [] });
      const { deps, inputs } = scoutDeps();
      await run({
        deps, recorder, session: lost(TARGET, "Click the"), ctxOptions: { testData: { clave: "hunter2" } },
        requirement: { ...requirementWith([cartFact]), originalText: "Entrar con hunter2" },
        plan: planOf(step("navigate", "Open"), step("submit", "Submit the form"), step("click", grills), step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] })),
      });
      expect(inputs).toHaveLength(1);
      expect(JSON.stringify(inputs[0])).not.toContain("hunter2");
    });

    it.each([
      { what: "test data typed through a label", source: "testData" as const, facts: LABEL, shows: "[REDACTED] or Annabel" },
      { what: "a literal typed into a password input", source: "literal" as const, facts: PASSWORD, shows: "[REDACTED] or Annabel" },
      { what: "a literal typed through a label (it may name a control, R17)", source: "literal" as const, facts: LABEL, shows: "Anna or Annabel" },
    ])("the guidance, with $what, reads $shows", async ({ source, facts, shows }) => {
      const route: RecoveryResult = { ...found, route: { outcome: "found", steps: [{ action: "click", control: "button 'Anna or Annabel'", path: "/checkout" }], reached: "Payment" } };
      const { guidance } = await typing({ value: "Anna", source, facts, route });
      expect(guidance).toContain(`'${shows}'`);
    });
  });

  it("the scout input carries only target-host cookies and filtered values", async () => {
    const typedPlan = planOf(
      step("navigate", "Open"),
      step("fill", "Type the email", { inputRef: { source: "testData", key: "email" } }),
      step("fill", "Type the password", { inputRef: { source: "secret", key: "password" } }),
      step("click", grills),
      step("capture_checkpoint", "Capture", { checkpoint: "after_add", criterionIds: ["AC-1"] }),
    );
    const inputs = scoutDeps();
    const readable = fakeRecorder().recorder;
    readable.describeField = async () => ({ ...FIELD, type: "text" });
    await run({
      deps: inputs.deps, plan: typedPlan, session: lost(), recorder: readable,
      ctxOptions: { testData: { email: "me@shop.test" }, secrets: { password: SECRET } },
    });
    expect(inputs.inputs).toHaveLength(1);
    const input = inputs.inputs[0]!;
    expect(input.session.cookies.map((c) => c.name)).toEqual(["sid"]);
    expect(input.values).toEqual([expect.objectContaining({ key: "email", value: "me@shop.test" })]);
    expect(JSON.stringify(input)).not.toContain(SECRET);
    expect(input.startUrl).toBe(TARGET);
  });
});
