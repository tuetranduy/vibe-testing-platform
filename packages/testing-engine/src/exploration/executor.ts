/// <reference lib="es2024.string" />
import { randomBytes } from "node:crypto";
import {
  BrowserProviderError,
  CancelledError,
  EngineError,
  ExplorationStepSchema,
  MAX_PLAN_STEPS,
  ObservedFactSchema,
  TestPlanSchema,
  keyWords,
  scenarioOfCriterion,
  type ArtifactSensitivity,
  type BlockReason,
  type AcceptanceCriterion,
  type CachedElement,
  type CriterionJudgment,
  type ElementRef,
  type ExplorationOutcome,
  type ExplorationStep,
  type ExplorationStopReason,
  type FactRequest,
  type FactValue,
  type InputRef,
  type NormalizedRequirement,
  type ObservedFact,
  type PlannedStep,
  type ReplanReason,
  type TestPlan,
  type TestScenario,
  type DiscoveryModel,
  type DiscoveryOutcomeReason,
  MAX_DISCOVERY_SECONDS,
  type DiscoveryRoute,
  type RecoveryScoutInput,
} from "@platform/contracts";
import { DiscoveryPortError } from "../discovery/port";
import { DISCOVERY_RESULT_GRACE_S } from "../discovery/run-job";
import { fitRecoveryRequest, isPasswordLike, isScoutablePage, renderRoute, scoutSkipReason, scoutValues, usableRoute, type RecoveryScoutPort } from "./recovery-scout";
import { assertActionAllowed, type ActionPolicy } from "@platform/security";
import {
  ExplorerSessionClosedError,
  ExplorerTransientError,
  NavigationBlockedError,
  type ExplorerSession,
  type LlmStepUsage,
  type ObservedElement,
} from "@platform/stagehand-adapter/browser-explorer";
import type { Page, Request as PwRequest } from "playwright-core";
import { z } from "zod";
import type { StageContext } from "../orchestrator/stages";
import { actionPolicyFor, isDestructiveStep } from "../shared/action-policy";
import { captureFact, factFromReadings, modeForValueType, urlFact, type FactCaptureInput, type FactReadMode } from "./fact-reader";
import { isAllowedPageHost } from "../survey/links";
import { factValuesEqual } from "../shared/fact-values";
import { getsPastSignIn } from "../shared/sign-in-steps";
import { observeCacheKey, type CacheWhere, type ObserveCache } from "./observe-cache";
import { INVENTORY_SCRIPT, parseRawInventory, toPageInventory, type PageInventory } from "../survey/inventory";
import { createInputGenerator, type FieldFacts, type InputGenerator } from "./input-generator";
import { JUDGE_TEXT_MAX_CHARS, createCriterionJudge, type CriterionJudge } from "./judge";
import {
  linkDestination,
  checkElement,
  controlBesideLabel,
  describeElement,
  describeField,
  elementAction,
  fieldValue,
  fillElement,
  exactNamedControl,
  hittableAlternative,
  hittableLabel,
  nearbyControl,
  isHittable,
  reachableNamedControl,
  recordElement,
  requiredEmptyFields,
  selectElementOption,
  type RequiredField,
} from "./recorder";
import { captureEarlyNotificationFact, notificationTexts } from "./early-facts";
import { CANDIDATES, CandidateSchema } from "../survey/interactive";
import { createWayThere, wayThereCandidates, type WayThere } from "./way-there";
import { chooseRouteUrl } from "./route-recovery";
import { SIGN_IN_STATE_SCRIPT, openedSignIn, type SignInState } from "./sign-in-prompt";
import { SITE_ERROR_SCRIPT, siteErrorOf, type PageHeadline } from "./site-error";
import { MAX_REPLANS, createReplanner, type EnteredValue, type Replanner } from "./replanner";
import { captureNamedFact } from "./named-facts";
import { createPageContextRecorder, type PageContext } from "./page-context";
import { CHECKOUT_SECTION_SCRIPT, isCheckoutSection, namedCheckoutSection, savedShippingContinue, waitedCheckoutSection, type CheckoutSection } from "./checkout-section";
import { createStepReviewer, type StepReviewer } from "./step-review";
import { DEFAULT_ASSISTANCE_TIMEOUT_MS, MAX_ASSISTANCE_REQUESTS, type AssistancePort } from "./assistance";

/**
 * Exploration executor (Task 14): runs the confirmed plan's scenarios (V1.1 F9: in order, each from a clean
 * session; see `execute`) through an `ExplorerSession` and records replayable `ExplorationStep`s and
 * `ObservedFact`s.
 *
 * Planned step kind → what runs (and what is recorded):
 *
 * - (start)      The first action navigates to `request.targetUrl` (`session.navigate`, kind
 *                `navigate`). If the first planned step explicitly opens the target URL or generically
 *                opens the site, this navigation *is* that step; a named page must still be visited.
 *                Otherwise the initial navigation is recorded with
 *                `plannedStepId: null` (still on the golden path: the compiler opens the target).
 * - navigate     A URL in the description (absolute `http(s)://…`, or a path `/…` resolved against the
 *                target) → `session.navigate(url)` (kind `navigate`, instruction `Navigate to <url>`).
 *                No URL → like `click` on the described link.
 * - click, submit, login, other, navigate-by-link
 *                `observe(description)` → first element → recorder: ElementRef + role/name/text →
 *                `assertActionAllowed` (instruction + element; the run's
 *                `actionPolicyFor`, D9 amended; a planner `destructive: true` also blocks; with
 *                destructive actions allowed, a destructive element only for a destructive step) → `actOn(element)` with method `click` and no
 *                arguments (deterministic, zero model calls; model-chosen arguments are never
 *                replayed). `other` may keep a non-value method (hover, double click, scroll into
 *                view). Recorded: `observe` + `act`. An element that cannot be clicked (a status, a heading, …)
 *                gets one more lookup for the link or button itself. Nothing to click on the page: the explorer is asked once for
 *                the link or button that leads there, which is clicked (policy-checked) before looking again.
 * - fill         Value from `inputRef` (testData / secret via `ctx.secrets.get` / literal) →
 *                `observe(description)` → policy check → the recorder's deterministic `fill`. An observed link
 *                (the way to the field) is clicked once (policy-checked, recorded `act`) and the field observed
 *                again there; a second link fails the attempt. A secret the model finds no field for goes into
 *                the page's only visible password field (recorded `observe`, no model call), if there is exactly one.
 *                No field at all: the explorer is asked once for the link or button that opens the form, which is
 *                clicked (policy-checked) before the field is looked for again.
 *                Recorded: `observe` + `fill` (with `inputRef`, never the value). The model never
 *                types: no value is ever passed to `act()` / `actOn()`.
 * - select       With `inputRef`: like `fill`, but the recorder selects the option (recorded as kind
 *                `fill`; the compiler tells it apart by the planned step's kind). Without: like `click`.
 * - search       `fill` of the query, then the search's submit control is observed and clicked (an
 *                observe that returns the filled field fails the attempt: clicking it submits
 *                nothing). The fill is golden only when the submit succeeds in the same attempt (its steps are
 *                persisted after the attempt, with their final flags).
 * - capture_checkpoint
 *                First read explicitly named fields and visibility subjects directly from the DOM (including
 *                replayable absence predicates); ambiguous subjects fall back. One `extract` of remaining
 *                FactRequests at that checkpoint (model values) → for each remaining fact
 *                with a DOM read mode, `observe` its element → recorder `captureFact` (DOM_VERIFIED
 *                when the DOM agrees, else MODEL_EXTRACTED). Read mode = `modeForValueType`, except
 *                a boolean is read as `visible` only when a `visible` outcome references that
 *                (key, checkpoint), else it has no DOM read (Ruling R24). The reserved `url` fact
 *                comes first. A located element with nothing to read (no number, empty text) gets one more
 *                lookup for the element that shows the value itself. A value the model read differently from its located
 *                element, where that element shows one (null, or read before the page finished loading, KI-071), is
 *                extracted once more, alone, once the network is quiet (the DOM reading must still equal the answer). Then a
 *                screenshot artifact. Recorded: `extract`, `observe`s, and the
 *                `checkpoint` step the facts point at (`stepId`, `artifactIds`).
 * - wait_for     Bounded poll: up to 3 `observe`s, `pollIntervalMs` apart, within the budget. An element that
 *                never appears does not stop exploration (KI-001: models plan waits for a page "to load", which
 *                names no element): the failed observes are recorded, and the checkpoint facts and later steps
 *                decide. It is the only planned step that does not stop exploration when it fails.
 *
 * Golden path: `onGoldenPath = true` only for the successful execution of a planned step (the
 * `navigate` / `act` / `fill` / `checkpoint` step); observes, extracts, retries and failed attempts
 * are false. A planned step gets at most one retry; if it still fails, the rest of its scenario is planned again from
 * the page (`replan`, at most MAX_REPLANS a scenario), else exploration stops (later checkpoints would describe a flow
 * that did not happen) and the missing facts end INCONCLUSIVE. A click that opens a sign-in prompt the next step does
 * not get past is planned again the same way, to get past it and do the step again (KI-080).
 *
 * Stops: BLOCKED_BY_POLICY (missing secret / test data, destructive action, blocked navigation;
 * the blocked step is recorded and never executed), STEP_LIMIT_REACHED (`maxExplorationSteps` planned
 * steps, of every scenario together; the steps a planned step records do not count, and a planned step past
 * the limit never starts), EXPLORATION_BUDGET_EXHAUSTED
 * (the budget signal; returned, not thrown). Cancel / hard deadline throw the abort reason. Model,
 * contract and storage errors are infrastructure errors and propagate. The session is always closed.
 *
 * Secrets (D7): every persisted row, published event, error text and every string passed to the
 * explorer goes through `ctx.redact` first; values are filled only by our recorder.
 *
 * Exploration cache (V1.1 F8, `deps.cache`): before an `observe`, the lookup of the same instruction on the
 * same page (origin + path) from an earlier run is tried. It is reused only when its selector still
 * resolves to an element whose chosen locator is the one recorded then; the step is recorded as an
 * `observe` with `llm.cacheHit: true` and no tokens, and only while the element still does what it did then (its
 * tag, type, link target and form action; KI-032). A share of hits (`cacheRecheckRate`) asks the explorer again,
 * and the fresh lookup replaces the entry. The action policy checks the element either way. A new
 * lookup is written only once the planned step that used it succeeded, so a failed, blocked or retried
 * attempt never populates the cache. A failing cache is a miss.
 */

/** A number fact that counts listed items: "Number of products listed", "how many search results", "count of items". */
const ITEM_COUNT = /\b(?:number|count|how many|total)\b[^.]{0,60}\b(?:products?|results?|items?|entries|rows|cards|articles|listings?)\b/i;

/** Whether a DOM reading shows something: not absent, null, empty text or an empty list. */
const shows = (value: FactValue | undefined): boolean =>
  value !== undefined && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);

/** The default share of exploration cache hits looked up again (KI-032). */
const CACHE_RECHECK_RATE = 0.1;

/** Persistence ports (Ruling R12), implemented by the worker. Rows arrive validated and redacted. */
export interface ExplorationStore {
  saveStep(step: ExplorationStep): Promise<void>;
  saveFact(fact: ObservedFact): Promise<void>;
  /** Stores a PNG in artifact storage and its row; returns the artifact id. */
  saveScreenshot(input: { png: Buffer; fileName: string; sensitivity: ArtifactSensitivity }): Promise<{ artifactId: string }>;
}

/**
 * Path identity avoids query secrets and repeated refinements for filters/accordion states (KI-089, 2026-11-22).
 * History-API SPA path changes count; hash-only routers share a page. Trailing slashes share a path; case stays significant.
 */
export function pagePath(url: string): string | null {
  try {
    const parsed = new URL(url);
    return /^https?:$/.test(parsed.protocol) ? parsed.pathname.replace(/\/+$/, "") || "/" : null;
  } catch { return null; }
}

/** Deterministic page access (DOM reads, our own fills). The default is the Playwright recorder. */
export interface RecorderPort {
  pointerAction?(page: Page, selector: string, method: "scroll_into_view" | "hover" | "double_click"): Promise<void>;
  /** Named controls read directly from the DOM, including replayable absence checks. */
  captureNamedFact?(page: Page, request: FactRequest, mode: FactReadMode, stepId: string): Promise<ObservedFact | null>;
  describe(page: Page, selector: string): Promise<{ role: string | null; name: string | null; text: string | null }>;
  record(page: Page, selector: string): Promise<ElementRef>;
  /** What the element does (elementAction); used to check a cached lookup (KI-032). Absent: never checked. */
  action?(page: Page, selector: string): Promise<string>;
  fill(page: Page, selector: string, value: string): Promise<void>;
  /** `choose`: the field was a custom dropdown, not a `<select>` (KI-097); nothing or `select`: a native select. */
  select(page: Page, selector: string, value: string): Promise<"select" | "choose" | void>;
  captureFact(page: Page, input: FactCaptureInput): Promise<ObservedFact>;
  /** `before`: the notifications shown before the action (notificationTexts), when they were read (KI-059). */
  captureEarlyFact?(page: Page, request: FactRequest, criteria: readonly AcceptanceCriterion[], stepId: string, before?: readonly string[] | null): Promise<ObservedFact | null>;
  /** The texts of the notifications the page shows now, read before an action whose checkpoint may need them. */
  notificationTexts?(page: Page): Promise<string[]>;
  /** What a field asks for, for a value nobody provided (2026-10-07). Absent: the generator sees only the step. */
  describeField?(page: Page, selector: string): Promise<FieldFacts>;
  /** What a filled field holds now, null when it cannot be read (fieldValue). Absent: typed values are never re-checked. */
  value?(page: Page, selector: string): Promise<string | null>;
  /**
   * The required fields still empty in the form a click submits, and whether the run typed into that form
   * (requiredEmptyFields, KI-062). Absent: a form is submitted as the plan left it.
   */
  requiredEmptyFields?(page: Page, submitSelector: string, typedSelectors: readonly string[]): Promise<{ touched: boolean; fields: RequiredField[] }>;
  /** Checks a checkbox or radio (checkElement, KI-062). */
  check?(page: Page, selector: string): Promise<void>;
  /**
   * The page a link would load (its resolved href), or null when it loads none: not a link, a fragment-only `#…` or a
   * `javascript:` link (often a dialog's opener). Absent: a way there is never checked for reloading the page.
   */
  linkDestination?(page: Page, selector: string): Promise<string | null>;
  /** Whether a click would land on the element (isHittable, R2). Absent: every element is taken as reachable. */
  hittable?(page: Page, selector: string): Promise<boolean>;
  /** For a checkbox or radio input a click cannot land on, its label a click lands on (hittableLabel, KI-094). */
  hittableLabel?(page: Page, selector: string): Promise<string | null>;
  /** The one control next to text a click located (nearbyControl, KI-096). Absent: such a click fails. */
  nearbyControl?(page: Page, selector: string): Promise<string | null>;
  controlBesideLabel?(page: Page, label: string, names?: string[]): Promise<string | null>;
  /** A reachable element the ref's role / test id / label / text candidates match (hittableAlternative, R2). */
  hittableAlternative?(page: Page, ref: ElementRef): Promise<string | null>;
  /** The first reachable element of these roles whose accessible name contains the name (reachableNamedControl, KI-072). */
  namedControl?(page: Page, name: string, roles: readonly string[]): Promise<string | null>;
  /** The one reachable element of these roles whose accessible name is exactly the name (exactNamedControl, 2026-11-19). */
  exactControl?(page: Page, name: string | RegExp, roles: readonly string[]): Promise<string | null>;
}

export const playwrightRecorder: RecorderPort = {
  async pointerAction(page, selector, method) {
    const locator = page.locator(selector);
    if (method === 'scroll_into_view') await locator.scrollIntoViewIfNeeded();
    else if (method === 'hover') await locator.hover();
    else await locator.dblclick();
  },
  captureNamedFact,
  async describe(page, selector) {
    const d = await describeElement(page, selector);
    return { role: d.role, name: d.name, text: d.text };
  },
  record: (page, selector) => recordElement(page, selector),
  action: (page, selector) => elementAction(page, selector),
  fill: (page, selector, value) => fillElement(page, selector, value),
  select: (page, selector, value) => selectElementOption(page, selector, value),
  captureFact: (page, input) => captureFact(page, input),
  captureEarlyFact: captureEarlyNotificationFact,
  notificationTexts: (page) => notificationTexts(page),
  describeField: (page, selector) => describeField(page, selector),
  value: (page, selector) => fieldValue(page, selector),
  requiredEmptyFields: (page, submit, typed) => requiredEmptyFields(page, submit, typed),
  check: (page, selector) => checkElement(page, selector),
  linkDestination: (page, selector) => linkDestination(page, selector),
  hittable: (page, selector) => isHittable(page, selector),
  hittableLabel: (page, selector) => hittableLabel(page, selector),
  nearbyControl: (page, selector) => nearbyControl(page, selector),
  controlBesideLabel,
  hittableAlternative: (page, ref) => hittableAlternative(page, ref),
  namedControl: (page, name, roles) => reachableNamedControl(page, name, roles),
  exactControl: (page, name, roles) => exactNamedControl(page, name, roles),
};

export interface ExplorationInput {
  plan: TestPlan;
  /** URLs in the exact pages/interactions given to the planner (KI-089, 2026-11-22). */
  seenUrls?: string[];
  requirement: NormalizedRequirement;
  /** Started with `signal: budget`, so an operation in flight stops when the budget runs out. */
  session: ExplorerSession;
  /** `ctx.budgetSignal(ctx.budgets.explorationMs)`. */
  budget: AbortSignal;
  /**
   * Phase C: routes Browser Use observed for the requirement (the analysis kept them). When a step's control is not
   * found and no way there is, the executor may open one route page that matches the step, once per step, and look
   * again. Absent or empty: no route recovery.
   */
  discoveryRoutes?: readonly DiscoveryRoute[];
}

/**
 * The Browser Use recovery scout, asked after the replanner and before the user when a step is stuck. `enabled` is the
 * tenant flag (false: no scout, no event); the other async checks happen inside `scout()`.
 */
export interface RecoveryScoutDeps {
  port: RecoveryScoutPort;
  allowanceSeconds: number;
  live: boolean;
  reachable: boolean;
  enabled(): Promise<boolean>;
  quotaOk(): Promise<boolean>;
  model(): Promise<DiscoveryModel | null>;
  /** Scripted prototype. An isolated adviser can select one index from the captured button labels. */
  snapshotScout?(input: { wanted: string; buttons: readonly string[] }, signal: AbortSignal): Promise<number | null>;
}

export interface ExplorationDeps {
  /** Absent or null: a stuck step goes from the replanner straight to the user, as before. */
  recoveryScout?: RecoveryScoutDeps | null;
  logger?: { warn?(obj: object, msg?: string): void };
  store: ExplorationStore;
  assistance?: AssistancePort | null;
  recorder?: RecorderPort;
  /** Makes the values nobody provided (2026-10-07); default `createInputGenerator(ctx.llm)`. */
  inputs?: InputGenerator;
  /**
   * Judges unclear (`semantic`) criteria from what the page shows (2026-10-07); default `createCriterionJudge(ctx.llm)`.
   * Null: nothing is judged (they stay inconclusive).
   */
  judge?: CriterionJudge | null;
  /**
   * Picks the way to a step's control from the page's numbered controls (2026-11-19); default `createWayThere(ctx.llm)`.
   * Null: the explorer is asked in free text instead.
   */
  wayThere?: WayThere | null;
  /**
   * Phase C: asks Browser Use, once per run, for routes to a step whose control is not found and that no stored
   * route fits. Its answer is used exactly like the analysis' routes (policy-checked navigate; Stagehand acts).
   */
  findRoutes?: (goal: string) => Promise<DiscoveryRoute[]>;
  /**
   * Plans the rest of a scenario again when one of its steps still fails (2026-11-19); default `createReplanner(ctx.llm)`.
   * Null: a failed step ends its scenario.
   */
  replanner?: Replanner | null;
  /** Reviews every successful planned action against the actual page (2026-11-21); null disables model review. */
  stepReviewer?: StepReviewer | null;
  /** Delay between `wait_for` polls. */
  pollIntervalMs?: number;
  /** How long a click's own requests may hold the next step (KI-049); default ACTION_REQUESTS_TIMEOUT_MS. */
  actionRequestsTimeoutMs?: number;
  /** How long a click's requests must stay settled before the next step (KI-058); default ACTION_QUIET_MS. */
  actionQuietMs?: number;
  /** How long a click's form submission (a POST, PUT, PATCH or DELETE) may hold the next step; default SUBMIT_REQUESTS_TIMEOUT_MS. */
  submitRequestsTimeoutMs?: number;
  /** Cached element lookups from earlier runs (V1.1 F8); absent: every lookup asks the explorer. */
  cache?: ObserveCache;
  /**
   * The share of cache hits looked up again with `observe` anyway, the fresh lookup replacing the entry once its
   * step succeeds (KI-032): an entry the page or a steered model made wrong does not live for its whole 30 days.
   * Default 0.1; `random` is the test seam.
   */
  cacheRecheckRate?: number;
  random?: () => number;
  /**
   * Starts the next scenario from a clean session (V1.1 F9): cookies and the target origin's storage
   * cleared. Default: the Playwright/CDP implementation (clearBrowserState).
   */
  resetSession?: (page: Page, targetUrl: string) => Promise<void>;
}

/**
 * The default session reset between scenarios: every cookie, and the target origin's storage (local and
 * session storage, IndexedDB, cache storage, service workers) through CDP. The next scenario's first step
 * then loads the target in a fresh document.
 */
export async function clearBrowserState(page: Page, targetUrl: string): Promise<void> {
  await page.context().clearCookies();
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Storage.clearDataForOrigin", { origin: new URL(targetUrl).origin, storageTypes: "all" });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

const MAX_ATTEMPTS = 2; // one retry per planned step
const WAIT_FOR_POLLS = 3;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
/** Roles of elements a click step never targets: they show something, they do nothing when clicked (KI-001). */
const NOT_CLICKABLE = new Set(["status", "heading", "paragraph", "img", "list", "listitem", "note", "alert", "log", "marquee", "timer", "article", "region", "banner", "contentinfo", "main"]);
/** A secret fill's fallback when the model finds no field: the page's only visible password field. */
const PASSWORD_FIELD = 'input[type="password"] >> visible=true';
/**
 * How a list fact reads a message shown in place of its list (KI-001): as the list's only item, as the fact
 * reader reads that message's element (`text_list`), so an empty cart is evidence a "contains" check can FAIL on.
 */
const LIST_IN_PLACE_RULE =
  "For a list (string_list): when the page shows a message in place of the list (e.g. that it is empty), give that message as its only item; null only when neither the list nor such a message is shown.";
/**
 * The checkpoint's planned step goes with its reading (KI-104): the fact says where the value was expected ("read on
 * its product page"), the step says what the test did ("read the name of the 'Áo thun nam' card"). A site that adds
 * the item from its list card has no product page, and the fact's words alone read as "not shown" (null).
 */
const STEP_SAYS_WHERE_RULE =
  "The test plan's step for this reading follows: it says which item or part of the page is meant. When a value's description names a page the test is not on, read the value where the step says.";
const LOAD_SETTLE_TIMEOUT_MS = 10_000;
/**
 * How long a navigation waits, after `load`, for the network to go quiet (2026-10-07): a page that renders its form
 * from scripts still loading can empty a field typed into before then (demoqa's register page empties its first
 * field 1-2.5 s after `load`). A page that never goes quiet (polling, ads) costs this much and is not an error.
 */
const NETWORK_QUIET_TIMEOUT_MS = 3_000;
/**
 * How long the next step waits, after a click, for the fetch / XHR requests the click started (KI-049): a single-page
 * app's Register or Login is a fetch, not a page load, and a navigation started before it is answered cancels it.
 */
const ACTION_REQUESTS_TIMEOUT_MS = 5_000;
/**
 * How long the next step waits for a click's form submission (a request that is not GET / HEAD / OPTIONS): a slow
 * server's Register can take far longer than a read, and the step after it (the success check) would otherwise read
 * the still-submitting form (run_0mww1vvpf1f95f4eb053a2d17: POST /api/auth/register answered after ~25 s).
 */
const SUBMIT_REQUESTS_TIMEOUT_MS = 30_000;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const ACTION_REQUESTS_POLL_MS = 50;
/**
 * How long no request of the click's may be pending before the next step goes (KI-058): a single-page app's link
 * first loads the next page's script, then changes the URL and fetches its data, with a short gap in between.
 */
const ACTION_QUIET_MS = 300;
/** The click's requests that hold the next step: data (fetch / XHR), a route's code (script) and a page load. */
const ACTION_REQUEST_TYPES = new Set(["fetch", "xhr", "script", "document"]);
/** The page's visible text, for the judge (a string: see INVENTORY_SCRIPT on why not a function). */
const VISIBLE_TEXT_SCRIPT = String.raw`(() => String((document.body && document.body.innerText) || "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, ${JUDGE_TEXT_MAX_CHARS}))()`;
/** `other` steps may keep these observed methods (none takes a value); everything else clicks. */
const SAFE_OTHER_METHODS = new Set(["click", "doubleClick", "hover", "scrollIntoView"]);
/** Term matching regardless of what the run allows: what the step and the element are, not what may run. */
const DENY_DESTRUCTIVE: ActionPolicy = { allowDestructive: false };
/** A step performed with a pointer method other than a click (see `act`): never looked up by name alone. */
const POINTER_STEP = /^\s*(?:scroll|hover|double[ -]?click)\b/i;
/** Roles of a field a value is typed into: a click on one submits nothing, Enter in it may (R1). */
const TEXT_FIELD_ROLES = new Set(["textbox", "searchbox", "combobox"]);

const OUTCOME_LABEL: Record<ExplorationStep["outcome"], string> = {
  SUCCESS: "succeeded",
  FAILED: "failed",
  BLOCKED_BY_POLICY: "blocked by policy",
};

/** Ends exploration with a stop reason (internal control flow). */
class Stop {
  constructor(readonly reason: ExplorationStopReason) {}
}

type Attempt = "ok" | "failed" | "final";

interface StepDraft {
  id?: string;
  plannedStepId: string | null;
  kind: ExplorationStep["kind"];
  instruction: string;
  element?: ElementRef | null;
  inputRef?: InputRef | null;
  onGoldenPath?: boolean;
  urlBefore: string;
  outcome: ExplorationStep["outcome"];
  blockReason?: BlockReason | null;
  error?: string | null;
  startedAt: Date;
  artifactIds?: string[];
  llm?: LlmStepUsage | null;
  /** A fill's value that nobody provided (2026-10-07). */
  generatedValue?: string;
  /** How a fill the executor added itself is replayed (KI-062). */
  fillMethod?: ExplorationStep["fillMethod"];
  actMethod?: ExplorationStep["actMethod"];
  /** A `judge` step's judgment (2026-10-07). */
  judgment?: CriterionJudgment;
  /** An `act` whose click opened a sign-in prompt (KI-073). */
  signInPrompt?: boolean;
  /** A `checkpoint` taken on a server error page: its error heading (KI-074). */
  siteError?: string;
  /** A navigate to a page on a Browser Use route (Phase C route recovery). */
  discoveryRoute?: boolean;
}

/**
 * What the scout may know of a value typed into this field. Only a field read as an input (not a password one), select or
 * textarea is `safe`: typing into any other element (a label, a span in one) can land in a password input. A dropdown's
 * option is chosen, not typed, so its element can be anything. `unknown` is treated as a password.
 */
function scoutField(facts: FieldFacts | null, how: "fill" | "select"): "safe" | "password" | "unknown" {
  if (!facts) return "unknown";
  if ([facts.type, facts.name, facts.label, facts.placeholder, facts.autocomplete].some((field) => field && isPasswordLike(field))) return "password";
  return how === "select" || ["input", "select", "textarea"].includes(facts.tag) ? "safe" : "unknown";
}

/** From this length a withheld value also counts inside a longer text; a shorter one is too likely part of something else. */
const LONG_VALUE = 8;

/**
 * A letter or digit that continues a word. Not one of a script that puts no space between a value and the words (or
 * particles) around it: there a value typed into a password field would never stand alone.
 */
const IN_WORD = String.raw`(?![\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}])[\p{L}\p{M}\p{N}]`;

/** The decoded path segments and query entries of a page address. */
function addressParts(url: string): string[] {
  if (!URL.canParse(url)) return [];
  const { pathname, searchParams } = new URL(url);
  const segments = pathname.split("/").map((segment) => {
    try { return decodeURIComponent(segment); } catch { return segment; }
  });
  return [...segments, ...searchParams.keys(), ...searchParams.values()];
}

/** What the generator is told about a field the recorder cannot describe. */
const NO_FIELD_FACTS: FieldFacts = { tag: "input", type: null, name: null, label: null, placeholder: null, autocomplete: null, maxLength: null, min: null, max: null, pattern: null, options: [] };

interface Located {
  element: ObservedElement;
  ref: ElementRef;
  info: { role: string | null; name: string | null; text: string | null };
}

/** A value our recorder typed since the last click or navigation, re-checked before the next click. */
interface Typed {
  step: PlannedStep;
  located: Located;
  value: string;
  generatedValue?: string;
}

export function newStepId(): string {
  return `step_${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
}

const firstLine = (err: unknown): string => {
  const msg = err instanceof Error ? err.message : String(err);
  return (msg.split("\n")[0] ?? "").slice(0, 500);
};

const TRAILING_PUNCTUATION = /[.,;:!?)\]'"]+$/;

/** The URL a navigate step names: absolute http(s), or a path resolved against the target. Null if none. */
export function urlInDescription(description: string, targetUrl: string): string | null {
  const absolute = /\bhttps?:\/\/[^\s"'<>`]+/i.exec(description)?.[0];
  const relative = absolute ? undefined : /(?:^|\s)(\/[^\s"'<>`]*)/.exec(description)?.[1];
  const raw = (absolute ?? relative)?.replace(TRAILING_PUNCTUATION, "");
  if (!raw) return null;
  try {
    return new URL(raw, targetUrl).href;
  } catch {
    return null;
  }
}

/** Opening the target cannot also satisfy a request to visit a different, named page. */
function opensTargetPage(description: string, targetUrl: string): boolean {
  const url = urlInDescription(description, targetUrl);
  if (url !== null) return sameUrl(url, targetUrl);
  const text = description.replace(/\s+/g, " ").trim();
  if (/^(?:open|navigate(?: to)?|go to|visit|load)(?: (?:the )?(?:(?:target|initial|starting) )?(?:url|page|site|website|shop|store))?[.!]?$/i.test(text)) return true;
  // A home-page instruction is only satisfied by opening a root URL, not an arbitrary deep link.
  return new URL(targetUrl).pathname === "/"
    && /^(?:open|navigate to|go to|visit|load) (?:the )?(?:(?:shop|store|site|website|main)(?:'s)? )?(?:home ?page|landing page)[.!]?$/i.test(text);
}

/** A field that repeats another one ("Repeat password", "Confirm email"): it gets the value typed into that one (KI-062). */
const CONFIRM_FIELD = /\b(confirm|confirmation|repeat|re-?enter|retype|verify|again)\b/i;

/** A field's name as the page shows it, without the required marker: its label, else its placeholder or name. */
const fieldName = (f: FieldFacts): string => (f.label ?? f.placeholder ?? f.name ?? "").replace(/\*/g, "").replace(/\s+/g, " ").trim().slice(0, 100) || "field";

/** A test data key for a field name, comparable with the run's keys: "First name *" and "firstName" → first_name. */
const dataKey = (text: string): string =>
  keyWords(text)
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60) || "field";

/** Whether two URLs name the same document: the fragment, which loads nothing, is ignored. */
const sameDocument = (a: string, b: string): boolean => {
  try {
    const [x, y] = [new URL(a), new URL(b)];
    x.hash = "";
    y.hash = "";
    return x.href === y.href;
  } catch {
    return false;
  }
};

const sameUrl = (a: string, b: string): boolean => {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
};

/** Lower case, punctuation as spaces, whitespace collapsed: for comparing a control's name with a step's. */
const normalizeName = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}]+/gu, " ").replace(/\s+/g, " ").trim();
const CONTROL_COUNT = /^(.+\S)\s+\d+\s*\/\s*\d+$/u;

/** The roles a control word names; the words that name no one role (icon, menu, option, control) mean a button or a link. */
const CONTROL_ROLES: Record<string, readonly string[]> = {
  button: ["button"],
  link: ["link"],
  tab: ["tab"],
  checkbox: ["checkbox"],
  toggle: ["switch", "button", "checkbox"],
};
const ANY_CONTROL: readonly string[] = ["button", "link"];
/** What a link or button is for, after its label: "the Galaxy S27 product link" names "Galaxy S27". */
const GENERIC_NOUNS = new Set(["product", "item", "page", "card", "entry", "row", "tile", "category", "section", "list", "option"]);
/** Words before a control word that are not its name ("Click the button", "Click this link", "the first button"). */
const NOT_A_NAME = /^(?:the|a|an|this|that|its|their|first|second|third|last|next|previous|same|other|submit|primary|main)$/i;

/**
 * The control a click step names (KI-072), with the roles it can have: a quoted name, with the control word after it
 * when there is one ("Click 'Add to cart'", "Click the 'Grills' link"), else an unquoted name before a control word
 * ("Click the Add to wishlist button for the product"). Null when the step names no control: "Open the cart",
 * "Submit the login form", or quotes only where it happens: "Click Add to cart on the 'Pixel 11' page".
 */
export function namedControl(description: string): { name: string; roles: readonly string[] } | null {
  const roleAfter = (rest: string) => {
    const word = /^\s*(\p{L}+)/u.exec(rest)?.[1]?.toLowerCase();
    return word && CONTROL_WORDS.has(word) ? (CONTROL_ROLES[word] ?? ANY_CONTROL) : ANY_CONTROL;
  };
  const quoted = /(?:^|[\s(])['"‘“]([^'"‘’“”]{2,80})['"’”]/u.exec(description);
  // A quoted name the step only acts near ("Click Add to cart on the 'Pixel 11' page") names no control (review finding).
  if (quoted && clicksQuoted(description, quoted[1]!.trim())) return { name: quoted[1]!.trim(), roles: roleAfter(description.slice(quoted.index + quoted[0].length)) };
  const plain = /\b(?:click|press|tap|hit|select|choose|use)\s+(?:on\s+)?(?:the\s+|a\s+|an\s+)?((?:[\p{L}\p{N}&+-]+\s+){0,5}?[\p{L}\p{N}&+-]+)\s+(button|link|tab|icon|checkbox|toggle)\b/iu.exec(description);
  if (!plain) return null;
  // Unquoted, only a label as the page writes it (capitalized, or a number): "the red button" names no control.
  const words = plain[1]!.trim().split(/\s+/);
  while (words.length > 1 && GENERIC_NOUNS.has(words.at(-1)!.toLowerCase())) words.pop();
  const name = words.join(" ");
  if (NOT_A_NAME.test(name) || !/^[\p{Lu}\p{N}]/u.test(name)) return null;
  const word = plain[2]!.toLowerCase();
  return { name, roles: CONTROL_ROLES[word] ?? ANY_CONTROL };
}

/** The roles of a field a fill or select types into or chooses in. */
const FIELD_ROLES = ["textbox", "combobox", "searchbox", "spinbutton", "listbox"] as const;

/**
 * The label a fill step quotes for its field: the one quoted name followed by "field", "box", "input", "dropdown" and
 * the like ("Fill the 'First name' field", "Select the option in the 'Country' dropdown"). Null when there is none, or
 * more than one: a quoted value ("Type 'John' into the 'First name' field") is not the label (KI-102).
 */
export function fieldLabel(description: string): string | null {
  const labels = [...description.matchAll(/(?:^|[\s(])['"‘“]([^'"‘’“”]{1,60})['"’”]\s+(?:text\s+|input\s+|drop-?down\s+)?(?:field|box|input|dropdown|drop-down|select|textbox|textarea|combo\s?box|list)\b/giu)]
    .map((m) => m[1]!.trim()).filter((label) => label !== "");
  return labels.length === 1 ? labels[0]! : null;
}

/** The names a step's description quotes: 'Grills', "New User", ‘Sign in’ (R3). */
export function quotedNames(description: string): string[] {
  const names: string[] = [];
  for (const m of description.matchAll(/(?:^|[\s(])['"‘“]([^'"‘’“”]{1,80})['"’”]/g)) {
    const name = m[1]!.trim();
    if (name !== "") names.push(name);
  }
  return names;
}

const unquoteLabel = (label: string) => label.trim().replace(/^['"‘“]|['"’”]$/g, "");

function scopedAction(description: string): { name: string; label: string } | null {
  const pair = /^(?:click|press|tap|hit|select|choose|use)\s+(?:the\s+)?(.+?)\s+(?:for|next to|beside)\s+(.+?)\.?$/iu.exec(description.trim());
  if (!pair) return null;
  const name = unquoteLabel(pair[1]!.replace(/\s+(?:button|link|icon|option|control)$/iu, ""));
  const label = /^['"‘“]([^'"‘’“”]+)['"’”]/u.exec(pair[2]!)?.[1]?.trim() ?? unquoteLabel(pair[2]!);
  return name && label && label.length <= 180 ? { name, label } : null;
}

function expandableSection(description: string): string | null {
  const action = /^expand\s+(?:the\s+)?(.+)$/iu.exec(description)
    ?? /^click\s+(?:the\s+)?(.+?)\s+to\s+expand\b/iu.exec(description);
  if (!action || !/\bsection\b/iu.test(action[1]!)) return null;
  const named = quotedNames(action[1]!)[0];
  if (named) return named;
  const section = action[1]!.replace(/\s+by\s+clicking\b.*$/iu, "");
  const prefixed = /^(?:\p{L}+\s+){0,3}section\s+(?!header\b)(.+)$/iu.exec(section);
  return (prefixed?.[1] ?? section.replace(/\s+(?:modification\s+)?section(?:\s+header)?$/iu, "")).trim();
}

/**
 * Whether the step acts on the quoted name itself: right after its verb ("Click 'New User'") or before a control word
 * ("the 'Grills' link"), not as the place it happens ("on the 'Pixel 11' page").
 */
function clicksQuoted(description: string, name: string): boolean {
  const quoted = `['"‘“]${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}['"’”]`;
  return (
    new RegExp(`\\b(?:click|press|tap|hit|select|choose|open|use)\\s+(?:on\\s+)?(?:the\\s+|a\\s+|an\\s+)?${quoted}`, "iu").test(description) ||
    new RegExp(`${quoted}\\s+(?:button|link|tab|icon|menu|option|checkbox|toggle|control)\\b`, "iu").test(description)
  );
}

/** Words that make the name before them the control a step clicks ("the New User button"). */
const CONTROL_WORDS = new Set(["button", "link", "tab", "icon", "menu", "option", "checkbox", "toggle", "control"]);

/**
 * Whether a step's description names this control as the one it clicks (KI-050): the element's name in quotes
 * ("Click 'New User'"), or followed by a control word ("Click the New User button"); any case. A name that only
 * describes something else is not: "Submit the login form" does not name the Login link, nor "Click the New User
 * button on the Login page" the Login page.
 */
function namesControl(description: string, name: string | null): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const phrase = norm(name ?? "");
  if (phrase.length < 2) return false;
  // The step names a longer control ("the Add to wishlist button"): a "wishlist" link inside that name is not it (KI-072).
  const named = namedControl(description);
  if (named && normalizeName(named.name) !== normalizeName(phrase)) return false;
  const quoted = [...description.matchAll(/["'‘“]([^"'’”]+)["'’”]/g)].map((m) => norm(m[1]!));
  if (quoted.includes(phrase)) return true;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const plain = norm(description.replace(/["'‘’“”]/g, " "));
  for (const m of plain.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${escaped} (\\S+)`, "gu"))) {
    if (CONTROL_WORDS.has(m[1]!)) return true;
  }
  return false;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Errors that end the run as ERRORED (or CANCELLED) instead of failing one step. */
/** Words that name no action of their own: "Click the Confirm order button" is the action "confirm order". */
const FILLER_WORDS = new Set(["click", "press", "tap", "select", "the", "a", "an", "on", "in", "of", "to", "for", "at", "button", "link", "page"]);

/**
 * Whether two step descriptions name the same action, however reworded: half the shorter one's action words shared
 * (KI-084). Measured on the shorter, so "Click the Confirm button" is still "Click the Confirm button on the Confirm
 * order page to place the order" (KI-086, 2026-11-22).
 */
function sameAction(a: string, b: string): boolean {
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => !FILLER_WORDS.has(w)) ?? []);
  const [x, y] = [words(a), words(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared > 0 && shared * 2 >= Math.min(x.size, y.size);
}

function isFatal(err: unknown): boolean {
  if (err instanceof CancelledError) return true;
  if (err instanceof EngineError) return !(err instanceof BrowserProviderError);
  return (err as { name?: unknown } | null)?.name === "StorageError";
}

function valueSchema(valueType: FactRequest["valueType"]): z.ZodType<FactValue> {
  switch (valueType) {
    case "number":
      return z.number().nullable();
    case "string":
      return z.string().nullable();
    case "boolean":
      return z.boolean().nullable();
    case "string_list":
      return z.array(z.string()).nullable();
  }
}

class ExplorationRun {
  private readonly steps: ExplorationStep[] = [];
  private readonly facts: ObservedFact[] = [];
  /** Steps of an execution in progress whose golden flag depends on its outcome (see `asOneExecution`). */
  private held: ExplorationStep[] | null = null;
  /** The scenario being explored (V1.1 F9); recorded on each step when the plan has several. */
  private scenarioId = "SC-1";
  private readonly multiScenario: boolean;
  /** New lookups of the planned step in progress, written to the cache only if it succeeds. */
  private cacheWrites: { key: string; where: CacheWhere; entry: CachedElement }[] = [];
  private readonly session: ExplorerSession;
  private readonly recorder: RecorderPort;
  private readonly policy: ActionPolicy;
  /** Screenshots are never secret-bearing: a run's secrets are no longer redacted (2026-10-07). */
  private readonly sensitivity: ArtifactSensitivity = "STANDARD";
  private readonly max: number;
  /** Planned steps started, of every scenario: what `max` limits. */
  private plannedCount = 0;
  private assistanceCount = 0;
  /** Scenarios that had their scout, and the scouts started this run (the scout's own limits). */
  private readonly scouted = new Set<string>();
  // A reset clears browser state. It cannot establish whether a changed server-side account is shared.
  private scoutMayHaveChangedSite = false;
  private runScouts = 0;
  /** Only with a scout configured: the fill steps that typed into a `safe` field (`scoutField`), and the values typed into any other (true: a password input). */
  private readonly safeFills = new Set<string>();
  private readonly withheld = new Map<string, boolean>();
  private readonly visibleFacts: Set<string>;
  private readonly inputs: InputGenerator;
  /**
   * Values generated for this run, by key: made once, reused by every later fill of the key in any scenario, whether it
   * references it as test data or as a secret nobody saved (2026-11-26: a registration's `testData:password` and the
   * login's `secret:password` type one password).
   */
  private readonly generated = new Map<string, string>();
  /** Values typed since the last click or navigation (2026-10-07). */
  private typed: Typed[] = [];
  private readonly judge: CriterionJudge | null;
  private readonly wayThere: WayThere | null;
  /** Planned steps that already tried a Browser Use route (Phase C): one route page per step at most. */
  private readonly routeTried = new Set<string>();
  private readonly wayTried = new Map<string, Set<string>>();
  /** Routes Browser Use found during this exploration (one live request per run). */
  private liveRoutes: DiscoveryRoute[] = [];
  private liveRoutesAsked = false;
  private readonly replanner: Replanner | null;
  private readonly stepReviewer: StepReviewer | null;
  private readonly pageContext: ReturnType<typeof createPageContextRecorder>;
  private lastViewport: Buffer | null = null;
  /** Delay persistence until the action has its review; rows remain immutable once announced (2026-11-21). */
  private pendingReview: ExplorationStep[] | null = null;
  /** Each replanned scenario's steps as exploration ran them (2026-11-19). */
  private readonly revised = new Map<string, PlannedStep[]>();
  /** Whether the last explorer lookup failed by timing out (KI-102). */
  private locateTimedOut = false;
  private readonly earlyCheckpoints = new Map<string, { stepId: string; facts: Map<string, ObservedFact>; artifacts: string[] | null }>();

  constructor(
    private readonly ctx: StageContext,
    private readonly input: ExplorationInput,
    private readonly deps: ExplorationDeps,
  ) {
    const { request } = ctx;
    this.session = input.session;
    this.recorder = deps.recorder ?? playwrightRecorder;
    this.inputs = deps.inputs ?? createInputGenerator(ctx.llm);
    this.judge = deps.judge !== undefined ? deps.judge : createCriterionJudge(ctx.llm);
    this.wayThere = deps.wayThere !== undefined ? deps.wayThere : createWayThere(ctx.llm);
    this.replanner = deps.replanner !== undefined ? deps.replanner : createReplanner(ctx.llm);
    this.stepReviewer = deps.stepReviewer !== undefined ? deps.stepReviewer : createStepReviewer(ctx.llm);
    this.pageContext = createPageContextRecorder(this.page, ctx.redact);
    this.policy = actionPolicyFor(request);
    this.max = request.options.maxExplorationSteps;
    this.multiScenario = input.plan.scenarios.length > 1;
    this.visibleFacts = new Set(
      input.requirement.criteria.flatMap((c) =>
        c.expectedOutcome.kind === "visible" ? [`${c.expectedOutcome.fact.key}@${c.expectedOutcome.fact.checkpoint}`] : [],
      ),
    );
  }

  private get page(): Page {
    return this.session.page;
  }

  private url(): string {
    try {
      return this.page.url();
    } catch {
      return "about:blank";
    }
  }

  /**
   * The plan's scenarios in order (V1.1 F9). A failed or blocked step ends its own scenario; the step
   * limit and the budget end exploration (later scenarios get the same stop reason, unexplored). Every
   * scenario after the first starts from a clean session. `stopReason` is the first scenario's that did not
   * complete (COMPLETED when all did); `scenarioStops` gives each one's, when there are several.
   */
  async execute(): Promise<ExplorationOutcome> {
    try { return await this.executeScenarios(); } finally {
      try { await this.flushReview(); } finally { this.pageContext.dispose(); }
    }
  }

  private async executeScenarios(): Promise<ExplorationOutcome> {
    const scenarios = this.input.plan.scenarios;
    const stops: Record<string, ExplorationStopReason> = {};
    let exhausted: ExplorationStopReason | null = null;
    for (const [i, scenario] of scenarios.entries()) {
      this.scenarioId = scenario.id;
      if (exhausted) {
        stops[scenario.id] = exhausted;
        continue;
      }
      try {
        if (i > 0) await this.resetSession();
        await this.exploreScenario(scenario);
        stops[scenario.id] = "COMPLETED";
      } catch (err) {
        if (!(err instanceof Stop)) {
          if (this.ctx.signal.aborted) throw this.ctx.signal.reason;
          throw err;
        }
        stops[scenario.id] = err.reason;
        if (err.reason === "STEP_LIMIT_REACHED" || err.reason === "EXPLORATION_BUDGET_EXHAUSTED") exhausted = err.reason;
      }
    }
    const stopReason = scenarios.map((s) => stops[s.id]!).find((r) => r !== "COMPLETED") ?? "COMPLETED";
    const revisedPlan = this.revised.size > 0
      ? TestPlanSchema.parse({ ...this.input.plan, scenarios: scenarios.map((s) => ({ ...s, steps: this.revised.get(s.id) ?? s.steps })) })
      : undefined;
    return {
      steps: [...this.steps],
      facts: [...this.facts],
      stopReason,
      ...(this.multiScenario ? { scenarioStops: stops } : {}),
      ...(revisedPlan ? { revisedPlan } : {}),
    };
  }

  /**
   * One scenario: its first action opens the target URL (see the header), then its planned steps. Its unclear
   * criteria are judged after the last step that names them (where the planner says their subject is visible), the
   * others once its last step is done (2026-10-07).
   */
  private async exploreScenario(scenario: TestScenario): Promise<void> {
    this.earlyCheckpoints.clear();
    // The scenario's steps; a replan replaces those after a failed one (2026-11-19).
    const planned = [...scenario.steps];
    const targetUrl = this.ctx.request.targetUrl;
    const first = planned[0];
    const opensTarget = first?.kind === "navigate" && opensTargetPage(first.description, targetUrl);
    let judgeAfter = this.judgeSchedule(scenario);
    let replans = 0;
    const seenPaths = new Set((this.input.seenUrls ?? []).map(pagePath));
    const refinedPaths = new Set<string>();
    // Per URL path, not per accordion state; queries and hashes do not distinguish pages (KI-089, 2026-11-22).
    const refineArrival = async (at: number): Promise<boolean> => {
      const path = pagePath(this.url());
      if (this.input.seenUrls === undefined || !this.replanner || !path || seenPaths.has(path) || refinedPaths.has(path) || refinedPaths.size >= 3) return false;
      if (planned.slice(at + 1).every(({ kind }) => kind === "capture_checkpoint" || kind === "wait_for")) return false;
      refinedPaths.add(path);
      const steps = await this.replan(scenario, planned, at + 1, false, { arrived: true });
      if (!steps) return false;
      planned.splice(at + 1, planned.length, ...steps);
      this.revised.set(scenario.id, [...planned]);
      judgeAfter = this.judgeSchedule({ ...scenario, steps: planned });
      return true;
    };

    await this.ctx.boundary();
    if (opensTarget) this.startPlanned();
    if (opensTarget && this.stepReviewer) this.pendingReview = [];
    try {
      await this.withRetry(() => this.navigate(targetUrl, opensTarget ? first : null));
    } catch (err) { await this.flushReview(); throw err; }
    if (opensTarget) {
      const review = await this.reviewAction(first, [], planned.slice(1));
      await this.flushReview();
      const refined = await refineArrival(0);
      if (!refined && review?.verdict === "off_track" && replans < MAX_REPLANS) {
        const steps = await this.replan(scenario, planned, 0, false, { observation: review.observation, page: review.page });
        if (steps) { replans++; planned.splice(1, planned.length, ...steps); this.revised.set(scenario.id, [...planned]); judgeAfter = this.judgeSchedule({ ...scenario, steps: planned }); }
      }
      await this.judgeCriteria(first, judgeAfter.get(first.id) ?? []);
    }
    for (let i = opensTarget ? 1 : 0; i < planned.length; i++) {
      await this.ctx.boundary();
      const shippingContinue = savedShippingContinue(planned, i);
      if (shippingContinue !== null && await this.canUseSavedShippingAddress(planned.slice(i, shippingContinue))) {
        const next = planned[shippingContinue]!;
        const setup = planned.splice(i, shippingContinue - i);
        planned[i] = { ...next, criterionIds: [...new Set([...setup.flatMap((step) => step.criterionIds), ...next.criterionIds])] };
        this.revised.set(scenario.id, [...planned]);
        judgeAfter = this.judgeSchedule({ ...scenario, steps: planned });
        await this.ctx.publish({
          type: "plan.revised",
          message: "Shipping Address already has a saved selection. Continue from the current section.",
          payload: { scenarioId: scenario.id, afterStepId: planned[i - 1]?.id ?? next.id, stepCount: planned.length - i },
        });
      }
      let step = planned[i]!;
      this.startPlanned();
      // Every reading the coming checkpoint asks for was taken as its notification appeared (KI-102): a wait for that
      // notification can only fail now that it has gone (demowebshop hides its banner after 3.5 s).
      if (step.kind === "wait_for" && this.checkpointCaptured(planned.slice(i + 1).find((s) => s.kind !== "wait_for"))) {
        await this.judgeCriteria(step, judgeAfter.get(step.id) ?? []);
        continue;
      }
      // A model-backed wait may outlast a toast. Capture the next checkpoint's notifications as
      // soon as its preceding action succeeds, provided no other action intervenes.
      const next = step.kind !== "wait_for" && step.kind !== "capture_checkpoint"
        ? planned.slice(planned.indexOf(step) + 1).find((s) => s.kind !== "wait_for")
        : undefined;
      // What the page shows before the action, so a notification it brings up can be told apart (KI-059).
      const before = next?.kind === "capture_checkpoint" ? await this.notificationBaseline() : null;
      const revise = (steps: PlannedStep[], guided = false) => {
        if (!guided) replans++;
        planned.splice(i + 1, planned.length, ...steps);
        this.revised.set(scenario.id, [...planned]);
        judgeAfter = this.judgeSchedule({ ...scenario, steps: planned });
      };
      const previousPath = pagePath(this.url());
      let review: Awaited<ReturnType<ExplorationRun["reviewAction"]>> = null;
      try {
        if (this.stepReviewer && step.kind !== "wait_for" && step.kind !== "capture_checkpoint") this.pendingReview = [];
        try {
          await this.executePlanned(step);
          // Before the step review's model call: a notification may be gone within seconds (KI-102).
          if (next?.kind === "capture_checkpoint") await this.captureEarly(next, before);
          review = await this.reviewAction(step, planned.slice(0, i), planned.slice(i + 1));
        } finally { await this.flushReview(); }
      } catch (err) {
        if (!(err instanceof Stop) || err.reason !== "COMPLETED") throw err;
        const automatic = replans < MAX_REPLANS ? await this.replan(scenario, planned, i) : null;
        const scoutedSteps = automatic ?? await this.scout(scenario, planned, i);
        if (scoutedSteps && !Array.isArray(scoutedSteps)) {
          step = planned[i] = scoutedSteps;
          this.revised.set(scenario.id, [...planned]);
          try { review = await this.reviewAction(step, planned.slice(0, i), planned.slice(i + 1)); }
          finally { await this.flushReview(); }
        } else {
          const steps = scoutedSteps ?? await this.askForHelp(scenario, planned, i);
          if (!steps) throw err;
          revise(steps, automatic === null);
          continue;
        }
      }
      if (pagePath(this.url()) !== previousPath && await refineArrival(i)) {
        await this.judgeCriteria(step, judgeAfter.get(step.id) ?? []);
        continue;
      }
      if (review?.verdict === "off_track" && replans < MAX_REPLANS) {
        const steps = await this.replan(scenario, planned, i, false, { observation: review.observation, page: review.page });
        if (steps) { revise(steps); continue; }
      }
      // Its click opened a sign-in prompt the next step does not get past: the way past it, then the step again (KI-080).
      const after = planned[i + 1];
      if (replans < MAX_REPLANS && this.promptedSignIn(step) && !(after && getsPastSignIn(after.description))) {
        const steps = await this.replan(scenario, planned, i, true);
        if (steps) {
          revise(steps);
          continue;
        }
      }
      // A step the scout replaced did not pass through the capture above.
      if (next?.kind === "capture_checkpoint" && !this.earlyCheckpoints.has(next.id)) await this.captureEarly(next, before);
      await this.judgeCriteria(step, judgeAfter.get(step.id) ?? []);
    }
    await this.judgeCriteria(null, judgeAfter.get(null) ?? []);
  }

  private async checkoutSection(): Promise<CheckoutSection | null> {
    try {
      const section = await this.page.evaluate(CHECKOUT_SECTION_SCRIPT) as CheckoutSection | null;
      return isCheckoutSection(section) ? section : null;
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  private async canUseSavedShippingAddress(setup: PlannedStep[]): Promise<boolean> {
    const { originalText, criteria } = this.input.requirement;
    const genericAddressStep = /^\s*(?:[-*]\s*|\d+[.)]\s+)?(?:fill(?: in| out)?|complete) (?:the )?(?:shipping|billing) address (?:section|form|step|panel)\.?\s*$/i;
    const addressRequirement = /\b(?:address|street|postcode|postal code|zip code|store pickup)\b/i;
    if ([...originalText.split(/\r?\n/), ...criteria.map((criterion) => criterion.statement)]
      .some((text) => addressRequirement.test(text) && !genericAddressStep.test(text))) return false;
    const section = await this.checkoutSection();
    if (section?.name !== "shipping address" || !section.savedAddress) return false;
    const supplied = setup.flatMap((step) => step.inputRef && Object.hasOwn(this.ctx.request.testData, step.inputRef.key) ? [step.inputRef.key] : []);
    if (supplied.length === 0) return true;
    const label = ` ${normalizeName(section.savedAddress)} `;
    const matchesLabel = (key: string) => {
      const value = normalizeName(String(this.ctx.request.testData[key] ?? ""));
      return value !== "" && label.includes(` ${value} `);
    };
    // The shipping selector displays the postal address; contact fields can be reused only after the same inputs were entered.
    const street = Object.keys(this.ctx.request.testData).find((key) => /^(?:address|address_line_?1|street|street_address)$/.test(dataKey(key)));
    return street !== undefined && matchesLabel(street) && supplied.every((key) => matchesLabel(key) ||
      (/^(?:email|phone|fax)/.test(dataKey(key)) && this.steps.some((step) => step.scenarioId === (this.multiScenario ? this.scenarioId : undefined) &&
        step.kind === "fill" && step.onGoldenPath && step.inputRef?.source === "testData" && step.inputRef.key === key)));
  }

  /** No checkpoint shortcut: a URL change can still land on an error page, and a fill can reveal validation. */
  private async reviewAction(step: PlannedStep, done: PlannedStep[], remaining: PlannedStep[]) {
    if (!this.stepReviewer || step.kind === "wait_for" || step.kind === "capture_checkpoint") return null;
    await this.reserve();
    try {
      const page = await this.pageContext.capture(this.lastViewport, this.input.budget);
      await this.reserve();
      const review = await this.stepReviewer.review({
        requirement: this.input.requirement.originalText, done, step, remaining, page,
        runId: this.ctx.runId, signal: this.input.budget, deadlineAt: this.ctx.deadlineAt, redact: this.ctx.redact,
      });
      await this.reserve();
      const recorded = this.steps.findLast((s) => s.plannedStepId === step.id && s.onGoldenPath);
      if (recorded) {
        recorded.review = ExplorationStepSchema.shape.review.parse(this.ctx.redact(review));
      }
      return { ...review, page };
    } catch (err) { this.rethrowIfFatal(err); return null; }
  }

  private async flushReview(): Promise<void> {
    const pending = this.pendingReview;
    this.pendingReview = null;
    for (const step of pending ?? []) await this.persistStep(step);
  }

  /**
   * Every credential value this run knows, longest first: the run's secrets, and the values generated for a secret
   * reference (the redactor is key-based and no longer masks secret values in strings).
   */
  private secretValues(): string[] {
    const values = new Set<string>();
    for (const name of this.ctx.secrets.names) {
      const value = this.ctx.secrets.get(name);
      if (value) values.add(value);
    }
    for (const key of this.secretKeys()) {
      const value = this.generated.get(key);
      if (value) values.add(value);
    }
    for (const step of this.steps) {
      if (step.inputRef?.source === "secret" && step.generatedValue) values.add(step.generatedValue);
    }
    return [...values].sort((a, b) => b.length - a.length);
  }

  /** The scout's own checks fail soft: only cancellation and the end of the exploration budget stop the run. */
  private rethrowCancelOrBudget(err: unknown): void {
    if (this.ctx.signal.aborted) throw this.ctx.signal.reason;
    if (err instanceof CancelledError) throw err;
    if (this.input.budget.aborted) throw new Stop("EXPLORATION_BUDGET_EXHAUSTED");
  }

  /** Strips every credential value from free text, before any truncation could cut one in half. */
  private stripSecrets(text: string): string {
    let out = text;
    for (const value of this.secretValues()) out = out.split(value).join("[REDACTED]");
    return out;
  }

  /**
   * `stripSecrets` for text the scout gets or wrote: also without the withheld values (the requirement and the steps can
   * spell them out). Short withheld values match as whole words. `keep` lists withheld values to leave in.
   */
  private stripForScout(text: string, keep: ReadonlySet<string> = new Set()): string {
    const secrets = new Set(this.secretValues());
    let out = text;
    for (const value of [...new Set([...secrets, ...[...this.withheld.keys()].filter((v) => !keep.has(v))])].sort((a, b) => b.length - a.length)) {
      const body = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = secrets.has(value) || value.length >= LONG_VALUE
        ? out.split(value).join("[REDACTED]")
        : out.replace(new RegExp(`(?<!${IN_WORD})${body}(?!${IN_WORD})`, "gu"), "[REDACTED]");
    }
    return out;
  }

  /** Whether a page address carries a saved secret or a withheld value (a form sent by GET puts what was typed there). */
  private addressLeaks(url: string): boolean {
    const parts = addressParts(url);
    const carries = (value: string, alone: boolean): boolean => parts.some((part) => (alone && part === value) || (value.length >= LONG_VALUE && part.includes(value)));
    return this.secretValues().some((value) => parts.some((part) => part.includes(value))) ||
      [...this.withheld].some(([value, password]) => carries(value, password));
  }

  /** Called after a value was typed, with the field as it was read before: marks the fill safe, or withholds its value. */
  private async noteTyped(stepId: string, selector: string, value: string, before: FieldFacts | null, how: "fill" | "select"): Promise<void> {
    let field = scoutField(before, how);
    // A text input can turn into a password one when it gets the focus. Gone from the page: the first reading stands.
    if (field === "safe" && how === "fill") {
      const now = (await this.recorder.describeField?.(this.page, selector).catch(() => null)) ?? null;
      if (scoutField(now, how) === "password") field = "password";
    }
    if (field === "safe") this.safeFills.add(stepId);
    else this.withhold(value, field);
  }

  private withhold(value: string, field: ReturnType<typeof scoutField>): void {
    if (field !== "safe" && value.trim()) this.withheld.set(value, field === "password" || this.withheld.get(value) === true);
  }

  /** The keys any scenario's steps or plans reference as a secret: such a key never crosses as a value, in any scenario. */
  private secretKeys(): Set<string> {
    const keys = new Set<string>();
    const add = (s: { inputRef?: InputRef | null }) => { if (s.inputRef?.source === "secret") keys.add(s.inputRef.key); };
    this.steps.forEach(add);
    this.input.plan.scenarios.forEach((sc) => sc.steps.forEach(add));
    this.revised.forEach((steps) => steps.forEach(add));
    return keys;
  }

  /**
   * After the replanner gave up and before the user is asked: a Browser Use scout looks for a way past the stuck step on
   * the live page (Task 6). Null when there is no scout, it may not run, found nothing, or its route could not be planned.
   * The scout counts against the run deadline and the exploration budget. `startUrl`, `session` and `values` are never
   * published or logged; events and logs carry counts and reasons only.
   */
  private async scout(scenario: TestScenario, planned: PlannedStep[], at: number): Promise<PlannedStep[] | PlannedStep | null> {
    const deps = this.deps.recoveryScout;
    // Without a replanner a route could never be used.
    if (!deps || !this.replanner) return null;
    const failed = planned[at]!;
    const event = { scenarioId: scenario.id, stepId: failed.id };
    // A failing dependency never ends exploration; cancellation always propagates.
    const guarded = async <T>(what: string, call: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
      try {
        return { ok: true, value: await call() };
      } catch (err) {
        this.rethrowCancelOrBudget(err);
        this.deps.logger?.warn?.({ runId: this.ctx.runId, ...event, check: what }, "recovery scout check failed");
        return { ok: false };
      }
    };
    const enabled = await guarded("enabled", () => deps.enabled());
    if (!enabled.ok || !enabled.value) return null;
    if (isDestructiveStep(failed) || this.pageClosed() || this.plannedCount >= this.max) return null;
    const pending = planned.slice(at + 1);
    const destructive = pending.filter(isDestructiveStep);
    if (destructive.length > 15) return null;
    const nearby = new Set(pending.filter((step) => !isDestructiveStep(step)).slice(0, 15 - destructive.length));
    const remaining = pending.filter((step) => nearby.has(step) || isDestructiveStep(step));

    const allowanceMs = deps.allowanceSeconds * 1000;
    const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return ""; } };
    const pageUrl = this.url();
    const hashAt = pageUrl.indexOf("#");
    // A plain anchor is not part of the page's address; a client-side route is, and the scout cannot be given it.
    const routeFragment = hashAt >= 0 && /^#[/!]/.test(pageUrl.slice(hashAt));
    const startUrl = hashAt >= 0 ? pageUrl.slice(0, hashAt) : pageUrl;
    const state = {
      scouted: this.scouted, runScouts: this.runScouts, scenarioId: scenario.id, failed, allowanceMs,
      msLeft: this.ctx.deadlineAt ? this.ctx.deadlineAt.getTime() - this.ctx.now().getTime() : Number.POSITIVE_INFINITY,
      reachable: deps.reachable && !routeFragment && isScoutablePage(startUrl, this.ctx.request.targetUrl) && !this.addressLeaks(startUrl),
      currentHost: hostOf(pageUrl), targetHost: hostOf(this.ctx.request.targetUrl),
    };
    let skip = scoutSkipReason({ ...state, quotaOk: true });
    if (skip === null) {
      const quota = await guarded("quota", () => deps.quotaOk());
      if (!quota.ok || !quota.value) skip = "quota";
    }
    if (skip !== null) {
      await this.ctx.publish({ type: "recovery.skipped", message: `No Browser Use scout for step ${failed.id} (${skip})`, payload: { ...event, reason: skip } });
      return null;
    }
    if (deps.snapshotScout) return this.scoutSnapshot(event, failed, pageUrl, pending.length, deps.snapshotScout, allowanceMs);
    const model = await guarded("model", () => deps.model());
    if (!model.ok) {
      await this.ctx.publish({ type: "recovery.failed", message: `Browser Use could not look for a way past step ${failed.id} (model_not_configured)`, payload: { ...event, reason: "model_not_configured" } });
      return null;
    }

    // Credential values go first, then key-based redaction, then the cut: a cut could split a value the strip would miss.
    // The cut can also split an emoji, which the job service would reject.
    const limit = (text: string, max: number): string => {
      const clean = this.redactString(this.stripForScout(text));
      return (clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}\u2026`).toWellFormed();
    };
    let storage;
    try {
      storage = await this.page.context().storageState();
    } catch (err) {
      this.rethrowCancelOrBudget(err);
      return null;
    }
    const fills = this.scoutFills(planned.slice(0, at));
    const secretKeys = [...this.secretKeys()];
    const values = scoutValues(fills.fills, [...this.ctx.secrets.names, ...secretKeys]);
    const reason = this.steps.findLast((s) => s.plannedStepId === failed.id && s.error)?.error ?? "The step could not be completed";
    const goal = limit(`${scenario.title}. ${this.input.requirement.originalText}`, 1000).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
    // The job's own budget ends before the allowance does, so its typed timeout or partial reply arrives in time.
    const timeoutSeconds = Math.min(MAX_DISCOVERY_SECONDS, Math.max(10, Math.floor(deps.allowanceSeconds - DISCOVERY_RESULT_GRACE_S)));
    const { input, sessionTruncated } = fitRecoveryRequest({
      schemaVersion: "recovery.v1",
      // Each scout is its own job (the job service keys jobs by this id), within the contract's 128 characters.
      runId: `${this.ctx.runId.slice(0, 125)}-r${this.runScouts + 1}`,
      startUrl,
      ...(deps.live ? { live: true as const } : {}),
      goal,
      done: planned.slice(0, at).slice(-30).map((s) => limit(s.description, 300)),
      failed: { description: limit(failed.description, 300), error: limit(reason, 500) },
      remaining: remaining.map((s) => ({ description: limit(s.description, 300), destructive: isDestructiveStep(s) })),
      values,
      ...(model.value ? { model: model.value } : {}),
      timeoutSeconds,
    }, storage, (text) => this.stripForScout(text) !== text);

    this.scouted.add(scenario.id);
    this.runScouts++;
    await this.ctx.publish({ type: "recovery.started", message: `Asking Browser Use for a way past step ${failed.id}`, payload: { ...event, engine: "browser_use" } });
    // Chromium has no sandbox idle timer, but an attached remote session does: a cheap read keeps it active (as askForHelp).
    const keepAlive = setInterval(() => { void this.page.evaluate(() => document.readyState).catch(() => {}); }, 15_000);
    const own = AbortSignal.timeout(allowanceMs);
    let result;
    try {
      result = await deps.port.scout(input, { signal: AbortSignal.any([this.ctx.signal, this.input.budget, own]) });
    } catch (err) {
      const notStarted = err instanceof DiscoveryPortError && (err.failure === "busy" || err.notStarted);
      if (!notStarted) this.scoutMayHaveChangedSite = true;
      if (this.ctx.signal.aborted) throw this.ctx.signal.reason;
      if (err instanceof CancelledError) throw err;
      const failure: DiscoveryOutcomeReason = own.aborted ? "worker_deadline"
        : err instanceof DiscoveryPortError
          ? (err.failure === "busy" ? "broker_busy" : err.failure === "invalid_result" ? "invalid_result" : "broker_unavailable")
          : "broker_unavailable";
      await this.ctx.publish({ type: "recovery.failed", message: `Browser Use could not look for a way past step ${failed.id} (${failure})`,
        payload: { ...event, reason: failure, ...(notStarted ? { siteWrites: 0 } : {}) } });
      this.deps.logger?.warn?.({ runId: this.ctx.runId, ...event, reason: failure }, "recovery scout failed");
      // The exploration budget ending during the scout stops the run, as it does during a replan; an engine error does not.
      this.rethrowCancelOrBudget(err);
      return null;
    } finally {
      clearInterval(keepAlive);
    }
    if (this.ctx.signal.aborted) throw this.ctx.signal.reason;
    const writes = result.siteWrites === undefined ? {} : { siteWrites: result.siteWrites };
    if (result.siteWrites !== 0) this.scoutMayHaveChangedSite = true;

    const route = result.route;
    if (result.status !== "COMPLETED" || !route) {
      const failure: DiscoveryOutcomeReason = result.reason ?? "no_result";
      await this.ctx.publish({ type: "recovery.failed", message: `Browser Use did not finish looking for a way past step ${failed.id} (${failure})`,
        payload: { ...event, reason: failure, ...writes } });
      return null;
    }
    await this.ctx.publish({
      type: "recovery.completed",
      message: route.outcome === "found" ? `Browser Use found a way past step ${failed.id} (${route.steps.length} steps)` : `Browser Use found no way past step ${failed.id}`,
      payload: {
        ...event, outcome: route.outcome, stepCount: route.steps.length,
        ...(route.reason ? { reason: route.reason } : {}),
        ...(result.statistics ? { statistics: result.statistics } : {}),
        ...(sessionTruncated ? { sessionTruncated: true as const } : {}),
        ...writes,
      },
    });
    const usable = usableRoute(result);
    if (!usable) return null;
    // The route's text comes from the page: credential values are stripped from it before it is rendered and cut.
    // A literal is plan text the replanner has, and may name a control: it stays, unless it went into a password input.
    const literals = new Set(this.steps.flatMap((s) => (s.inputRef?.source === "literal" && !this.withheld.get(s.inputRef.key) ? [s.inputRef.key] : [])));
    const clean = (text: string): string => this.stripForScout(text, literals);
    const safe = {
      ...usable,
      steps: usable.steps.map((s) => ({ ...s, control: clean(s.control), ...(s.option ? { option: clean(s.option) } : {}) })),
      ...(usable.reached ? { reached: clean(usable.reached) } : {}),
    };
    // A literal is the requirement's own text (a search term): it may also be part of a control's name, so it is not masked.
    const masked = values.filter((v) => !fills.literalKeys.has(v.key));
    return this.replan(scenario, planned, at, false, { guidance: clean(this.redactString(renderRoute(safe, masked))), guidanceFrom: "browser_use" });
  }

  private async scoutSnapshot(
    event: { scenarioId: string; stepId: string }, failed: PlannedStep, url: string, pendingCount: number,
    advise: NonNullable<RecoveryScoutDeps["snapshotScout"]>, allowanceMs: number,
  ): Promise<PlannedStep | null> {
    const named = namedControl(failed.description);
    // Snapshot advice applies only to an unattempted button click with no fields waiting to be retyped.
    if (failed.kind !== "click" || named?.roles.length !== 1 || named.roles[0] !== "button" || this.typed.length > 0 ||
      this.steps.some((s) => s.plannedStepId === failed.id && s.kind !== "observe")) return null;
    const safeLabel = (label: string) => label.length > 0 && label.length <= 100 && !/[\p{Cc}\p{Cf}]/u.test(label) &&
      !label.includes("[REDACTED]") && this.redactString(this.stripForScout(label)) === label;
    if (!safeLabel(named.name)) return null;
    const inventory = await this.readInventory();
    if (!inventory || this.url() !== url) return null;
    const labels = [...new Set([...inventory.forms.map((form) => form.submit), ...inventory.buttons])].filter(safeLabel);
    const visible = await Promise.all(labels.map((label) => this.snapshotButtonAvailable(label)));
    const buttons = labels.filter((_, index) => visible[index]);
    this.scouted.add(event.scenarioId);
    this.runScouts++;
    await this.ctx.publish({ type: "recovery.started", message: `Asking the snapshot scout about step ${failed.id}`, payload: { ...event, engine: "browser_use" } });
    const signal = AbortSignal.any([this.ctx.signal, this.input.budget, AbortSignal.timeout(allowanceMs)]);
    const startedAt = Date.now();
    let index;
    try {
      index = buttons.length ? await advise({ wanted: named.name, buttons: [...buttons] }, signal) : null;
      signal.throwIfAborted();
    } catch (err) {
      this.rethrowCancelOrBudget(err);
      await this.ctx.publish({ type: "recovery.failed", message: `Snapshot scout failed at step ${failed.id}`,
        payload: { ...event, reason: signal.aborted ? "worker_deadline" : "broker_unavailable", siteWrites: 0 } });
      return null;
    }
    const label = Number.isInteger(index) && index !== null ? buttons[index] : undefined;
    const description = label ? `Click the ${JSON.stringify(label)} button` : failed.description;
    const suggestion = { ...failed, description };
    const selector = label && this.url() === url && !isDestructiveStep(suggestion) && await this.snapshotButtonAvailable(label)
      ? await this.recorder.exactControl?.(this.page, label, ["button"]) : null;
    let located: Located | null = null;
    if (label && selector) {
      const [ref, info] = await Promise.all([this.recorder.record(this.page, selector), this.recorder.describe(this.page, selector)]);
      if (info.role === "button" && info.name === label) {
        located = { element: { selector, description: label, method: "click", arguments: [] }, ref, info };
      }
    }
    await this.ctx.publish({ type: "recovery.completed", message: located ? `Snapshot scout suggested a button for step ${failed.id}` : `Snapshot scout found no usable button for step ${failed.id}`,
      payload: { ...event, outcome: located ? "found" : "not_found", stepCount: located ? 1 : 0, ...(!located ? { reason: "no_route" as const } : {}), siteWrites: 0,
        statistics: { agentSteps: 0, durationMs: Date.now() - startedAt, modelRequests: 0, inputTokens: 0, outputTokens: 0, modelCostUsd: 0 } } });
    if (!located || !label) return null;

    // The worker owns the action. If dispatch may have happened, stop instead of retrying the click.
    if (await this.click(suggestion, description, located, false, "click", { label, url }) !== "ok") throw new Stop("COMPLETED");
    await this.ctx.publish({ type: "plan.revised", message: `Stagehand applied snapshot scout advice for step ${failed.id}`,
      payload: { scenarioId: event.scenarioId, afterStepId: failed.id, stepCount: pendingCount } });
    return suggestion;
  }

  private async snapshotButtonAvailable(label: string): Promise<boolean> {
    try {
      const button = this.page.getByRole("button", { name: label, exact: true });
      return await button.count() === 1 && await button.isVisible() && await button.isEnabled({ timeout: 1_000 });
    } catch (err) {
      this.rethrowIfFatal(err);
      return false;
    }
  }

  /**
   * The fills this scenario's golden path made, with the values they typed (secrets carry no value). Not a value the
   * scout may use: one typed into a field not known to be safe (`scoutField`), under any key, and a box the executor ticked.
   */
  private scoutFills(done: PlannedStep[]): { fills: Parameters<typeof scoutValues>[0]; literalKeys: Set<string> } {
    const ids = new Set(done.map((s) => s.id));
    const secrets = this.secretValues();
    const withheld = [...this.withheld.keys()];
    const leaks = (text: string): boolean => secrets.some((secret) => text.includes(secret))
      || withheld.some((value) => text === value || (value.length >= LONG_VALUE && text.includes(value)));
    const fills: Parameters<typeof scoutValues>[0] = [];
    const literalKeys = new Set<string>();
    for (const step of this.steps) {
      const ref = step.inputRef;
      if (step.kind !== "fill" || step.outcome !== "SUCCESS" || !step.onGoldenPath || !ref || !step.plannedStepId || !ids.has(step.plannedStepId)) continue;
      // Credential values are stripped from the field before it is cut to 160 characters.
      const field = this.stripForScout(step.instruction.replace(/^By name: /, "")).slice(0, 160);
      if (ref.source === "secret") { fills.push({ source: "secret", key: ref.key, field, value: "" }); continue; }
      if (!this.safeFills.has(step.id)) continue;
      const data = this.ctx.request.testData;
      const value = ref.source === "literal" ? ref.key
        : Object.hasOwn(data, ref.key) ? String(data[ref.key] ?? "") : this.generated.get(ref.key);
      if (value === undefined || leaks(ref.key) || leaks(value)) continue;
      if (ref.source === "literal") literalKeys.add(ref.key);
      fills.push({ source: ref.source, key: ref.key, field, value });
    }
    return { fills, literalKeys };
  }

  /**
   * Ask only after ordinary recovery failed (2026-11-21). Keep the page open; fresh screenshots use the same artifact
   * path as step evidence. Both clocks pause, but cancellation remains live. No port preserves scripted behavior.
   */
  private async askForHelp(scenario: TestScenario, planned: PlannedStep[], at: number): Promise<PlannedStep[] | null> {
    const port = this.deps.assistance;
    const failed = planned[at]!;
    if (!port || this.mayHaveRun(failed) || this.pageClosed() || this.plannedCount >= this.max) return null;
    let previous: ReplanReason | undefined;
    while (this.assistanceCount < MAX_ASSISTANCE_REQUESTS) {
      await this.reserve();
      if (this.pageClosed()) return null;
      const [screenshotArtifactId] = await this.screenshot(`assistance-${this.assistanceCount + 1}.png`, "where the test needs help");
      if (!screenshotArtifactId) return null;
      this.assistanceCount++;
      const reason = this.steps.findLast((s) => s.plannedStepId === failed.id && s.error)?.error ?? "The step could not be completed";
      const feedback = previous === "action_blocked" || previous === "destructive_not_planned"
        ? "The replacement plan included an action this run did not authorize. Suggest a step within the approved test. "
        : previous ? "The previous instruction could not be turned into usable steps. " : "";
      const question = this.redactString(`${feedback}Step ${failed.id}: ${failed.description} failed: ${reason}. What should the test do next?`);
      const requestId = randomBytes(16).toString("hex");
      const timeoutMs = port.timeoutMs ?? DEFAULT_ASSISTANCE_TIMEOUT_MS;
      const expiresAt = new Date(this.ctx.now().getTime() + timeoutMs).toISOString();
      const resume = await this.ctx.pauseBudgets?.(timeoutMs);
      // Chromium is local and has no sandbox idle timer. A cheap read also keeps attached remote sessions active.
      const keepAlive = setInterval(() => { void this.page.evaluate(() => document.readyState).catch(() => {}); }, 15_000);
      const request = { requestId, scenarioId: scenario.id, failedStep: failed, reason, question, url: this.redactString(this.url()), screenshotArtifactId, expiresAt };
      let answer;
      try {
        await port.prepare?.(request, this.ctx.signal);
        await this.ctx.publish({ type: "assistance.requested", message: "The test is stuck — tell it what to do next", payload: {
          requestId, scenarioId: scenario.id, stepId: failed.id, question, url: this.redactString(this.url()), screenshotArtifactId, expiresAt,
        } });
        answer = await port.ask(request, this.ctx.signal);
      } finally {
        clearInterval(keepAlive);
        await resume?.();
      }
      if (this.ctx.signal.aborted) throw this.ctx.signal.reason;
      await this.ctx.publish({ type: "assistance.answered", message: answer.kind === "instruction" ? "The user supplied an instruction; planning the next steps" : answer.kind === "stop" ? "The user stopped this scenario" : "The request for help timed out", payload: {
        requestId, answer: answer.kind, ...(answer.kind === "instruction" ? { instruction: this.redactString(answer.text) } : {}),
      } });
      if (answer.kind !== "instruction") return null;
      const steps = await this.replan(scenario, planned, at, false, {
        guidance: this.redactString(answer.text), onRejected: (reason) => { previous = reason; },
      });
      if (steps) return steps;
    }
    return null;
  }

  /**
   * Whether a destructive step may have run: something was clicked or typed for it (KI-085). One that failed only to find
   * its control (every attempt an `observe`) never ran, so it may be planned again or asked about like any other step.
   */
  private mayHaveRun(step: PlannedStep): boolean {
    return isDestructiveStep(step) && this.steps.some((s) => s.plannedStepId === step.id && s.kind !== "observe");
  }

  /** Whether the step's click opened a sign-in prompt (KI-073). */
  private promptedSignIn(step: PlannedStep): boolean {
    return this.steps.some((s) => s.plannedStepId === step.id && s.kind === "act" && s.onGoldenPath && s.signInPrompt === true);
  }

  /**
   * The rest of the scenario planned again after `planned[at]` failed (2026-11-19), or opened a sign-in prompt
   * (`signIn`, KI-080), from the page the browser is on; null when there is no replanner, the failed step must not be
   * repeated another way (a destructive step that may have run), or the replanner has no usable answer. Publishes
   * `plan.revised` when there is one.
   */
  private async replan(
    scenario: TestScenario,
    planned: PlannedStep[],
    at: number,
    signIn = false,
    { observation, page, guidance, guidanceFrom, arrived, onRejected }: {
      observation?: string; page?: PageContext; guidance?: string; guidanceFrom?: "browser_use"; arrived?: boolean; onRejected?: (reason: ReplanReason) => void;
    } = {},
  ): Promise<PlannedStep[] | null> {
    const failed = planned[at]!;
    // Recovery and unseen-page arrivals enter here; ordinary on-track steps produce no diagnostic (KI-089, 2026-11-22).
    const rejected = async (reason: ReplanReason, detail?: string): Promise<null> => {
      onRejected?.(reason);
      // These diagnostics enter the public timeline: strip credential values even when model context retains them.
      const redacted = detail ? this.stripSecrets(this.redactString(detail)) : undefined;
      const payload = {
        scenarioId: scenario.id,
        afterStepId: arrived ? planned[at - 1]!.id : failed.id,
        reason: arrived ? "arrival_unusable" as const : reason,
        ...((redacted || arrived) ? { detail: `${arrived ? `${reason}: ` : ""}${redacted ?? ""}`.slice(0, 500) } : {}),
      };
      const message = `Step ${failed.id}: the rest of the scenario was not planned again (${reason})`;
      await this.ctx.publish({ type: "plan.not_revised", message, payload });
      this.deps.logger?.warn?.({ runId: this.ctx.runId, ...payload }, message);
      return null;
    };
    if (!this.replanner) return rejected("no_replanner");
    if (!arrived && !signIn && this.mayHaveRun(failed)) return rejected("may_have_run", failed.description);
    if (this.input.budget.aborted) return rejected("budget_aborted");
    if (this.pageClosed()) return rejected("page_closed");
    const ids = [...this.input.plan.scenarios.flatMap((s) => s.steps), ...[...this.revised.values()].flat(), ...planned].map((s) => Number(/^PS-(\d+)$/.exec(s.id)?.[1] ?? 0));
    const firstId = Math.max(0, ...ids) + 1;
    const others = this.input.plan.scenarios.filter((s) => s.id !== scenario.id).reduce((n, s) => n + (this.revised.get(s.id) ?? s.steps).length, 0);
    const retained = arrived ? at : at + 1;
    const room = Math.min(MAX_PLAN_STEPS - others - retained, 999 - firstId + 1);
    if (room <= 0) return rejected("no_room");
    const result = await (async () => this.replanner!.replan(
      {
        requirement: this.input.requirement,
        ...(arrived ? { arrived: true } : {}),
        scenario,
        done: planned.slice(0, at),
        failed: observation ? { ...failed, description: `${failed.description} — Review: ${observation}` } : failed,
        page: page ?? await this.pageContext.capture(this.lastViewport, this.input.budget),
        ...(signIn ? { signIn: true } : {}),
        ...(guidance ? { guidance, ...(guidanceFrom ? { guidanceFrom } : {}) } : {}),
        remaining: planned.slice(at + 1),
        url: this.url(),
        inventory: await this.readInventory(),
        testDataKeys: Object.keys(this.ctx.request.testData),
        secretNames: this.ctx.secrets.names,
        entered: this.enteredValues(),
        firstId,
        targetUrl: this.ctx.request.targetUrl,
        policy: this.policy,
        maxSteps: room,
      },
      { runId: this.ctx.runId, signal: this.input.budget, deadlineAt: this.ctx.deadlineAt, redact: this.ctx.redact },
    ))().catch(async (err: unknown) => {
      if (this.ctx.signal.aborted || err instanceof CancelledError) throw err;
      if (this.input.budget.aborted) {
        await rejected("budget_aborted");
        this.rethrowIfFatal(err);
      }
      if (this.pageClosed()) return { steps: null, reason: "model_failed", issues: undefined } as const;
      if (guidanceFrom !== "browser_use") this.rethrowIfFatal(err);
      return { steps: null, reason: "model_failed", issues: undefined } as const;
    });
    if (this.input.budget.aborted) return rejected("budget_aborted");
    if (this.pageClosed()) return rejected("page_closed");
    if (!result.steps) return rejected(result.reason, result.issues?.slice(0, 5).join("; "));
    const steps = result.steps;
    if (steps.length === 0) return rejected("empty_steps");
    if (steps.length > room) return rejected("too_many_steps", `Got ${steps.length} steps; room for ${room}`);
    // No destructive step once one may have run (an order placed before the receipt lookup failed). Before that, the
    // plan's own destructive steps were still ahead: a checkout that failed on its way to "Confirm order" is planned
    // again with its confirm, which the replanner rewords (KI-084). Past a sign-in prompt nothing was done yet: the
    // prompted step, or one planned after it, may run as planned (KI-080).
    const ranDestructive = planned.slice(0, at).some(isDestructiveStep) || (!arrived && !signIn && this.mayHaveRun(failed));
    const ahead = signIn ? [failed, ...planned.slice(at + 1)] : [failed, ...planned.slice(at + 1)].filter(isDestructiveStep);
    const denied = steps.find((s) => isDestructiveStep(s) && (ranDestructive || !ahead.some((p) => sameAction(p.description, s.description))));
    if (denied) return rejected(ranDestructive ? "destructive_ran" : "destructive_not_planned", denied.description);
    if (arrived && ahead.some((p) => !steps.some((s) => isDestructiveStep(s) && sameAction(p.description, s.description)))) return rejected("destructive_not_planned", "The refinement omitted a destructive action still ahead");
    await this.ctx.publish({
      type: "plan.revised",
      message: arrived ? `After step ${planned[at - 1]!.id}: the remaining steps were planned from the page as it is (${steps.length} steps)` : `Step ${failed.id} ${guidance && guidanceFrom === "browser_use" ? "failed: Browser Use found a way past it;" : `${guidance ? "received the user’s instruction" : signIn ? "opened a sign-in prompt" : observation ? "went off track" : "failed"}:`} the rest of the scenario was planned again (${steps.length} steps)`,
      payload: { scenarioId: scenario.id, afterStepId: arrived ? planned[at - 1]!.id : failed.id, stepCount: steps.length },
    });
    return steps;
  }

  /**
   * The scenario's unclear criteria to judge, by the planned step after which each is judged (null: at the end): the
   * `semantic` criteria of this scenario the plan does not block, each after the last step naming it.
   */
  private judgeSchedule(scenario: TestScenario): Map<string | null, AcceptanceCriterion[]> {
    const schedule = new Map<string | null, AcceptanceCriterion[]>();
    if (!this.judge) return schedule;
    const plan = this.input.plan;
    const blocked = new Set(plan.blockedCriteria.map((b) => b.criterionId));
    for (const criterion of this.input.requirement.criteria) {
      if (criterion.expectedOutcome.kind !== "semantic" || blocked.has(criterion.id)) continue;
      if (scenarioOfCriterion(plan, criterion.id).id !== scenario.id) continue;
      const after = scenario.steps.findLast((s) => s.criterionIds.includes(criterion.id))?.id ?? null;
      schedule.set(after, [...(schedule.get(after) ?? []), criterion]);
    }
    return schedule;
  }

  /** Clears the browser session before a scenario; a failure is the browser's (the run errs, never guesses). */
  private async resetSession(): Promise<void> {
    await this.ctx.boundary();
    try {
      await (this.deps.resetSession ?? clearBrowserState)(this.page, this.ctx.request.targetUrl);
    } catch (err) {
      this.rethrowIfFatal(err);
      throw new BrowserProviderError("The browser session could not be cleared between scenarios", { cause: err });
    }
  }

  // -------------------------------------------------------------------------------------------
  // Planned steps
  // -------------------------------------------------------------------------------------------

  private async executePlanned(step: PlannedStep): Promise<void> {
    if ((step.kind === 'navigate' || step.kind === 'other') && /^\s*(?:reload|refresh)\b/i.test(step.description)) {
      // A path mentioned in a reload instruction is not a new destination. In particular,
      // opening /search would lose the current query and test a different result set.
      return this.withRetry(() => this.navigate(this.url(), step));
    }
    switch (step.kind) {
      case "navigate": {
        const url = urlInDescription(step.description, this.ctx.request.targetUrl);
        return this.withRetry(() => (url ? this.navigate(url, step) : this.act(step)));
      }
      case "click":
      case "submit":
      case "login":
      case "other":
        return this.withRetry(() => this.act(step));
      case "fill":
      case "search":
      case "select": {
        if (step.kind === "select" && !step.inputRef) return this.withRetry(() => this.act(step));
        // A search planned as a fill, then a "search" step that only submits it (no value of its own, R1): it submits
        // the field just typed into, as a search's own submit does.
        const typed = this.typed.at(-1);
        if (step.kind === "search" && !step.inputRef && typed) {
          const submit = `Find the button that submits this search, not the text field the query was typed into: ${step.description}`;
          return this.withRetry(() => this.act(step, submit, typed.located.element.selector));
        }
        const value = await this.resolveInput(step);
        const how = step.kind === "select" ? "select" : "fill";
        if (step.kind !== "search") return this.withRetry(() => this.fill(step, value, how));
        // A search is one execution: its fill is golden only if the submit succeeds in the same attempt.
        return this.withRetry(() =>
          this.asOneExecution(async () => {
            const field: { selector?: string } = {};
            const filled = await this.fill(step, value, how, field);
            if (filled !== "ok") return filled;
            // The planner's description is about the search box, which the model tends to return again.
            const submit = `Find the button that submits this search, not the text field the query was typed into: ${step.description}`;
            return this.act(step, submit, field.selector);
          }),
        );
      }
      case "capture_checkpoint":
        return this.withRetry(() => this.checkpoint(step));
      case "wait_for":
        await this.waitFor(step);
        return;
    }
  }

  /** At most one retry; a planned step that still fails stops exploration. */
  private async withRetry(attempt: () => Promise<Attempt>): Promise<void> {
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      this.cacheWrites = [];
      let result: Attempt;
      try {
        result = await attempt();
      } catch (err) {
        this.cacheWrites = [];
        throw err;
      }
      if (result === "ok") {
        await this.writeCache();
        return;
      }
      if (result === "final") break;
    }
    this.cacheWrites = [];
    if (this.pageClosed()) throw new BrowserProviderError("The browser page closed during exploration");
    throw new Stop("COMPLETED");
  }

  private pageClosed(): boolean {
    try {
      return this.page.isClosed();
    } catch {
      return false;
    }
  }

  /** The value for a fill; a missing secret / test data key is never invented (BLOCKED_BY_POLICY). */
  /**
   * The value a fill types: the run's test data or secret, or the requirement's literal. Null when nobody provided it
   * (2026-10-07): the fill then generates one from the field it located (`generatedInput`), so nothing is blocked.
   */
  private async resolveInput(step: PlannedStep): Promise<string | null> {
    const ref = step.inputRef;
    if (!ref) {
      await this.reserve();
      await this.record({
        plannedStepId: step.id,
        kind: "fill",
        instruction: step.description,
        urlBefore: this.url(),
        outcome: "FAILED",
        error: `A ${step.kind} step needs an inputRef; values are never chosen by the model`,
        startedAt: this.ctx.now(),
      });
      throw new Stop("COMPLETED");
    }
    if (ref.source === "secret") return this.ctx.secrets.get(ref.key) ?? null;
    if (ref.source === "testData") {
      const data = this.ctx.request.testData;
      return Object.hasOwn(data, ref.key) ? String(data[ref.key] ?? "") : null;
    }
    return ref.key;
  }

  /** A value nobody provided, for the located field: one generator call per `source:key` in the run, reused after. */
  /** The values this run typed so far, in every scenario: each reference once, with the field it went into (no value). */
  private enteredValues(): EnteredValue[] {
    const entered = new Map<string, EnteredValue>();
    for (const step of this.steps) {
      const ref = step.inputRef;
      if (step.kind !== "fill" || step.outcome !== "SUCCESS" || !ref || ref.source === "literal") continue;
      const id = `${ref.source}:${ref.key}`;
      if (!entered.has(id)) entered.set(id, { inputRef: { source: ref.source, key: ref.key }, field: step.instruction.replace(/^By name: /, "").slice(0, 160) });
    }
    return [...entered.values()];
  }

  private async generatedInput(step: PlannedStep, located: Located, describe?: () => Promise<FieldFacts | null>): Promise<{ value: string; llm: LlmStepUsage | null }> {
    const ref = step.inputRef!;
    const source = ref.source === "secret" ? "secret" : "testData";
    if (this.generated.has(ref.key)) return this.generateFor(source, ref.key, step.description, NO_FIELD_FACTS);
    const field = (await (describe ? describe() : this.recorder.describeField?.(this.page, located.element.selector).catch(() => null))) ?? NO_FIELD_FACTS;
    return this.generateFor(source, ref.key, step.description, field);
  }

  private async generateFor(source: "testData" | "secret", key: string, stepDescription: string, field: FieldFacts): Promise<{ value: string; llm: LlmStepUsage | null }> {
    const known = this.generated.get(key);
    if (known !== undefined) return { value: known, llm: null };
    const out = await this.inputs.generate({
      source,
      key,
      stepDescription,
      field,
      runId: this.ctx.runId,
      signal: this.input.budget,
      deadlineAt: this.ctx.deadlineAt,
      redact: this.ctx.redact,
    });
    this.generated.set(key, out.value);
    return out;
  }

  private async navigate(url: string, step: PlannedStep | null, discoveryRoute = false): Promise<Attempt> {
    await this.reserve();
    const startedAt = this.ctx.now();
    const urlBefore = this.url();
    const base = {
      plannedStepId: step?.id ?? null, kind: "navigate" as const, instruction: `Navigate to ${url}`, urlBefore, startedAt,
      ...(discoveryRoute && { discoveryRoute: true }),
    };
    this.typed = [];
    try {
      await this.session.navigate(this.redactString(url));
    } catch (err) {
      this.rethrowIfFatal(err);
      // A Browser Use route is a hint (Phase C): the guard refusing it fails the hint, never the scenario.
      if (err instanceof NavigationBlockedError && !discoveryRoute) {
        await this.record({ ...base, outcome: "BLOCKED_BY_POLICY", blockReason: err.reason ?? "TARGET_BLOCKED_BY_POLICY", error: firstLine(err) });
        throw new Stop("BLOCKED_BY_POLICY");
      }
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
      return "failed";
    }
    await this.page.waitForLoadState("networkidle", { timeout: NETWORK_QUIET_TIMEOUT_MS }).catch(() => {});
    await this.record({ ...base, outcome: "SUCCESS", onGoldenPath: true });
    return "ok";
  }

  /**
   * observe → policy → deterministic click (or a safe `other` method) on the observed element.
   * `searchField`: the selector a search's query was just filled into; clicking it again submits
   * nothing, so the attempt fails instead of recording a search that never ran.
   */
  private async act(step: PlannedStep, observeInstruction = step.description, searchField?: string): Promise<Attempt> {
    const section = namedCheckoutSection(step.description);
    const forward = normalizeName(namedControl(step.description)?.name ?? "") === "continue";
    const checkout = section && forward && searchField === undefined && observeInstruction === step.description
      ? await this.checkoutSection() : null;
    if (checkout) {
      const selector = checkout.name === section
        ? await exactNamedControl(this.page.locator(checkout.panel), /^continue$/i, ["button", "link"]) : null;
      if (selector) {
        const [ref, info] = await Promise.all([this.recorder.record(this.page, selector), this.recorder.describe(this.page, selector)]);
        const role = ref.candidates.find((candidate) => candidate.strategy === "role" && normalizeName(candidate.name) === "continue");
        if (role?.strategy === "role") {
          // In another open panel the same role and name may belong to a different checkout submit.
          ref.candidates.unshift({ ...role, scope: checkout.panel });
          ref.chosenIndex = 0;
        }
        const located = { element: { selector, description: "Continue", method: "click", arguments: [] }, ref, info };
        return this.click(step, observeInstruction, located, true);
      }
      await this.reserve();
      await this.record({ plannedStepId: step.id, kind: "observe", instruction: observeInstruction, urlBefore: this.url(),
        outcome: "FAILED", error: `No unique Continue control in the requested section. The open checkout section is ${checkout.name}.`, startedAt: this.ctx.now() });
      return "final";
    }
    // A step that names its control ("Click the 'New User' button"): the one element with exactly that role and name, found
    // without a model call (2026-11-19). Not for pointer methods, nor for a search's submit (its own lookup below).
    const direct = searchField === undefined && observeInstruction === step.description && !POINTER_STEP.test(step.description)
      ? await this.byExactName(step)
      : null;
    let located = direct ?? (await this.locate(step, observeInstruction));
    const pointer = step.kind === 'other'
      ? /^\s*scroll\b/i.test(step.description) ? 'scroll_into_view'
        : /^\s*hover\b/i.test(step.description) ? 'hover'
          : /^\s*double[ -]?click\b/i.test(step.description) ? 'double_click'
            : located?.element.method === 'scrollIntoView' ? 'scroll_into_view'
              : located?.element.method === 'hover' ? 'hover'
                : located?.element.method === 'doubleClick' ? 'double_click' : null
      : null;
    if (pointer && this.recorder.pointerAction) {
      if (!located) return 'failed';
      await this.enforcePolicy(step, observeInstruction, located, 'act');
      await this.reserve();
      const base: Omit<StepDraft, 'outcome'> = { plannedStepId: step.id, kind: 'act', instruction: observeInstruction,
        element: located.ref, urlBefore: this.url(), startedAt: this.ctx.now(), actMethod: pointer };
      const requests = this.watchRequests();
      try {
        await this.recorder.pointerAction(this.page, located.element.selector, pointer);
        await requests.settle();
        await this.record({ ...base, outcome: 'SUCCESS', onGoldenPath: true });
        return 'ok';
      } catch (err) {
        this.rethrowIfFatal(err);
        await this.record({ ...base, outcome: 'FAILED', error: firstLine(err) });
        return 'failed';
      } finally { requests.dispose(); }
    }
    // Another control than the one the step names (the header's "wishlist" link for "the Add to wishlist button",
    // KI-072): the named one, or none (then the recoveries below run as for nothing found).
    if (located && !direct && searchField === undefined) located = await this.namedTarget(step, located);
    // A search with no submit button (R1): the model finds the field itself, or nothing. Enter in the field submits it.
    if (searchField !== undefined && (!located || located.element.selector === searchField)) {
      const field = this.typed.findLast((t) => t.located.element.selector === searchField)?.located ?? located;
      if (field) return this.click(step, observeInstruction, field, false, "press_enter");
    }
    // Not found, but the step names its control ("the Add to wishlist button", KI-072): that role and name on this page.
    if (!located && searchField === undefined) located = await this.byName(step);
    // A stateful wizard already contains the form. A guessed intermediate control or route can undo its progress.
    if (!located && searchField === undefined && await this.checkoutSection()) return "final";
    // An unseen flow may have intermediate sections (KI-088, 2026-11-22): follow at most three policy-checked
    // ways there, locating the target again after each. Each click is recorded for the compiled golden path.
    for (let advances = 0; !located && searchField === undefined && observeInstruction === step.description && advances < 3; advances++) {
      // The way there as a number from the page's controls (2026-11-19); when that cannot be asked, in free text.
      const chosen = await this.chooseWayThere(step);
      const instruction = chosen ? chosen.instruction : `Find the link or button that leads to where you can: ${step.description}`;
      const way = chosen === undefined ? await this.locate(step, instruction) : chosen?.located ?? null;
      if (!way) {
        const linked = await this.linkByName(step);
        if (linked !== "failed") return linked;
        // Phase C: a page on a route Browser Use observed for this step, opened through the guarded session and
        // recorded as a plain navigate; the step's own control is then located and acted on as usual.
        if ((await this.followDiscoveryRoute(step)) !== "ok") return "failed";
        located = await this.locate(step, observeInstruction);
        if (located) located = await this.namedTarget(step, located);
        continue;
      }
      // Recovery must not inherit permission to commit the goal's destructive action (KI-088, 2026-11-22).
      const label = way.info.name ?? way.info.text ?? way.element.description;
      await this.enforcePolicy({ ...step, description: "Follow an intermediate control", destructive: false, kind: "click" }, label, way, "act");
      const followed = await this.click(step, instruction, way);
      if (followed !== "ok") return followed;
      // The way there was the step's own control (the model missed it, then chose it as the way, KI-050): its click
      // did the step, and the page it opened does not have it.
      if (namesControl(step.description, way.info.name ?? way.info.text)) return "ok";
      located = await this.locate(step, observeInstruction);
      if (located) located = await this.namedTarget(step, located);
    }
    if (!located) return "failed";
    // An element that cannot be clicked (e.g. the "Cart (1)" status badge for "Open the cart page", KI-001): ask once
    // for the link or button itself. Text again (an accordion header whose control is an unnamed icon, KI-096): the
    // one control next to that text.
    if (located.info.role !== null && NOT_CLICKABLE.has(located.info.role)) {
      const target = await this.locate(step, `Find the link or button to click, not text, a heading or a status: ${step.description}`);
      if (target && !(target.info.role !== null && NOT_CLICKABLE.has(target.info.role))) located = target;
      else {
        const near = await this.nearbyControl(target ?? located);
        if (!near) return "failed";
        located = near;
      }
    }
    const instruction = observeInstruction;
    // A submit or click step that resolves to the text field the run just typed into ("Submit the search", "Press
    // Enter in the search field", R1): clicking it again submits nothing; Enter in it does.
    if (searchField === undefined && TEXT_FIELD_ROLES.has(located.info.role ?? "") && this.typed.some((t) => t.located.element.selector === located!.element.selector)) {
      return this.click(step, instruction, located, false, "press_enter");
    }
    if (searchField !== undefined && located.element.selector === searchField) {
      await this.reserve();
      await this.record({
        plannedStepId: step.id,
        kind: "act",
        instruction,
        element: located.ref,
        urlBefore: this.url(),
        startedAt: this.ctx.now(),
        outcome: "FAILED",
        error: "The search's submit control resolved to the search field itself",
      });
      return "failed";
    }
    return this.click(step, instruction, located, searchField === undefined);
  }

  /**
   * Clicks a located element: the action policy first, then the explorer; recorded as an `act` step. `completeForm`:
   * the step's own control (not a way there, not a search's button), whose form gets its empty required fields first.
   */
  private async click(
    step: PlannedStep,
    instruction: string,
    target: Located,
    completeForm = false,
    how: "click" | "press_enter" = "click",
    snapshot?: { label: string; url: string },
  ): Promise<Attempt> {
    const located = how === "click" && !snapshot ? await this.reachable(target) : target;
    await this.enforcePolicy(step, instruction, located, "act");
    if (completeForm) await this.completeRequiredFields(step, located);
    await this.retypeCleared();
    // The click may change or replace the form: what was typed before it is not checked again.
    this.typed = [];

    await this.reserve();
    const startedAt = this.ctx.now();
    const urlBefore = this.url();
    const base = {
      plannedStepId: step.id,
      kind: "act" as const,
      instruction,
      element: located.ref,
      urlBefore,
      startedAt,
      ...(how === "press_enter" ? { actMethod: "press_enter" as const } : {}),
    };
    let result;
    // Whether the click opens a sign-in prompt the step did not ask for (KI-073): read before and after it.
    const signInBefore = step.kind === "login" ? null : await this.signInState();
    if (snapshot && (this.url() !== snapshot.url || !await this.snapshotButtonAvailable(snapshot.label) ||
      await this.recorder.exactControl?.(this.page, snapshot.label, ["button"]) !== located.element.selector)) return "final";
    const requests = this.watchRequests();
    try {
      try {
        result = await this.session.actOn(this.safeAction(located.element, step.kind, how));
      } catch (err) {
        this.rethrowIfFatal(err);
        await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
        // The click may already have been dispatched before actOn rejected: a failed report can still
        // follow a dispatched click, so a destructive step gets no retry (repeating it could delete or pay twice).
        return this.policy.allowDestructive && isDestructiveStep(step) ? "final" : "failed";
      }
      await this.settle();
      await requests.settle();
    } finally {
      requests.dispose();
    }
    const [block] = result.navigationBlocks;
    if (block) {
      await this.record({ ...base, outcome: "BLOCKED_BY_POLICY", blockReason: block.reason, error: "Navigation blocked by policy", llm: result.llm });
      throw new Stop("BLOCKED_BY_POLICY");
    }
    if (!result.success) {
      await this.record({ ...base, outcome: "FAILED", error: `Action did not succeed: ${result.message}`, llm: result.llm });
      // Same reasoning: `success: false` can still mean the click landed and something downstream
      // failed, so a destructive step is not repeated on the strength of that report alone.
      return this.policy.allowDestructive && isDestructiveStep(step) ? "final" : "failed";
    }
    const signInAfter = signInBefore ? await this.signInState() : null;
    const signInPrompt = signInBefore && signInAfter && openedSignIn(signInBefore, signInAfter, step.description) ? { signInPrompt: true } : {};
    await this.record({ ...base, outcome: "SUCCESS", onGoldenPath: true, llm: result.llm, ...signInPrompt });
    return "ok";
  }

  /**
   * The server error page the browser is on (siteErrorOf), when it still is one after the network goes quiet; null when
   * it is not, it recovered, or the page cannot be read (KI-074).
   */
  private async siteError(): Promise<string | null> {
    const read = async (): Promise<string | null> => {
      try {
        const page = (await this.page.evaluate(SITE_ERROR_SCRIPT)) as Partial<PageHeadline> | null;
        if (!page || typeof page.title !== "string" || !Array.isArray(page.headings) || typeof page.text !== "string") return null;
        return siteErrorOf({ title: page.title, headings: page.headings.filter((h): h is string => typeof h === "string"), text: page.text });
      } catch {
        return null;
      }
    };
    if ((await read()) === null) return null;
    await this.page.waitForLoadState("networkidle", { timeout: NETWORK_QUIET_TIMEOUT_MS }).catch(() => {});
    return read();
  }

  /** What the page shows of a sign-in prompt now (KI-073); null when it cannot be read. */
  private async signInState(): Promise<SignInState | null> {
    let s: Partial<SignInState> | null;
    try {
      s = (await this.page.evaluate(SIGN_IN_STATE_SCRIPT)) as Partial<SignInState> | null;
    } catch {
      return null;
    }
    return s && typeof s.url === "string" && typeof s.passwordFields === "number" ? { url: s.url, passwordFields: s.passwordFields } : null;
  }

  /** `field`, when given, receives the selector of the element filled. */
  private async fill(step: PlannedStep, provided: string | null, how: "fill" | "select", field?: { selector?: string }): Promise<Attempt> {
    let located = await this.findField(step);
    // A lookup can miss a field that is there (KI-101). With values already typed on this page, a recovery that clicks
    // away risks the form: once the page settles, look once more first.
    if (!located && this.typed.length > 0) {
      await this.settle();
      located = await this.findField(step);
    }
    // No field on this page (e.g. credentials planned on the start page, KI-001): ask once for the way to its form.
    if (!located) {
      if (await this.checkoutSection()) return "final";
      const opened = await this.openForm(step);
      if (typeof opened === "string") return opened;
      located = opened;
    }
    if (!located) return "failed";
    // A button is never the field (the explorer returned a search's Search button for its query, KI-001): ask once
    // for the text field itself.
    if (located.info.role === "button") {
      const field = await this.locate(step, `Find the text field to type into, not a button or link: ${step.description}`);
      if (!field || field.info.role === "button" || field.info.role === "link") return "failed";
      located = field;
    }
    // A link is the way to the field (e.g. "Search the catalog" on a page without a search box points at the
    // Products link, KI-001): follow it once, then look for the field on that page. Never type into a link.
    if (located.info.role === "link") {
      if (await this.checkoutSection()) return "final";
      const followed = await this.click(step, step.description, located);
      if (followed !== "ok") return followed;
      located = await this.locate(step, step.description);
      if (!located) return "failed";
      if (located.info.role === "link") {
        await this.reserve();
        await this.record({
          plannedStepId: step.id,
          kind: "fill",
          instruction: step.description,
          element: located.ref,
          inputRef: step.inputRef ?? null,
          urlBefore: this.url(),
          startedAt: this.ctx.now(),
          outcome: "FAILED",
          error: "The field resolved to a link again after following one",
        });
        return "failed";
      }
    }
    if (field) field.selector = located.element.selector;
    await this.enforcePolicy(step, step.description, located, "fill");
    // One read of the field serves the radio check, the generator and the password mark.
    let described: Promise<FieldFacts | null> | undefined;
    const describe = (): Promise<FieldFacts | null> => (described ??= (async () => {
      try {
        return (await this.recorder.describeField?.(this.page, located.element.selector)) ?? null;
      } catch (err) {
        this.rethrowIfFatal(err);
        return null;
      }
    })());
    const radio = this.recorder.check !== undefined && step.kind !== "search" && step.inputRef?.source !== "secret" && located.info.role === "radio"
      && (await describe())?.type === "radio";
    const generated = provided === null && !radio ? await this.generatedInput(step, located, describe) : null;
    const value = provided ?? generated?.value ?? "";

    await this.reserve();
    const startedAt = this.ctx.now();
    const base = {
      plannedStepId: step.id,
      kind: "fill" as const,
      instruction: step.description,
      element: located.ref,
      inputRef: step.inputRef ?? null,
      urlBefore: this.url(),
      startedAt,
      ...(generated ? { generatedValue: generated.value, llm: generated.llm } : {}),
    };
    let chose: "select" | "choose" | void = undefined;
    // The scout needs the field read before anything is typed (a field re-rendered afterwards cannot be read again).
    const before = this.deps.recoveryScout ? await describe().catch((err: unknown) => {
      this.rethrowCancelOrBudget(err);
      return null;
    }) : null;
    try {
      if (radio && this.recorder.check) {
        const option = normalizeName(value);
        if (option && ![located.info.name, located.info.text].some((label) => normalizeName(label ?? "") === option)
          && normalizeName(await this.recorder.value?.(this.page, located.element.selector) ?? "") !== option) {
          throw new Error("The located radio button does not match the requested option");
        }
        await this.recorder.check(this.page, located.element.selector);
      } else if (how === "fill") await this.recorder.fill(this.page, located.element.selector, value);
      else chose = await this.recorder.select(this.page, located.element.selector, value);
    } catch (err) {
      this.rethrowIfFatal(err);
      if (this.deps.recoveryScout) this.withhold(value, scoutField(before, how));
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
      return "failed";
    }
    const recorded = await this.record({ ...base, outcome: "SUCCESS", onGoldenPath: true, ...(radio ? { fillMethod: "check" as const } : chose === "choose" ? { fillMethod: "choose" as const } : {}) });
    if (this.deps.recoveryScout && !radio) await this.noteTyped(recorded.id, located.element.selector, value, before, how);
    if (how === "fill" && !radio) this.typed.push({ step, located, value, ...(generated ? { generatedValue: generated.value } : {}) });
    return "ok";
  }

  /**
   * Fills, before the click that submits a form, the form's required fields that are still empty (KI-062): a requirement
   * such as "Fill information" names no field, so the plan fills the ones it knows (email, password) and a registration
   * form with a first name, an address and a country is submitted half empty and rejected. Only for the step's own
   * control, and only when the step submits (`submit`, `login`) or the run typed into that form since the last click:
   * a link inside a form nothing was typed into stays a plain click.
   *
   * Each field gets, in order: the value typed into the field it confirms ("Repeat password"), the run's test data whose
   * key names it, or a generated value (the generator, as for any value nobody provided; a secret for a password field).
   * A required checkbox is checked. Recorded as golden fills of the submit step with `fillMethod`, so the generated test
   * replays them; a field that cannot be recorded or filled is skipped (the form then shows why it was rejected).
   */
  private async completeRequiredFields(step: PlannedStep, located: Located): Promise<void> {
    if (!this.recorder.requiredEmptyFields) return;
    const typed = this.typed.map((t) => t.located.element.selector);
    const scan = await this.recorder.requiredEmptyFields(this.page, located.element.selector, typed).catch((err: unknown) => {
      this.rethrowIfFatal(err);
      return null;
    });
    if (!scan || scan.fields.length === 0) return;
    if (!(step.kind === "submit" || step.kind === "login" || scan.touched)) return;
    for (const field of scan.fields) await this.completeField(step, field);
  }

  private async completeField(step: PlannedStep, field: RequiredField): Promise<void> {
    const read = (await this.recorder.describeField?.(this.page, field.selector).catch(() => null)) ?? null;
    const facts = read ?? NO_FIELD_FACTS;
    const name = fieldName(facts);
    // A hidden checkbox input is checked, and replayed, through the label a visitor clicks (KI-094).
    const target = field.how === "check" ? ((await this.checkTarget(field.selector)) ?? field.selector) : field.selector;
    let ref: ElementRef;
    try {
      ref = await this.recorder.record(this.page, target);
    } catch (err) {
      this.rethrowIfFatal(err);
      return; // nothing the generated test could replay: left as it is
    }
    const instruction =
      field.how === "check"
        ? `Check the required field "${name}" the plan left empty`
        : field.how === "select"
          ? `Choose an option in the required field "${name}" the plan left empty`
          : `Fill the required field "${name}" the plan left empty`;
    const input = field.how === "check" ? null : await this.requiredFieldInput(facts, name, instruction);

    await this.reserve();
    const base = {
      plannedStepId: step.id,
      kind: "fill" as const,
      instruction,
      element: ref,
      inputRef: input?.inputRef ?? { source: "literal" as const, key: "on" },
      urlBefore: this.url(),
      startedAt: this.ctx.now(),
      fillMethod: field.how,
      ...(input?.generatedValue !== undefined ? { generatedValue: input.generatedValue } : {}),
      ...(input?.llm ? { llm: input.llm } : {}),
    };
    try {
      if (field.how === "check") {
        if (!this.recorder.check) throw new Error("recorder: check is not supported");
        await this.recorder.check(this.page, target);
      } else if (field.how === "select") await this.recorder.select(this.page, field.selector, input!.value);
      else await this.recorder.fill(this.page, field.selector, input!.value);
    } catch (err) {
      this.rethrowIfFatal(err);
      if (this.deps.recoveryScout && field.how !== "check") this.withhold(input!.value, scoutField(read, field.how));
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
      return;
    }
    const added = await this.record({ ...base, outcome: "SUCCESS", onGoldenPath: true });
    if (this.deps.recoveryScout && field.how !== "check") await this.noteTyped(added.id, field.selector, input!.value, read, field.how);
    if (field.how === "fill") {
      const element: ObservedElement = { selector: field.selector, description: name, method: "fill", arguments: [] };
      this.typed.push({
        step,
        located: { element, ref, info: { role: null, name, text: null } },
        value: input!.value,
        ...(input!.generatedValue !== undefined ? { generatedValue: input!.generatedValue } : {}),
      });
    }
  }

  /** The one control next to located text (KI-096), recorded so the generated test clicks it too; null when none. */
  private async nearbyControl(text: Located): Promise<Located | null> {
    const recorder = this.recorder;
    if (!recorder.nearbyControl) return null;
    try {
      const selector = await recorder.nearbyControl(this.page, text.element.selector);
      if (!selector) return null;
      const [ref, info] = await Promise.all([recorder.record(this.page, selector), recorder.describe(this.page, selector)]);
      return { element: { ...text.element, selector }, ref, info };
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  /** The label to check a checkbox through when a click cannot land on its input (KI-094), else null. */
  private async checkTarget(selector: string): Promise<string | null> {
    const { hittable, hittableLabel } = this.recorder;
    if (!hittable || !hittableLabel) return null;
    try {
      return (await hittable(this.page, selector)) ? null : await hittableLabel(this.page, selector);
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  /** The value of a required field the plan left empty: the field it confirms, the run's test data, or a generated one. */
  private async requiredFieldInput(
    facts: FieldFacts,
    name: string,
    instruction: string,
  ): Promise<{ value: string; inputRef: InputRef; generatedValue?: string; llm?: LlmStepUsage | null }> {
    if (CONFIRM_FIELD.test(`${facts.label ?? ""} ${facts.name ?? ""} ${facts.placeholder ?? ""}`)) {
      for (const t of [...this.typed].reverse()) {
        if (!t.step.inputRef) continue;
        const other = await this.recorder.describeField?.(this.page, t.located.element.selector).catch(() => null);
        if (!other || other.type !== facts.type) continue;
        return { value: t.value, inputRef: t.step.inputRef, ...(t.generatedValue !== undefined ? { generatedValue: t.generatedValue } : {}) };
      }
    }
    const key = dataKey(name);
    const data = this.ctx.request.testData;
    const provided = Object.keys(data).find((k) => dataKey(k) === key);
    if (provided !== undefined && facts.type !== "password") {
      return { value: String(data[provided] ?? ""), inputRef: { source: "testData", key: provided } };
    }
    // A required select takes the site's first real option, never the model's pick (KI-064): asked for a country, the
    // model answers the United States, for which the Shopware demo's register form silently refuses to submit; a shop
    // lists the countries it serves first.
    const option = facts.options.find((o) => o.value.trim() !== "")?.value;
    if (option !== undefined) return { value: option, inputRef: { source: "testData", key }, generatedValue: option, llm: null };
    const source = facts.type === "password" ? "secret" : "testData";
    const secretKey = source === "secret" ? (this.ctx.secrets.names.find((n) => dataKey(n) === key) ?? null) : null;
    if (secretKey !== null) {
      const value = this.ctx.secrets.get(secretKey);
      if (value != null) return { value, inputRef: { source: "secret", key: secretKey } };
    }
    const generated = await this.generateFor(source, key, instruction, facts);
    return { value: generated.value, inputRef: { source, key }, generatedValue: generated.value, llm: generated.llm };
  }

  /**
   * Types again, before a click, a value the page emptied after our recorder typed it (2026-10-07): a page still
   * starting up can reset its form (KI-044), and the click would then submit it without the value. Only a field now
   * empty is typed again; one the page reformatted, one gone from the page and a selection are left alone. Recorded
   * as a golden fill of the same planned step, so the generated test types it again at the same point.
   */
  private async retypeCleared(): Promise<void> {
    if (!this.recorder.value) return;
    for (const typed of this.typed) {
      if (typed.value === "") continue;
      const now = await this.recorder.value(this.page, typed.located.element.selector).catch(() => null);
      if (now !== "") continue;
      await this.reserve();
      const base = {
        plannedStepId: typed.step.id,
        kind: "fill" as const,
        instruction: `Fill again, the page cleared it: ${typed.step.description}`,
        element: typed.located.ref,
        inputRef: typed.step.inputRef ?? null,
        urlBefore: this.url(),
        startedAt: this.ctx.now(),
        ...(typed.generatedValue !== undefined ? { generatedValue: typed.generatedValue } : {}),
      };
      try {
        await this.recorder.fill(this.page, typed.located.element.selector, typed.value);
      } catch (err) {
        this.rethrowIfFatal(err);
        await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
        continue;
      }
      await this.record({ ...base, outcome: "SUCCESS", onGoldenPath: true });
    }
  }

  /** The fill's field: the explorer's answer, else, for a secret, the page's only visible password field (KI-001). */
  private async findField(step: PlannedStep): Promise<Located | null> {
    const labelled = await this.byFieldLabel(step);
    if (labelled) return labelled;
    const located = await this.locate(step, step.description);
    if (located || step.inputRef?.source !== "secret") return located;
    return this.onlyPasswordField(step);
  }

  /**
   * When a fill finds no field on the page: the link or button that opens its page or form, clicked (policy-checked,
   * a recorded act), then the field looked for there. Once per attempt; null when nothing opens it or the field is
   * still missing, an Attempt when the click itself did not succeed.
   */
  private async openForm(step: PlannedStep): Promise<Located | null | Exclude<Attempt, "ok">> {
    const instruction = `Find the link or button that opens the page or form with the field for: ${step.description}`;
    const way = await this.locate(step, instruction);
    if (!way) return null;
    // A link to the page already open opens nothing new; following it only reloads the page and empties the form
    // being filled (KI-101: the header's Register link on /register).
    const before = this.url();
    const destination = await this.recorder.linkDestination?.(this.page, way.element.selector).catch((err: unknown) => {
      this.rethrowIfFatal(err);
      return null;
    });
    if (destination && sameDocument(destination, before)) return null;
    const typed = this.typed;
    const clicked = await this.click(step, instruction, way);
    if (clicked !== "ok") return clicked;
    // Still on the same page, the click may have reset the form (a button that re-renders it): what was typed before
    // it and is now empty is typed again. On another page the same selectors may name other fields, so not there.
    if (sameDocument(this.url(), before)) {
      this.typed = typed;
      await this.retypeCleared();
    }
    return this.findField(step);
  }

  /**
   * The page's only visible password field, located deterministically and recorded as an `observe` without a model
   * call; null when there is not exactly one. Only for a fill that types a secret: our recorder still types it, and
   * the action policy still checks the field.
   */
  private async onlyPasswordField(step: PlannedStep): Promise<Located | null> {
    let ref: ElementRef;
    let info: Located["info"];
    try {
      ref = await this.recorder.record(this.page, PASSWORD_FIELD);
      info = await this.recorder.describe(this.page, PASSWORD_FIELD);
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
    await this.reserve();
    await this.record({
      plannedStepId: step.id,
      kind: "observe",
      instruction: `${step.description} (the page's only password field)`,
      urlBefore: this.url(),
      startedAt: this.ctx.now(),
      outcome: "SUCCESS",
      element: ref,
      llm: null,
    });
    return { element: { selector: PASSWORD_FIELD, description: "the page's only password field", method: "fill", arguments: [] }, ref, info };
  }

  /** The notifications the page shows now (KI-059); null when they cannot be read (then only a named one is captured). */
  private async notificationBaseline(): Promise<string[] | null> {
    if (!this.recorder.notificationTexts) return null;
    return this.recorder.notificationTexts(this.page).catch((err: unknown) => {
      this.rethrowIfFatal(err);
      return null;
    });
  }

  private async readEarlyCheckpoint(step: PlannedStep, stepId: string, before: readonly string[] | null = null) {
    await this.reserve();
    const checkpoint = step.checkpoint!;
    const requests = this.input.requirement.facts.filter((f) => f.checkpoint === checkpoint);
    const facts = new Map<string, ObservedFact>();
    for (const request of requests) {
      const fact = await this.recorder.captureEarlyFact?.(this.page, request, this.input.requirement.criteria, stepId, before).catch((err: unknown) => {
        this.rethrowIfFatal(err);
        return null;
      });
      if (fact) facts.set(request.key, this.scoutFact(fact));
    }
    // Keep evidence from the same moment as a transient reading, before any slow extraction/lookup.
    const artifacts = facts.size > 0 ? await this.screenshot(`${checkpoint}.png`, `at checkpoint ${checkpoint}`) : null;
    return { stepId, facts, artifacts };
  }

  /** The next checkpoint's notifications, read right after the action that may show them (KI-059, KI-102). */
  private async captureEarly(next: PlannedStep, before: readonly string[] | null): Promise<void> {
    const early = await this.readEarlyCheckpoint(next, newStepId(), before);
    if (early.facts.size > 0) this.earlyCheckpoints.set(next.id, early);
  }

  /** Whether every reading a checkpoint step asks for was already taken early. */
  private checkpointCaptured(step: PlannedStep | undefined): boolean {
    if (step?.kind !== "capture_checkpoint" || !step.checkpoint) return false;
    const early = this.earlyCheckpoints.get(step.id);
    if (!early) return false;
    const requests = this.input.requirement.facts.filter((f) => f.checkpoint === step.checkpoint);
    return requests.length > 0 && requests.every((r) => early.facts.has(r.key));
  }

  private scoutFact(fact: ObservedFact): ObservedFact {
    return this.scoutMayHaveChangedSite ? { ...fact, affectedByRecoveryScout: true } : fact;
  }

  private async checkpoint(step: PlannedStep): Promise<Attempt> {
    await this.reserve();
    // The site's own server error page (KI-074): looked at once more after the network is quiet, then marked.
    const siteError = await this.siteError();
    const checkpoint = step.checkpoint!;
    const requests = this.input.requirement.facts.filter((f) => f.checkpoint === checkpoint);
    const prepared = this.earlyCheckpoints.get(step.id);
    const capture = prepared ?? await this.readEarlyCheckpoint(step, newStepId());
    if (capture.facts.size > 0) this.earlyCheckpoints.set(step.id, capture);
    const { stepId, facts: early, artifacts: earlyArtifacts } = capture;
    for (const request of requests) {
      const mode = this.modeFor(request);
      if (early.has(request.key) || !mode || !this.recorder.captureNamedFact) continue;
      const bound = await this.recorder.captureNamedFact(this.page, request, mode, stepId).catch((err: unknown) => {
        this.rethrowIfFatal(err);
        return null;
      });
      if (bound) early.set(request.key, this.scoutFact(bound));
    }
    const remaining = requests.filter((r) => !early.has(r.key));

    let values: Record<string, FactValue> = {};
    if (remaining.length > 0) {
      const extracted = await this.extract(step, remaining);
      if (!extracted) return "failed";
      values = extracted;
    }

    const captured: ObservedFact[] = [this.scoutFact(urlFact(this.page, { checkpoint, stepId }))];
    for (const request of requests) {
      const observed = early.get(request.key);
      if (observed) {
        captured.push(observed);
        continue;
      }
      const mode = this.modeFor(request);
      let element: ElementRef | null = null;
      if (mode) {
        this.locateTimedOut = false;
        element = (await this.locate(step, this.locateInstruction(request)))?.ref ?? null;
        // A list's container not found: once more, as the element that shows it (KI-001). Not after the explorer timed
        // out: a second lookup on the same page only times out again (KI-102: 72 s and 74 s on demowebshop's mini-cart).
        if (!element && request.valueType === "string_list" && !this.locateTimedOut) element = (await this.locate(step, `Find the element that shows: ${request.description}`))?.ref ?? null;
      }
      const capture = (modelValue: FactValue) =>
        this.recorder.captureFact(this.page, { key: request.key, checkpoint, stepId, modelValue, element, mode, description: request.description }).catch((err: unknown) => {
          this.rethrowIfFatal(err);
          return factFromReadings({ key: request.key, checkpoint, stepId, modelValue, dom: null });
        });
      let fact = await capture(values[request.key] ?? null);
      // The located element has nothing to read (e.g. the Cart link for "number in the cart badge", KI-001): look once
      // more for the element that shows the value itself; the reading must still equal the model's (D2).
      if (mode && fact.provenance === "MODEL_EXTRACTED" && fact.modelValue !== null && fact.read && (fact.domValue === null || fact.domValue === "")) {
        const own = await this.locate(step, `Find the element whose own text shows it, not a link or button that leads to it: ${request.description}`);
        if (own) {
          element = own.ref;
          fact = await capture(values[request.key] ?? null);
        }
      }
      // The model's answer and the element it located disagree, and the element shows a value: the model said "not
      // shown" (KI-001), or it read the page before it finished loading — a cart drawer read as empty while its line
      // item rendered, a results list read as missing (KI-071; the extract runs before the element is located and read).
      // Once the network is quiet, ask for that value once more, alone; the DOM reading must still equal the answer (D2),
      // so a value the two keep disagreeing on stays MODEL_EXTRACTED.
      if (fact.provenance === "MODEL_EXTRACTED" && shows(fact.domValue)) {
        await this.page.waitForLoadState("networkidle", { timeout: NETWORK_QUIET_TIMEOUT_MS }).catch(() => {});
        const again = await this.extract(step, [request]);
        const value = again?.[request.key];
        if (value !== null && value !== undefined && !factValuesEqual(value, fact.modelValue ?? null)) fact = await capture(value);
      }
      // A count of listed items ("Number of products listed in the search results") that no element shows as a number
      // (KI-071): count the list container's items; the count must equal the model's answer (D2).
      if (fact.provenance === "MODEL_EXTRACTED" && request.valueType === "number" && typeof fact.modelValue === "number" && ITEM_COUNT.test(request.description)) {
        const list = await this.locate(step, `Find the list or container whose items are counted: ${request.description}`);
        if (list) {
          const counted = await this.recorder
            .captureFact(this.page, { key: request.key, checkpoint, stepId, modelValue: fact.modelValue, element: list.ref, mode: "count", description: request.description })
            .catch((err: unknown) => {
              this.rethrowIfFatal(err);
              return null;
            });
          if (counted?.provenance === "DOM_VERIFIED") fact = counted;
        }
      }
      captured.push(this.scoutFact(fact));
    }

    await this.reserve();
    const startedAt = this.ctx.now();
    const urlBefore = this.url();
    const artifactIds = earlyArtifacts ?? await this.screenshot(`${checkpoint}.png`, `at checkpoint ${checkpoint}`);
    await this.record({
      id: stepId,
      plannedStepId: step.id,
      kind: "checkpoint",
      instruction: `Capture checkpoint ${checkpoint}`,
      urlBefore,
      outcome: "SUCCESS",
      onGoldenPath: true,
      startedAt,
      artifactIds,
      ...(siteError ? { siteError } : {}),
    });
    for (const fact of captured) await this.saveFact(fact);
    this.earlyCheckpoints.delete(step.id);
    return "ok";
  }

  /** One `extract` of these facts' model values, recorded; null when it failed (recorded FAILED). */
  private async extract(step: PlannedStep, requests: readonly FactRequest[]): Promise<Record<string, FactValue> | null> {
    await this.reserve();
    const startedAt = this.ctx.now();
    const instruction = [
      "Read these values from the current page: the text the page shows, never element ids. Use null for a value that is not shown.",
      ...(requests.some((r) => r.valueType === "string_list") ? [LIST_IN_PLACE_RULE] : []),
      ...requests.map((r) => `- ${r.key}: ${r.description} (${r.valueType})`),
      STEP_SAYS_WHERE_RULE,
      `The step: ${step.description}`,
    ].join("\n");
    const schema = z.object(Object.fromEntries(requests.map((r) => [r.key, valueSchema(r.valueType)])));
    const base = { plannedStepId: step.id, kind: "extract" as const, instruction, urlBefore: this.url(), startedAt };
    try {
      const extracted = await this.session.extract(this.redactString(instruction), schema);
      await this.record({ ...base, outcome: "SUCCESS", llm: extracted.llm });
      return extracted.data as Record<string, FactValue>;
    } catch (err) {
      this.rethrowIfFatal(err);
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
      return null;
    }
  }

  /**
   * Judges unclear criteria on the page as it is now (2026-10-07): one page scan (its structure and visible text) and
   * one screenshot of the screen (the visual check, kept as the criteria's evidence), then one `judge` step per
   * criterion with the model's judgment (FAILED when the model fails: the criterion stays inconclusive). Off the golden
   * path: the generated test never replays it.
   */
  private async judgeCriteria(step: PlannedStep | null, criteria: readonly AcceptanceCriterion[]): Promise<void> {
    if (!this.judge || criteria.length === 0) return;
    await this.reserve();
    await this.page.waitForLoadState("load", { timeout: LOAD_SETTLE_TIMEOUT_MS }).catch(() => {});
    const inventory = await this.readInventory();
    const text = await this.visibleText();
    const ids = criteria.map((c) => c.id).join(", ");
    const shot = await this.capture(`judge-${criteria[0]!.id}.png`, `to judge ${ids}`, false);
    for (const criterion of criteria) {
      await this.reserve();
      const startedAt = this.ctx.now();
      const urlBefore = this.url();
      const base = {
        plannedStepId: step?.id ?? null,
        kind: "judge" as const,
        instruction: `Judge ${criterion.id} from what the page shows: ${criterion.statement}`,
        urlBefore,
        startedAt,
        artifactIds: shot.artifactIds,
      };
      try {
        const out = await this.judge.judge({
          requirement: this.input.requirement.originalText,
          criterion,
          stepDescription: step?.description ?? null,
          url: urlBefore,
          inventory,
          text,
          screenshot: shot.png,
          runId: this.ctx.runId,
          signal: this.input.budget,
          deadlineAt: this.ctx.deadlineAt,
          redact: this.ctx.redact,
        });
        await this.record({ ...base, outcome: "SUCCESS", llm: out.llm, judgment: { criterionId: criterion.id, ...out.judgment } });
      } catch (err) {
        this.rethrowIfFatal(err);
        await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
      }
    }
  }

  /** The page's visible text for the judge (redacted, clipped); empty when it cannot be read. */
  private async visibleText(): Promise<string> {
    try {
      const text: unknown = await this.page.evaluate(VISIBLE_TEXT_SCRIPT);
      return typeof text === "string" ? String(this.ctx.redact(text)).slice(0, JUDGE_TEXT_MAX_CHARS) : "";
    } catch {
      return "";
    }
  }

  /** The page's structure for the judge (redacted); null when it cannot be read. */
  private async readInventory(): Promise<PageInventory | null> {
    try {
      return toPageInventory(parseRawInventory(await this.page.evaluate(INVENTORY_SCRIPT)), this.ctx.redact);
    } catch {
      return null;
    }
  }

  /** Polls for the step's element; whether it appeared or not, exploration goes on (see the header). */
  private async waitFor(step: PlannedStep): Promise<void> {
    this.cacheWrites = [];
    const expected = waitedCheckoutSection(step.description);
    for (let poll = 0; poll < WAIT_FOR_POLLS; poll++) {
      const active = expected ? await this.checkoutSection() : null;
      if (active && expected === active.name) {
        await this.reserve();
        await this.record({ plannedStepId: step.id, kind: "observe", instruction: step.description, urlBefore: this.url(),
          outcome: "SUCCESS", startedAt: this.ctx.now() });
        return;
      }
      if (!active && await this.locate(step, step.description)) return this.writeCache();
      if (active && poll === WAIT_FOR_POLLS - 1) {
        await this.reserve();
        await this.record({ plannedStepId: step.id, kind: "observe", instruction: step.description, urlBefore: this.url(),
          outcome: "FAILED", error: `The open checkout section is ${active.name}.`, startedAt: this.ctx.now() });
      }
      if (poll < WAIT_FOR_POLLS - 1) {
        try {
          await sleep(this.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, this.input.budget);
        } catch (err) {
          this.rethrowIfFatal(err);
        }
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Building blocks
  // -------------------------------------------------------------------------------------------

  /**
   * `observe` → first element → ElementRef + accessibility facts. Recorded as an `observe` step. With the
   * cache, a verified earlier lookup replaces the `observe` (see the header).
   */
  private async locate(step: PlannedStep, instruction: string, retried = false): Promise<Located | null> {
    await this.reserve();
    const startedAt = this.ctx.now();
    const base = { plannedStepId: step.id, kind: "observe" as const, instruction, urlBefore: this.url(), startedAt };
    const cacheAt = this.deps.cache ? observeCacheKey(this.url(), this.redactString(instruction)) : null;
    if (cacheAt) {
      const recheck = (this.deps.random ?? Math.random)() < (this.deps.cacheRecheckRate ?? CACHE_RECHECK_RATE);
      const hit = recheck ? null : await this.fromCache(cacheAt.key);
      if (hit) {
        await this.record({
          ...base,
          outcome: "SUCCESS",
          element: hit.ref,
          llm: { model: this.ctx.llm?.model ?? "cache", inputTokens: 0, outputTokens: 0, cacheHit: true },
        });
        return hit;
      }
    }
    let observed;
    try {
      observed = await this.session.observe(this.redactString(instruction));
    } catch (err) {
      this.rethrowIfFatal(err);
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
      if (/\btimed out\b/i.test(firstLine(err))) this.locateTimedOut = true;
      // The explorer lost the page for a moment (KI-051): not "nothing here", which would start a recovery that
      // navigates away. Once the page settles, look once more.
      if (err instanceof ExplorerTransientError && !retried) {
        await this.settle();
        return this.locate(step, instruction, true);
      }
      return null;
    }
    const element = observed.elements[0];
    if (!element) {
      await this.record({ ...base, outcome: "FAILED", error: "No matching element found", llm: observed.llm });
      return null;
    }
    let ref: ElementRef;
    let info: Located["info"];
    let action: string | undefined;
    try {
      ref = await this.recorder.record(this.page, element.selector);
      info = await this.recorder.describe(this.page, element.selector);
      if (cacheAt) action = await this.recorder.action?.(this.page, element.selector);
    } catch (err) {
      this.rethrowIfFatal(err);
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err), llm: observed.llm });
      return null;
    }
    await this.record({ ...base, outcome: "SUCCESS", element: ref, llm: observed.llm });
    if (cacheAt) {
      const entry = this.ctx.redact({ selector: element.selector, description: element.description, method: element.method, element: ref, action }) as CachedElement;
      this.cacheWrites.push({ key: cacheAt.key, where: cacheAt.where, entry });
    }
    return { element, ref, info };
  }

  /** A cached lookup that still holds on this page, or null (a miss, a stale entry, or a failing cache). */
  private async fromCache(key: string): Promise<Located | null> {
    const cache = this.deps.cache!;
    let cached: CachedElement | null;
    try {
      cached = await cache.get(key);
    } catch {
      return null;
    }
    if (!cached) return null;
    try {
      const ref = await this.recorder.record(this.page, cached.selector);
      const chosen = (r: ElementRef) => JSON.stringify([r.candidates[r.chosenIndex], r.framePath]);
      if (chosen(ref) !== chosen(cached.element)) return null;
      // Same locator, but does it still do the same thing? An entry from before KI-032 has no action: a miss.
      if (this.recorder.action) {
        if (cached.action === undefined) return null;
        if (this.ctx.redact(await this.recorder.action(this.page, cached.selector)) !== cached.action) return null;
      }
      const info = await this.recorder.describe(this.page, cached.selector);
      cache.touch(key).catch(() => {});
      const element: ObservedElement = { selector: cached.selector, description: cached.description, method: cached.method, arguments: [] };
      return { element, ref, info };
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  /** Writes the lookups of a planned step that succeeded; a failing write is ignored. */
  private async writeCache(): Promise<void> {
    const writes = this.cacheWrites;
    this.cacheWrites = [];
    for (const w of writes) await this.deps.cache?.put(w.key, w.where, w.entry).catch(() => {});
  }

  /**
   * Checked against the observed element before acting (the element acted on is the one checked). Without
   * destructive actions allowed, a destructive element or a step the planner flagged destructive is blocked.
   * With them allowed, a destructive element is acted on only by a destructive step (flagged, or worded as
   * one), so a page cannot turn a harmless step into a destructive one.
   */
  private async enforcePolicy(step: PlannedStep, instruction: string, located: Located, kind: "act" | "fill"): Promise<void> {
    const match = assertActionAllowed(
      { instruction, elementRole: located.info.role, elementName: located.info.name, elementText: located.info.text },
      DENY_DESTRUCTIVE,
    );
    const error = this.policy.allowDestructive
      ? !match.allowed && !isDestructiveStep(step)
        ? "The element is destructive but the planned step is not"
        : null
      : !match.allowed
        ? `Matches destructive term "${match.matched}"`
        : step.destructive
          ? "The planner marked this step destructive"
          : null;
    if (error === null) return;
    await this.reserve();
    await this.record({
      plannedStepId: step.id,
      kind,
      instruction,
      element: located.ref,
      inputRef: kind === "fill" ? (step.inputRef ?? null) : null,
      urlBefore: this.url(),
      outcome: "BLOCKED_BY_POLICY",
      blockReason: "DESTRUCTIVE_ACTION_NOT_AUTHORIZED",
      error,
      startedAt: this.ctx.now(),
    });
    throw new Stop("BLOCKED_BY_POLICY");
  }

  /** What `actOn` replays: never the model's arguments, and only value-free methods. */
  private safeAction(element: ObservedElement, kind: PlannedStep["kind"], how: "click" | "press_enter" = "click"): ObservedElement {
    if (how === "press_enter") {
      return this.ctx.redact({ selector: element.selector, description: element.description, method: "press", arguments: ["Enter"] }) as ObservedElement;
    }
    const method = kind === "other" && element.method && SAFE_OTHER_METHODS.has(element.method) ? element.method : "click";
    return this.ctx.redact({ selector: element.selector, description: element.description, method, arguments: [] }) as ObservedElement;
  }

  /**
   * The link a step names in quotes ("Click the 'Grills' link") when neither it nor a way to it can be found (R3): e.g.
   * inside a closed side menu, which the explorer does not see. Its same-origin URL is read from the page's DOM (the
   * link's aria-label, its text or its first text, e.g. a category name above its description) and opened with a
   * navigate step, which the generated test replays as a `goto`. Only when the step clicks that link (namesControl),
   * exactly one URL matches, the host is allowed and the link is not destructive; otherwise the step fails as before.
   */
  private async followDiscoveryRoute(step: PlannedStep): Promise<Attempt | null> {
    if (this.routeTried.has(step.id) || step.destructive) return null;
    if ((this.input.discoveryRoutes ?? []).length === 0 && !this.deps.findRoutes) return null;
    this.routeTried.add(step.id);
    if (!assertActionAllowed({ instruction: step.description }, DENY_DESTRUCTIVE).allowed) return null;
    const where = {
      current: this.url(), targetUrl: this.ctx.request.targetUrl, additionalAllowedHosts: this.ctx.request.options.additionalAllowedHosts,
    };
    let url = chooseRouteUrl([...(this.input.discoveryRoutes ?? []), ...this.liveRoutes], step.description, where);
    // No stored route fits: ask Browser Use once per run for routes to this step (a short, quiet job).
    if (!url && this.deps.findRoutes && !this.liveRoutesAsked) {
      this.liveRoutesAsked = true;
      this.liveRoutes = await this.deps.findRoutes(step.description).catch((err: unknown) => {
        this.rethrowIfFatal(err);
        return [];
      });
      url = chooseRouteUrl(this.liveRoutes, step.description, where);
    }
    if (!url) return null;
    return this.navigate(url, step, true);
  }

  private async linkByName(step: PlannedStep): Promise<Attempt> {
    const names = quotedNames(step.description).filter((n) => namesControl(step.description, n));
    if (names.length === 0) return "failed";
    const wanted = names.map((n) => n.toLowerCase().replace(/\s+/g, " ").trim());
    const hrefs = await this.page
      .evaluate((want: string[]) => {
        const out: string[] = [];
        for (const a of Array.from(document.querySelectorAll("a[href]"))) {
          const walker = document.createTreeWalker(a, NodeFilter.SHOW_TEXT);
          let first = "";
          for (let n = walker.nextNode(); n && !first; n = walker.nextNode()) first = (n.textContent ?? "").replace(/\s+/g, " ").trim();
          const texts = [a.getAttribute("aria-label") ?? "", a.textContent ?? "", first].map((t) => t.replace(/\s+/g, " ").trim().toLowerCase());
          if (texts.some((t) => t !== "" && want.includes(t))) out.push((a as HTMLAnchorElement).href);
        }
        return out;
      }, wanted)
      .catch(() => [] as string[]);
    const start = new URL(this.ctx.request.targetUrl);
    const urls = [...new Set(hrefs)].filter((href) => {
      try {
        const url = new URL(href);
        return /^https?:$/.test(url.protocol) && isAllowedPageHost(url, start, this.ctx.request.options.additionalAllowedHosts);
      } catch {
        return false;
      }
    });
    if (urls.length !== 1) return "failed";
    const allowed = assertActionAllowed({ instruction: step.description, elementRole: "link", elementName: names[0]! }, DENY_DESTRUCTIVE).allowed;
    if (!allowed) return "failed";
    return this.navigate(urls[0]!, step);
  }

  /**
   * The way to a step's control, chosen by number from the page's clickable controls (wayThereCandidates) and recorded as
   * an `observe` with the model's usage. Null: the model chose none (or nothing is listed). Undefined: it could not be
   * asked (no chooser, or the controls could not be read), so the explorer's free-text lookup runs. Model errors propagate,
   * as the judge's do.
   */
  private async chooseWayThere(step: PlannedStep): Promise<{ located: Located; instruction: string } | null | undefined> {
    if (!this.wayThere) return undefined;
    let raw: unknown;
    try {
      raw = await this.page.evaluate(CANDIDATES);
    } catch {
      return undefined;
    }
    const parsed = z.array(CandidateSchema).max(100).safeParse(raw);
    if (!parsed.success) return undefined;
    const available = wayThereCandidates(parsed.data, this.ctx);
    const view = JSON.stringify([step.id, this.url(), parsed.data.map(({ label, selector, kind }) => [label, selector, kind])]);
    const tried = this.wayTried.get(view) ?? new Set<string>();
    const candidates = available.filter(({ selector }) => !tried.has(selector));
    if (candidates.length === 0) return null;
    await this.reserve();
    const instruction = `By index: the way to: ${step.description}`;
    const base = { plannedStepId: step.id, kind: "observe" as const, instruction, urlBefore: this.url(), startedAt: this.ctx.now() };
    let choice;
    try {
      choice = await this.wayThere.choose({
        page: await this.pageContext.capture(this.lastViewport, this.input.budget),
        goal: this.redactString(step.description),
        url: this.url(),
        candidates: candidates.map((c, index) => ({ index, label: this.redactString(c.label) })),
        runId: this.ctx.runId,
        signal: this.input.budget,
        deadlineAt: this.ctx.deadlineAt,
        redact: this.ctx.redact,
      });
    } catch (err) {
      this.rethrowIfFatal(err);
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err) });
      return undefined;
    }
    const picked = choice.index === null ? undefined : candidates[choice.index];
    if (!picked) {
      await this.record({ ...base, outcome: "FAILED", error: "No control on this page leads there", llm: choice.llm });
      return null;
    }
    try {
      const [ref, info] = await Promise.all([this.recorder.record(this.page, picked.selector), this.recorder.describe(this.page, picked.selector)]);
      tried.add(picked.selector);
      this.wayTried.set(view, tried);
      await this.record({ ...base, element: ref, outcome: "SUCCESS", llm: choice.llm });
      return { located: { element: { selector: picked.selector, description: picked.label, method: "click", arguments: [] }, ref, info }, instruction };
    } catch (err) {
      this.rethrowIfFatal(err);
      await this.record({ ...base, outcome: "FAILED", error: firstLine(err), llm: choice.llm });
      return undefined;
    }
  }

  /**
   * The step's named control when exactly one reachable element has that role and exact name (exactNamedControl), recorded
   * as an `observe` with no model usage; null otherwise (the explorer is asked then).
   */
  private async byExactName(step: PlannedStep): Promise<Located | null> {
    const named = namedControl(step.description);
    const scoped = scopedAction(step.description);
    const section = expandableSection(step.description);
    const startedAt = this.ctx.now();
    const urlBefore = this.url();
    try {
      let located: Located | null = null;
      if (scoped || section) {
        located = scoped ? await this.byScopedName(scoped.label, scoped.name) : await this.byScopedName(section!);
      } else if (named && this.recorder.exactControl) {
        const literal = await this.recorder.exactControl(this.page, named.name, named.roles);
        const counted = CONTROL_COUNT.exec(named.name)?.[1];
        const selector = literal ?? (counted ? await this.recorder.exactControl(this.page,
          new RegExp(`^${counted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s+\\d+\\s*/\\s*\\d+$`, "iu"), named.roles) : null);
        if (selector) {
          const [ref, info] = await Promise.all([this.recorder.record(this.page, selector), this.recorder.describe(this.page, selector)]);
          located = { element: { selector, description: named.name, method: "click", arguments: [] }, ref, info };
        }
      }
      if (!located) return null;
      await this.reserve();
      await this.record({ plannedStepId: step.id, kind: "observe", instruction: `By name: ${step.description}`, element: located.ref, urlBefore, outcome: "SUCCESS", startedAt, llm: null });
      return located;
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  /**
   * The field a fill step names by its label ("Fill the 'First name' field", "Select the option in the 'Country'
   * dropdown"), when exactly one reachable field has that accessible name, a trailing ":" or "*" allowed (KI-102: each
   * model lookup took 12–44 s on demowebshop's checkout). Recorded as an `observe` with no model usage; null otherwise
   * (the explorer is asked then).
   */
  private async byFieldLabel(step: PlannedStep): Promise<Located | null> {
    const label = fieldLabel(step.description);
    if (!label || !this.recorder.exactControl) return null;
    const startedAt = this.ctx.now();
    const urlBefore = this.url();
    try {
      const name = new RegExp(`^\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[:*]?\\s*\\*?\\s*$`, "iu");
      const selector = await this.recorder.exactControl(this.page, name, FIELD_ROLES);
      if (!selector) return null;
      const [ref, info] = await Promise.all([this.recorder.record(this.page, selector), this.recorder.describe(this.page, selector)]);
      await this.reserve();
      await this.record({ plannedStepId: step.id, kind: "observe", instruction: `By label: ${step.description}`, element: ref, urlBefore, outcome: "SUCCESS", startedAt, llm: null });
      return { element: { selector, description: label, method: "fill", arguments: [] }, ref, info };
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  /** The reachable control of the role and name the step names (namedControl), or null (KI-072). */
  private async byName(step: PlannedStep): Promise<Located | null> {
    const recorder = this.recorder;
    const scoped = scopedAction(step.description);
    if (scoped && recorder.controlBesideLabel) return this.byScopedName(scoped.label, scoped.name);
    const named = namedControl(step.description);
    if (!named || !recorder.namedControl) return null;
    try {
      const confirm = /^confirm\s+(?:the\s+)?(\S+\s+.+)$/i.exec(named.name)?.[1];
      const exact = await recorder.namedControl(this.page, named.name, named.roles);
      const selector = exact ?? (confirm ? await recorder.namedControl(this.page, confirm, named.roles) : null);
      if (!selector) return null;
      const [ref, info] = await Promise.all([recorder.record(this.page, selector), recorder.describe(this.page, selector)]);
      if (!exact && confirm) {
        const prefix = normalizeName(confirm);
        const labels = [info.name, info.text].map((label) => normalizeName(label ?? ""));
        if (!labels.some((label) => label === prefix || label.startsWith(`${prefix} `))) return null;
      }
      return { element: { selector, description: named.name, method: "click", arguments: [] }, ref, info };
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  private async byScopedName(label: string, name?: string): Promise<Located | null> {
    try {
      const action = name && normalizeName(name);
      const selector = await this.recorder.controlBesideLabel?.(this.page, label, action ? [action, action.split(" ")[0]!] : undefined);
      if (!selector) return null;
      const [ref, info] = await Promise.all([this.recorder.record(this.page, selector), this.recorder.describe(this.page, selector)]);
      return { element: { selector, description: name ?? label, method: "click", arguments: [] }, ref, info };
    } catch (err) {
      this.rethrowIfFatal(err);
      return null;
    }
  }

  /**
   * The control the step names, when the located element is another one (KI-072): "Click the 'Add to wishlist' button"
   * came back as the header's "wishlist" link, whose click opened the wishlist and added nothing. A step that names its
   * control (in quotes, or followed by a control word: namedControl) is checked against the located element's
   * accessible name and text. When neither contains that name, the first reachable element of the named role (a button
   * or link for "icon", "menu" and the like) whose name contains it is used instead, re-recorded for the generated test.
   * When the page has none, the located element is not the step's control: null (nothing found). An element with no
   * name or text at all (an unlabelled icon button) cannot be told apart and is kept.
   */
  private async namedTarget(step: PlannedStep, located: Located): Promise<Located | null> {
    const scoped = scopedAction(step.description);
    if (scoped && this.recorder.controlBesideLabel) {
      const match = await this.byScopedName(scoped.label, scoped.name);
      if (match) return match;
      const want = normalizeName(scoped.name);
      return [located.info.name, located.info.text].some((value) => normalizeName(value ?? "") === want) ? located : null;
    }
    const section = expandableSection(step.description);
    if (section && this.recorder.controlBesideLabel) {
      const match = await this.byScopedName(section);
      if (match) return match;
    }
    const named = namedControl(step.description);
    if (!named) return located;
    const names = [located.info.name, located.info.text].map((t) => normalizeName(t ?? "")).filter((t) => t !== "");
    if (names.length === 0) return located;
    const want = normalizeName(named.name);
    if (names.some((t) => t.includes(want))) return located;
    return this.byName(step);
  }

  /**
   * The element a click should go to (R2): the located one when a click lands on it; otherwise (a carousel's
   * off-screen clone, an element under a banner) the first reachable element its role / test id / label / text
   * candidates match, re-recorded so the generated test replays that one. A hidden checkbox or radio input (a custom
   * control) is clicked through its label first (KI-094): its own candidates all lead back to the hidden input.
   * Unchanged when the recorder cannot tell or there is no such element (the click then fails or succeeds as before).
   */
  private async reachable(located: Located): Promise<Located> {
    const recorder = this.recorder;
    if (!recorder.hittable || !recorder.hittableAlternative) return located;
    try {
      if (await recorder.hittable(this.page, located.element.selector)) return located;
      const selector =
        (await recorder.hittableLabel?.(this.page, located.element.selector)) ?? (await recorder.hittableAlternative(this.page, located.ref));
      if (!selector || selector === located.element.selector) return located;
      const [ref, info] = await Promise.all([recorder.record(this.page, selector), recorder.describe(this.page, selector)]);
      return { element: { ...located.element, selector }, ref, info };
    } catch (err) {
      this.rethrowIfFatal(err);
      return located;
    }
  }

  private modeFor(request: FactRequest): FactReadMode | null {
    if (request.valueType === "boolean") {
      return this.visibleFacts.has(`${request.key}@${request.checkpoint}`) ? "visible" : null;
    }
    return modeForValueType(request.valueType);
  }

  private locateInstruction(request: FactRequest): string {
    return request.valueType === "string_list"
      ? `Find the list or container whose items are: ${request.description} (or the message shown in its place, e.g. that it is empty)`
      : `Find the element that shows: ${request.description}. For a form value, select the input itself, not its label. For a labeled amount, select the value in that label's row, not the label or a different row.`;
  }

  private async settle(): Promise<void> {
    await this.page.waitForLoadState("load", { timeout: LOAD_SETTLE_TIMEOUT_MS }).catch(() => {});
  }

  /**
   * The fetch / XHR / script / document requests the page's own frame starts from now on (a click's, KI-049, KI-058):
   * `settle()` waits until none has been pending for `actionQuietMs` (a route change loads its script, then fetches its
   * data), at most `actionRequestsTimeoutMs` in all, or `submitRequestsTimeoutMs` while a form submission (a request
   * that only reads, GET / HEAD / OPTIONS, is not one) is pending. An iframe's requests (ads) and other resources
   * (images, styles, fonts) are not waited for. `dispose()` stops listening.
   */
  private watchRequests(): { settle(): Promise<void>; dispose(): void } {
    const page = this.page;
    const pending = new Set<PwRequest>();
    const submissions = new Set<PwRequest>();
    const onRequest = (r: PwRequest) => {
      try {
        if (!ACTION_REQUEST_TYPES.has(r.resourceType()) || r.frame() !== page.mainFrame()) return;
        pending.add(r);
        if (!READ_METHODS.has(r.method().toUpperCase())) submissions.add(r);
      } catch {
        // A request without a frame (a service worker's) is not the click's.
      }
    };
    const onDone = (r: PwRequest) => void (pending.delete(r), submissions.delete(r));
    page.on("request", onRequest);
    page.on("requestfinished", onDone);
    page.on("requestfailed", onDone);
    return {
      settle: async () => {
        const started = Date.now();
        const deadline = started + (this.deps.actionRequestsTimeoutMs ?? ACTION_REQUESTS_TIMEOUT_MS);
        const submitDeadline = started + (this.deps.submitRequestsTimeoutMs ?? SUBMIT_REQUESTS_TIMEOUT_MS);
        const quietMs = this.deps.actionQuietMs ?? ACTION_QUIET_MS;
        let quietSince = started;
        for (;;) {
          const now = Date.now();
          if (pending.size > 0) quietSince = now;
          const until = submissions.size > 0 ? Math.max(deadline, submitDeadline) : deadline;
          if (now >= until || now - quietSince >= quietMs) break;
          try {
            await sleep(ACTION_REQUESTS_POLL_MS, this.input.budget);
          } catch (err) {
            this.rethrowIfFatal(err);
            break; // the budget ran out: the next reserve() stops exploration
          }
        }
      },
      dispose: () => {
        page.off("request", onRequest);
        page.off("requestfinished", onDone);
        page.off("requestfailed", onDone);
      },
    };
  }

  /** Before any operation that records a step: cancel, budget. */
  private async reserve(): Promise<void> {
    if (this.ctx.signal.aborted) throw this.ctx.signal.reason;
    if (this.input.budget.aborted) throw new Stop("EXPLORATION_BUDGET_EXHAUSTED");
  }

  /** Before a planned step: the step limit. */
  private startPlanned(): void {
    if (this.plannedCount >= this.max) throw new Stop("STEP_LIMIT_REACHED");
    this.plannedCount++;
  }

  /** Lets policy blocks be handled by the caller; everything else that isn't a step failure propagates. */
  private rethrowIfFatal(err: unknown): void {
    if (this.ctx.signal.aborted) throw this.ctx.signal.reason;
    if (this.input.budget.aborted) throw new Stop("EXPLORATION_BUDGET_EXHAUSTED");
    if (err instanceof Stop) throw err;
    if (err instanceof ExplorerSessionClosedError) throw new BrowserProviderError("The explorer session closed during exploration", { cause: err });
    if (isFatal(err)) throw err;
  }

  private redactString(s: string): string {
    return String(this.ctx.redact(s));
  }

  /**
   * Runs a multi-step execution (a search: fill + submit) with its steps held back, then persists
   * and publishes them in order, each exactly once, with their final golden-path flag: kept only
   * when the whole execution succeeded, otherwise every one of its steps is off the golden path.
   */
  private async asOneExecution(execution: () => Promise<Attempt>): Promise<Attempt> {
    this.held = [];
    let result: Attempt = "failed";
    try {
      result = await execution();
      return result;
    } finally {
      const held = this.held;
      this.held = null;
      for (const step of held) await this.commit(result === "ok" ? step : { ...step, onGoldenPath: false });
    }
  }

  /**
   * A full-page screenshot of the current page (V1.3; the viewport when the full page cannot be taken), stored
   * and announced; [] with `artifact.omitted` when neither can be taken. Cancel, the budget and infrastructure
   * errors propagate.
   */
  private async screenshot(fileName: string, where: string): Promise<string[]> {
    return (await this.capture(fileName, where, true)).artifactIds;
  }

  /** A screenshot, stored and announced: of the full page (else the viewport), or of the viewport only. */
  private async capture(fileName: string, where: string, fullPageFirst: boolean): Promise<{ artifactIds: string[]; png: Buffer | null }> {
    let png: Buffer | null = null;
    for (const fullPage of fullPageFirst ? [true, false] : [false]) {
      try {
        png = await this.session.screenshot({ fullPage });
        break;
      } catch (err) {
        this.rethrowIfFatal(err);
      }
    }
    if (!fullPageFirst) this.lastViewport = png;
    if (!png) {
      await this.ctx.publish({
        type: "artifact.omitted",
        message: `Screenshot ${where} could not be taken`,
        payload: { type: "SCREENSHOT", reason: "The browser could not take the screenshot" },
      });
      return { artifactIds: [], png: null };
    }
    const { artifactId } = await this.deps.store.saveScreenshot({ png, fileName, sensitivity: this.sensitivity });
    await this.ctx.publish({
      type: "artifact.created",
      message: `Screenshot saved ${where}`,
      payload: { artifactId, type: "SCREENSHOT", sensitivity: this.sensitivity },
    });
    return { artifactIds: [artifactId], png };
  }

  private async record(draft: StepDraft): Promise<ExplorationStep> {
    // Capture at recording time, before another browser action (including held multi-action executions).
    // Checkpoints and judgments already captured their evidence; reuse it instead of taking a duplicate.
    if (draft.artifactIds === undefined) {
      const number = this.recordedCount() + 1;
      const artifactIds = draft.outcome === "BLOCKED_BY_POLICY"
        ? await this.screenshot(`blocked-step-${number}.png`, "where exploration was blocked")
        : (await this.capture(`step-${number}.png`, `after step ${number}: ${draft.kind}`, false)).artifactIds;
      draft = { ...draft, artifactIds };
    }
    const step = this.build(draft);
    if (this.held) {
      this.held.push(step);
      return step;
    }
    await this.commit(step);
    return step;
  }

  private build(draft: StepDraft): ExplorationStep {
    const finishedAt = this.ctx.now();
    // Redact first, then truncate: truncating first could cut a secret so the redactor misses it.
    const redacted = this.ctx.redact({
      id: draft.id ?? newStepId(),
      runId: this.ctx.runId,
      index: this.recordedCount(),
      plannedStepId: draft.plannedStepId,
      kind: draft.kind,
      instruction: draft.instruction,
      element: draft.element ?? null,
      inputRef: draft.inputRef ?? null,
      onGoldenPath: draft.onGoldenPath ?? false,
      urlBefore: draft.urlBefore,
      urlAfter: this.url(),
      outcome: draft.outcome,
      blockReason: draft.blockReason ?? null,
      error: draft.error ?? null,
      startedAt: draft.startedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - draft.startedAt.getTime()),
      artifactIds: draft.artifactIds ?? [],
      llm: draft.llm ?? null,
      ...(this.multiScenario ? { scenarioId: this.scenarioId } : {}),
      ...(draft.generatedValue !== undefined ? { generatedValue: draft.generatedValue } : {}),
      ...(draft.fillMethod !== undefined ? { fillMethod: draft.fillMethod } : {}),
      ...(draft.actMethod !== undefined ? { actMethod: draft.actMethod } : {}),
      ...(draft.judgment !== undefined ? { judgment: draft.judgment } : {}),
      ...(draft.judgment !== undefined && this.scoutMayHaveChangedSite ? { affectedByRecoveryScout: true } : {}),
      ...(draft.signInPrompt ? { signInPrompt: true } : {}),
      ...(draft.siteError !== undefined ? { siteError: draft.siteError.slice(0, 200) } : {}),
      ...(draft.discoveryRoute ? { discoveryRoute: true } : {}),
    }) as ExplorationStep;
    return ExplorationStepSchema.parse({
      ...redacted,
      instruction: redacted.instruction.slice(0, 1000),
      error: redacted.error === null ? null : redacted.error.slice(0, 2000),
    });
  }

  /** Persists and publishes a step (once, never updated afterwards). */
  private async commit(step: ExplorationStep): Promise<void> {
    this.steps.push(step);
    if (this.pendingReview) { this.pendingReview.push(step); return; }
    await this.persistStep(step);
  }

  private async persistStep(step: ExplorationStep): Promise<void> {
    await this.deps.store.saveStep(step);
    await this.ctx.publish({
      type: "step.recorded",
      message: `Step ${step.index + 1}: ${step.kind} ${OUTCOME_LABEL[step.outcome]}`,
      payload: { stepId: step.id, index: step.index, kind: step.kind, outcome: step.outcome, blockReason: step.blockReason },
    });
    if (step.review?.verdict === "off_track") await this.ctx.publish({
      type: "step.reviewed", message: `Step ${step.plannedStepId} went off track: reviewing the remaining plan`,
      payload: { stepId: step.id, verdict: "off_track" },
    });
  }

  /** Recorded steps, including those held back by `asOneExecution`. */
  private recordedCount(): number {
    return this.steps.length + (this.held?.length ?? 0);
  }

  private async saveFact(fact: ObservedFact): Promise<void> {
    const safe = ObservedFactSchema.parse(this.ctx.redact(fact));
    await this.deps.store.saveFact(safe);
    this.facts.push(safe);
    await this.ctx.publish({
      type: "fact.observed",
      message: `Fact ${safe.key} captured at ${safe.checkpoint} (${safe.provenance === "DOM_VERIFIED" ? "read from the page" : "model-extracted"})`,
      payload: { key: safe.key, checkpoint: safe.checkpoint, provenance: safe.provenance },
    });
  }
}

/** Runs the plan's scenario and records steps and facts. Always closes the session. */
export async function runExploration(ctx: StageContext, input: ExplorationInput, deps: ExplorationDeps): Promise<ExplorationOutcome> {
  try {
    return await new ExplorationRun(ctx, input, deps).execute();
  } finally {
    await input.session.close().catch(() => {});
  }
}
