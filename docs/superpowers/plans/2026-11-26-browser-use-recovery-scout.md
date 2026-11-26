# Browser Use Recovery Scout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When an exploration step fails and replanning has no answer, run one bounded Browser Use attempt in its own sandbox, on a copy of the target site's session, and turn the route it finds into replanner guidance that Stagehand executes and records, before asking the user.

**Architecture:** New contracts (`recovery.ts`) and a new Python job kind `recovery`, reusing the discovery container, egress proxy and brokered model. Both worker clients get a `RecoveryScoutPort` beside `discover`. `ExplorationRun` gains a `scout()` step between `replan` and `askForHelp`, which feeds `renderRoute(route)` into the existing `replan(..., { guidance })`. Off by default: worker env flag plus a per-tenant Redis flag.

**Tech Stack:** TypeScript (zod, vitest, Playwright/Stagehand), Python 3.12 (pydantic, pytest, browser-use==1.0.6), Redis, Docker.

**Spec:** `docs/superpowers/specs/2026-11-26-browser-use-recovery-scout-design.md`

## Global Constraints

- `browser-use==1.0.6` stays pinned; no upgrade.
- The whole job request stays within `MAX_STDIN_BYTES = 16 * 1024`; the session gets at most 12 KB (`MAX_SESSION_BYTES = 12 * 1024`).
- The session is filtered to the run's target host only. The egress proxy and `allowed_domains` stay single-host.
- Secret-sourced and credential-profile values, password-like fields, and keys equal to a secret name never cross.
- The scout never performs a destructive action, even on runs with `allowDestructiveActions`.
- `MAX_SCOUTS_PER_RUN = 2`; at most 1 scout per scenario; allowance `BROWSER_USE_RECOVERY_SECONDS` defaults to 180 (bounded by `DiscoveryJobSecondsSchema`); skip unless `deadlineAt − now ≥ allowance + 60 s`.
- The scout counts against the run deadline and exploration budget (no `pauseBudgets`).
- A scout-guided replan does not consume `MAX_REPLANS` (`revise(steps, true)`).
- `recoveryScout: null`/absent leaves exploration exactly as today. Every existing test passes unchanged.
- Discovery's clean-run rule (`run.ts:198`) is unchanged. The scout needs no per-run option.
- Default off: `BROWSER_USE_RECOVERY=on` (worker) and Redis key `browser-use:recovery:<tenant>` = enabled. Verified-site runs do not skip the tenant flag.
- `startUrl`, `session` and `values` are never persisted, published in events or logged. Logs carry counts only.

## Review Focus

1. **Parent-domain cookies.** A cookie set for `.shop.example` must cross when the target host is `www.shop.example`; a cookie for `other.example` or `api.shop.example` (host-only) must not. Pinned in Task 5 (`filterSession` tests).
2. **A stuck URL whose query carries a token** (`/checkout?token=abc`) must never appear in `recovery.*` events or warn logs. Pinned in Task 6 (event payload test).
3. **A route that is `found` but useless** (zero steps, or one the replanner rejects) must fall through to `askForHelp`. Pinned in Task 5 (`usableRoute`) and Task 6.
4. **Cancellation during a scout** must abort the job and propagate `CancelledError`, not fall through to `askForHelp`. Pinned in Task 6.
5. **A generated value shared with a secret key** (`testData:password` generated, `secret:password` exists) must not cross. Pinned in Task 5 (`scoutValues` tests).

---

### Task 0: Spike: session injection go/no-go (throwaway)

**Files:**
- Create: `spikes/recovery-session/inject.py` (throwaway)
- Create: `docs/spikes/recovery-session.md` (findings, kept)

**Interfaces:**
- Produces: the exact CDP calls Task 3 uses to set cookies and `localStorage` in a Browser Use 1.0.6 `Browser` before `agent.run`, recorded in `docs/spikes/recovery-session.md`.

- [ ] **Step 1:** Bring up compose (`infra/compose/docker-compose.yml`) with the demo shop. Using Playwright, add an item to the cart, reach checkout, and dump `context.storageState()` to a scratch JSON file.
- [ ] **Step 2:** In `inject.py`, start `browser_use.Browser('chromium', headless=True, allowed_domains=[host])`, apply the cookies through CDP `Storage.setCookies` (or `Network.setCookies`), set `localStorage` by navigating to the origin and evaluating a script, then open the checkout URL. Run it in `DISCOVERY_TARGET_MODE=proxy` with the demo shop as fixture URL on the `vtp-discovery-targets` network.
- [ ] **Step 3:** Verify: the page shows the same cart item, and an HttpOnly session cookie is honored. Record which calls worked, the cookie fields that had to be mapped (`sameSite`, `expires`), and anything that failed.
- [ ] **Step 4:** Write `docs/spikes/recovery-session.md` with a **GO** or **NO-GO** line at the top. On NO-GO, stop the plan and report back. Do not continue to Task 1.
- [ ] **Step 5: Commit** the findings doc only (`git add docs/spikes/recovery-session.md`; message `Record the recovery session-injection spike`). Do not commit `spikes/recovery-session/`.

### Task 1: Contracts: recovery input, route and events

**Files:**
- Create: `packages/contracts/src/recovery.ts`
- Modify: `packages/contracts/src/index.ts` (export), `packages/contracts/src/events.ts` (4 events)
- Test: `packages/contracts/src/recovery.test.ts`

**Interfaces:**
- Produces:
  - `MAX_SESSION_BYTES = 12 * 1024`, `MAX_SCOUTS_PER_RUN = 2`, `DEFAULT_RECOVERY_SECONDS = 180`
  - `RecoverySessionSchema = { cookies: Cookie[] (max 200), origins: { origin: string; localStorage: { name: string; value: string }[] }[] (max 1) }`, where Cookie is Playwright's `storageState` cookie shape (`name, value, domain, path, expires, httpOnly, secure, sameSite`)
  - `RecoveryScoutInputSchema` (strict): `schemaVersion, runId, startUrl` (http(s), no fragment, query allowed, ≤2048), `live?: true`, `session`, `goal` (10–1000, plain text), `done: string[] ≤30`, `failed: { description: string; error: string }`, `remaining: { description: string; destructive: boolean }[] ≤15`, `values: { key: string; field: string; value: string }[] ≤30`, `model?: DiscoveryModelSchema`, `timeoutSeconds?: DiscoveryJobSecondsSchema`. superRefine: `live` iff `startUrl` is https; serialized `session` ≤ `MAX_SESSION_BYTES`.
  - `RecoveryRouteSchema`, exactly as spec §4.3 (`outcome`, `steps` ≤8 with `action|control|valueKey?|option?|path`, `reached?`, `reason?`, `note?`), plus refinements: `steps.length > 0` iff `outcome === "found"`; `reason` required unless `found`.
  - `RecoveryResultSchema = { schemaVersion, runId, status: DiscoveryStatusSchema, reason?: DiscoveryResultReasonSchema, statistics?: DiscoveryStatisticsSchema, route?: RecoveryRoute }` (route present iff `COMPLETED`)
  - `RecoverySkipReasonSchema = z.enum(["no_budget","quota","scenario_limit","run_limit","secret_step","sign_in_step","unsupported_target"])`
  - Events: `recovery.started {scenarioId, stepId, engine:"browser_use"}`, `recovery.completed {scenarioId, stepId, outcome, stepCount, reason?, statistics?, sessionTruncated?: true}`, `recovery.failed {scenarioId, stepId, reason: DiscoveryOutcomeReasonSchema}`, `recovery.skipped {scenarioId, stepId, reason: RecoverySkipReasonSchema}`. `scenarioId` uses the same `/^SC-[1-5]$/` as `plan.revised`.

- [ ] **Step 1: Write failing tests** in `recovery.test.ts`: `accepts a query string in startUrl but rejects a fragment`; `rejects live with an http startUrl`; `rejects a session over 12 KB serialized`; `route found requires steps; not_found requires a reason and no steps`; `route step rejects control text with control characters`; `TestEventSchema parses each recovery.* event and rejects recovery.skipped with reason "other"`.
- [ ] **Step 2:** Run `pnpm --filter @platform/contracts exec vitest run src/recovery.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement `recovery.ts` and the events, reusing `candidateText`'s rule (export it from `discovery.ts` if it isn't exported) and `DiscoveryFixturePathSchema` for route step paths.
- [ ] **Step 4:** Run the test file, then `pnpm --filter @platform/contracts test`. Expected: PASS, including `contracts.test.ts`.
- [ ] **Step 5: Commit** `Add recovery scout contracts and events`.

### Task 2: Python protocol: recovery request and route

**Files:**
- Modify: `apps/browser-use-discovery/src/discovery_service/protocol.py`
- Test: `apps/browser-use-discovery/tests/test_protocol.py`

**Interfaces:**
- Consumes: Task 1's wire shapes (camelCase JSON, mirrored as pydantic models).
- Produces: `RecoveryRequest` (pydantic, mirrors `RecoveryScoutInputSchema`, with `kind: Literal['recovery']`); `parse_recovery_request(raw: bytes) -> RecoveryRequest`; `RouteStep`, `RecoveryRoute` (the agent's `output_model_schema`); `sanitize_route(raw: Any, start_path: str, *, live: bool) -> RecoveryRoute | None` (cleans text with `clean_text`, drops steps whose path isn't a valid path, returns `None` when `found` has no steps left); `RecoveryResponse` with `.wire()` and `.line()` like `DiscoveryResponse`; `parse_job(raw: bytes) -> DiscoveryRequest | RecoveryRequest`, dispatching on `kind` (absent means discovery, so old callers are unchanged).

- [ ] **Step 1: Write failing tests:** `test_parse_job_without_kind_is_discovery`; `test_recovery_request_rejects_session_over_12kb`; `test_recovery_request_round_trips_query_start_url`; `test_sanitize_route_drops_found_without_steps` (→ `None`); `test_sanitize_route_strips_injected_directions` (a control containing "ignore previous instructions" is cleaned by `unsafe_result`/`clean_text`, so it is dropped); `test_recovery_response_line_under_stdout_limit`.
- [ ] **Step 2:** Run `cd apps/browser-use-discovery && uv run pytest tests/test_protocol.py -k "recovery or parse_job" -v`. Expected: FAIL.
- [ ] **Step 3:** Implement the models and functions. `parse_job` enforces `MAX_STDIN_BYTES` as `parse_request` does.
- [ ] **Step 4:** Run `uv run pytest tests/test_protocol.py -v`. Expected: all PASS.
- [ ] **Step 5: Commit** `Add the recovery job to the Browser Use protocol`.

### Task 3: Python runner and launcher: run a recovery job

**Files:**
- Modify: `apps/browser-use-discovery/src/discovery_service/runner.py` (`build_recovery_task`, session injection, recovery branch in `_run`)
- Modify: `apps/browser-use-discovery/src/discovery_service/launcher.py` (`recover()`, the start frame carries `kind`, `session`, recovery fields; `_main_async` dispatches via `parse_job`)
- Test: `apps/browser-use-discovery/tests/test_launcher_unit.py`, `tests/test_container.py` (scripted-model container case)

**Interfaces:**
- Consumes: Task 0's injection calls; Task 2's `RecoveryRequest`, `RecoveryRoute`, `sanitize_route`, `RecoveryResponse`.
- Produces: `async def recover(request: RecoveryRequest, cfg: Config, model: Any = None, ...) -> RecoveryResponse` beside `discover`, same signature shape; `build_recovery_task(start_url: str, goal: str, done: list[str], failed: dict, remaining: list[dict], value_keys: list[str], *, live: bool) -> str`.

- [ ] **Step 1: Write failing tests:**
  - `test_build_recovery_task_lists_destructive_remaining_as_forbidden`: a remaining step `{"description":"Click 'Place order'","destructive":True}` appears under a "Never" rule.
  - `test_build_recovery_task_names_value_keys_not_values`: values are passed to the agent as keys plus fields. The task text never contains a value string.
  - `test_recovery_start_frame_carries_session_and_no_focus`.
  - `test_recover_maps_agent_timeout_to_timeout_reason`.
  - `test_recover_discards_route_matching_destructive_remaining_step`: the scripted model returns a step whose control matches a destructive remaining step. Expect the response route `outcome="not_found"`, `reason="destructive_needed"`.
- [ ] **Step 2:** Run `uv run pytest tests/test_launcher_unit.py -k recover -v`. Expected: FAIL.
- [ ] **Step 3:** Implement. Specifics:
  - Values reach the agent through Browser Use's `sensitive_data` mechanism, keyed by `valueKey`, so the model sees placeholders and not values. If 1.0.6 lacks it, give the agent keys and fields and have a custom fill action resolve values. Record which one you used in a code comment.
  - Inject the session before `agent.run` with the calls from Task 0.
  - `use_vision=False`, `allowed_domains=[host]`, `output_model_schema=RecoveryRoute`.
  - The task text follows spec §4.3's rules verbatim in meaning.
- [ ] **Step 4:** Run `uv run pytest tests/test_launcher_unit.py tests/test_protocol.py -v`, then the scripted container test `uv run pytest tests/test_container.py -k recovery -v` (needs Docker). Expected: PASS.
- [ ] **Step 5: Commit** `Run recovery jobs in the Browser Use sandbox`.

### Task 4: Service endpoint for recovery jobs

**Files:**
- Modify: `apps/browser-use-discovery/src/discovery_service/service.py` (route `POST /internal/v1/recoveries`, `GET /internal/v1/recoveries/{id}`, sharing the job slots, signatures, nonce and idempotency of discoveries)
- Test: `apps/browser-use-discovery/tests/test_service.py`

**Interfaces:**
- Consumes: Task 3's `recover`.
- Produces: the HTTP contract the TS service client (Task 7) calls: the same signing scheme as `/internal/v1/discoveries`, the same job-resource polling, and a body of `RecoveryScoutInputSchema` JSON. The result is `RecoveryResultSchema` JSON.

- [ ] **Step 1: Write failing tests:** `test_recovery_submit_requires_signature`; `test_recovery_and_discovery_share_slots` (one slot busy with a discovery → recovery gets 429/busy); `test_recovery_body_over_16kb_rejected`; `test_recovery_result_polls_like_discovery`.
- [ ] **Step 2:** Run `uv run pytest tests/test_service.py -k recovery -v`. Expected: FAIL.
- [ ] **Step 3:** Implement with `create_app(config, secret, *, runner=discover, recover_runner=recover, slots=1)`.
- [ ] **Step 4:** Run `uv run pytest tests/test_service.py -v`. Expected: PASS.
- [ ] **Step 5: Commit** `Serve recovery jobs from the discovery service`.

### Task 5: Engine: recovery-scout port and pure helpers

**Files:**
- Create: `packages/testing-engine/src/exploration/recovery-scout.ts`
- Modify: `packages/testing-engine/src/exploration/index.ts`, `packages/testing-engine/src/index.ts` (exports)
- Test: `packages/testing-engine/src/exploration/recovery-scout.test.ts`

**Interfaces:**
- Consumes: Task 1's schemas and types.
- Produces:
  - `interface RecoveryScoutPort { scout(input: RecoveryScoutInput, context: { signal: AbortSignal; onProgress?: (steps: number) => Promise<void> }): Promise<RecoveryResult> }`. It throws `DiscoveryPortError` like discovery.
  - `filterSession(state: { cookies: Cookie[]; origins: {origin:string; localStorage:{name:string;value:string}[]}[] }, targetHost: string): { session: RecoverySession; truncated: boolean; cookieCount: number }`. A cookie matches when its domain equals the host, or it starts with `.` and the host ends with it. Only the target origin's `localStorage` is kept. All cookies first, then `localStorage` entries smallest first, while the serialized size is ≤ `MAX_SESSION_BYTES`. If the cookies alone exceed the cap, keep cookies in order until the cap and set `truncated`.
  - `scoutValues(fills: { source: "testData"|"secret"|"literal"; key: string; field: string; value: string }[], secretNames: string[]): RecoveryScoutInput["values"]`. It excludes `source === "secret"`, keys in `secretNames` (case-insensitive), and fields or keys matching `/pass(?:word|code|phrase)?|\bpin\b|\botp\b|one[- ]time|security code|cvv|cvc/i`. Duplicates by key are dropped.
  - `usableRoute(result: RecoveryResult): RecoveryRoute | null`. Returns the route only when `status === "COMPLETED"`, `outcome === "found"` and there is at least one step.
  - `renderRoute(route: RecoveryRoute): string`. Guidance text ≤2000 chars: "Another tester found this way past the failed step, on this page:", the numbered steps (`click button 'Continue to payment'`; `fill <field> with the value for <valueKey>`), then `It reached: <reached>` when present.
  - `scoutSkipReason(state: { scouted: Set<string>; runScouts: number; scenarioId: string; failed: PlannedStep; msLeft: number; allowanceMs: number; reachable: boolean; currentHost: string; targetHost: string; quotaOk: boolean }): RecoverySkipReason | null`. Order: `unsupported_target` (`!reachable`, or current ≠ target host), `secret_step` (`failed.inputRef?.source === "secret"`), `sign_in_step` (use the existing `sign-in-steps.ts` predicate), `scenario_limit`, `run_limit`, `no_budget` (`msLeft < allowanceMs + 60_000`), `quota`.

- [ ] **Step 1: Write failing tests**, one `it` per line:
  - `filterSession`: keeps a `.shop.example` cookie for host `www.shop.example`; drops `api.shop.example` host-only and `other.example`; drops `localStorage` of other origins; truncates the largest `localStorage` entries first and reports `truncated: true`; never exceeds 12 KB serialized.
  - `scoutValues`: drops `secret:*`; drops `testData:password` when `secretNames` includes `password`; drops field "Card security code"; keeps `testData:email`.
  - `usableRoute`: returns null for `PARTIAL`, for `not_found`, and for `found` with `steps: []` (even though the schema forbids it, a defensive check).
  - `renderRoute`: contains the numbered controls and the `reached` line; never contains a value string from `values`.
  - `scoutSkipReason`: returns each reason for its condition, in the order above; null when all pass.
- [ ] **Step 2:** Run `pnpm --filter @platform/testing-engine exec vitest run src/exploration/recovery-scout.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement the functions with the signatures above.
- [ ] **Step 4:** Run the same command. Expected: PASS.
- [ ] **Step 5: Commit** `Add the recovery scout port and its pure helpers`.

### Task 6: Executor: the scout step in the recovery chain

**Files:**
- Modify: `packages/testing-engine/src/exploration/executor.ts` (deps field, `scout()` method, call site at the `catch` around `executePlanned`, `scoutFills()` helper)
- Modify: `packages/testing-engine/src/exploration/explore-stage.ts` (`recoveryScout?(ctx: StageContext): RecoveryScoutDeps | null` in the stage deps, passed into `ExplorationDeps`)
- Test: `packages/testing-engine/src/exploration/executor.test.ts` (new `describe("recovery scout")`)

**Interfaces:**
- Consumes: Task 5's `RecoveryScoutPort`, `filterSession`, `scoutValues`, `usableRoute`, `renderRoute`, `scoutSkipReason`; Task 1's events.
- Produces: `ExplorationDeps.recoveryScout?: RecoveryScoutDeps | null`, where `interface RecoveryScoutDeps { port: RecoveryScoutPort; allowanceSeconds: number; live: boolean; reachable: boolean; enabled(): Promise<boolean>; quotaOk(): Promise<boolean>; model(): Promise<DiscoveryModel | null> }`. `enabled()` is the tenant flag; when it is false, `scout()` returns null with no event. `ExploreStageDeps.recoveryScout?(ctx): RecoveryScoutDeps | null` (synchronous; all async checks happen inside `scout()`). `replan`'s options gain `guidanceFrom?: "browser_use"`.

- [ ] **Step 1: Write failing tests** with the existing `fakeCtx`, `memoryStore`, `fakeRecorder`, a scripted replanner and a fake port:
  - `a failed step with no replan asks the scout before the user`: the replanner returns null for the automatic call. The port returns a `found` route. Expect the events `recovery.started`, then `recovery.completed`, then `plan.revised`. `assistance.ask` is never called. The replanner's second call received `guidance` containing the route's first control.
  - `a scout-guided replan does not use up MAX_REPLANS`.
  - `plan.revised says the steps came from Browser Use`: the message equals "Step PS-n failed: Browser Use found a way past it; the rest of the scenario was planned again (k steps)".
  - `a tenant with recovery off gets no scout and no recovery event`.
  - `not_found falls through to askForHelp` (`recovery.completed` with `outcome: "not_found"`, then `assistance.requested`).
  - `a port error falls through` (`DiscoveryPortError("busy")` → `recovery.failed` with `broker_busy`, then `assistance.requested`).
  - `one scout per scenario, two per run`: three scenarios each fail once. The third gets `recovery.skipped` with `run_limit`.
  - `no scout when too little time is left` (`deadlineAt` 200 s away with a 180 s allowance → `no_budget`).
  - `no scout for a step whose value is a secret` (`secret_step`).
  - `no scout when the stuck page is on another host` (`unsupported_target`).
  - `recoveryScout null leaves the chain unchanged`: the event sequence equals the existing assistance test's.
  - **Review Focus 2:** `recovery events never carry the stuck URL`: the page URL is `/checkout?token=abc123`. No event payload or warn log contains `abc123`.
  - **Review Focus 3:** `a found route whose replan is rejected falls through to askForHelp`.
  - **Review Focus 4:** `cancellation during a scout propagates`: the port aborts the run's controller and throws. Expect `CancelledError` and no `assistance.requested`.
  - `the scout input carries only target-host cookies and filtered values` (inspect the input the port received).
- [ ] **Step 2:** Run `pnpm --filter @platform/testing-engine exec vitest run src/exploration/executor.test.ts -t "recovery scout"`. Expected: FAIL.
- [ ] **Step 3:** Implement:
  - The call site: `const scouted = automatic ?? await this.scout(scenario, planned, i); const steps = scouted ?? await this.askForHelp(...)`, with `revise(steps, automatic === null)` unchanged.
  - `scout()` returns null at once when `!this.deps.recoveryScout`, or when `this.mayHaveRun(failed) || this.pageClosed() || this.plannedCount >= this.max`. Otherwise it calls `scoutSkipReason`, publishes `recovery.skipped` if a reason comes back, then builds the input:
    - `startUrl: this.url()`;
    - `session: filterSession(await this.page.context().storageState(), targetHost)`;
    - `goal`: scenario purpose plus requirement, via `this.ctx.redact`;
    - `done`, `failed`, `remaining` (with `isDestructiveStep`), all redacted;
    - `values: scoutValues(this.scoutFills(scenario), this.ctx.secrets.names)`.
  - `scoutFills` reads this scenario's golden-path successful `fill` steps and resolves values like `resolveInput` (testData, literal) or `this.generated.get(key)`.
  - Keep the page alive with the same 15 s `keepAlive` as `askForHelp`. Pass `AbortSignal.any([this.ctx.signal, this.input.budget, AbortSignal.timeout(allowance)])`.
  - Publish `recovery.started`, then `recovery.completed` or `recovery.failed`. Map `DiscoveryPortError.failure` `busy` → `broker_busy`, `unavailable` → `agent_error`, `invalid_result` → `no_result`.
  - On `usableRoute`, call `this.replan(scenario, planned, at, false, { guidance: renderRoute(route), guidanceFrom: "browser_use" })`. With `guidanceFrom`, `replan`'s `plan.revised` message uses the Browser Use wording above in place of "received the user’s instruction".
  - Order inside `scout()`: `await deps.enabled()` (false → null, no event), then the sync preconditions, then `scoutSkipReason` (with `quotaOk: await deps.quotaOk()`), then `await deps.model()`.
  - Rethrow if `this.ctx.signal.aborted`. Never log `startUrl`, `session` or `values`.
- [ ] **Step 4:** Run the `-t "recovery scout"` tests, then the whole package `pnpm --filter @platform/testing-engine test`. Expected: PASS, with no existing test changed.
- [ ] **Step 5: Commit** `Ask a Browser Use scout before the user when a step is stuck`.

### Task 7: Worker: clients, env, tenant flag, quota and wiring

**Files:**
- Modify: `apps/worker/src/discovery-client.ts` (`scout` on both clients)
- Create: `packages/event-bus/src/recovery-rollout.ts` (`recoveryEnabled`, `setRecoveryEnabled`, key `browser-use:recovery:<tenant>`), exported from the package index
- Modify: `packages/config/src/env.ts` (`BROWSER_USE_RECOVERY: on|off`, `BROWSER_USE_RECOVERY_SECONDS: intWithDefault(180, 10, MAX_DISCOVERY_SECONDS)`; `BROWSER_USE_RECOVERY=on` requires a launcher or service URL, else a config issue)
- Modify: `apps/worker/src/engine.ts` (wire `exploration.recoveryScout`), `apps/worker/src/metrics.ts` (recovery job counters following the discovery metric names with `recovery` in place of `discovery`)
- Test: `apps/worker/src/discovery-client.test.ts`, `apps/worker/src/engine-discovery.test.ts`, `packages/event-bus/src/recovery-rollout.test.ts`, the config env test file

**Interfaces:**
- Consumes: Task 4's HTTP contract, Task 3's launcher stdin contract, Task 6's `RecoveryScoutDeps`.
- Produces: `createBrowserUseDiscoveryClient(...)` and `createDiscoveryServiceClient(...)` return `AutonomousDiscoveryPort & RecoveryScoutPort`. `recoveryEnabled(redis, tenantId): Promise<boolean>` and `setRecoveryEnabled(redis, tenantId, enabled): Promise<void>`, the same shape as the discovery rollout helpers.

- [ ] **Step 1: Write failing tests:**
  - client: `scout posts a signed request to /internal/v1/recoveries and parses RecoveryResultSchema`; `scout throws invalid_result on a reply that breaks the schema`; `launcher scout writes kind:"recovery" on stdin`.
  - rollout: `recoveryEnabled is false by default and independent of discovery's key`.
  - engine: `recoveryScout is wired only with BROWSER_USE_RECOVERY=on and a transport`; `quotaOk shares the tenant hourly counter with discovery`; `the recovery deps return null for a tenant whose flag is off, including verified-site runs`; `live is true only when verified sites and live interaction are both on and the target is https`.
  - env: `BROWSER_USE_RECOVERY=on without a transport is a config error`.
- [ ] **Step 2:** Run `pnpm --filter @platform/worker exec vitest run src/discovery-client.test.ts src/engine-discovery.test.ts` and `pnpm --filter @platform/event-bus exec vitest run src/recovery-rollout.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement. In `engine.ts`, beside `findRoutes`: `exploration.recoveryScout ??= (ctx) => config.BROWSER_USE_RECOVERY === "on" && port ? { port, allowanceSeconds: config.BROWSER_USE_RECOVERY_SECONDS ?? 180, live, reachable, enabled: () => recoveryEnabled(deps.discoveryRollout, ctx.tenantId), quotaOk, model: () => runLlm.discoveryModelFor(ctx.tenantId, ctx.request) } : null`.
  - `live` is true when verified sites and live interaction are both on and the target is HTTPS.
  - `reachable` is `live`, or the target URL equals `BROWSER_USE_DISCOVERY_FIXTURE_URL`'s origin.
  - `quotaOk` reads the same hourly counter as discovery and consumes one attempt when it returns true.
  - Wrap the port in the active-jobs metric as `counted` does.
- [ ] **Step 4:** Run the worker, event-bus and config test suites. Expected: PASS.
- [ ] **Step 5: Commit** `Wire the recovery scout into the worker behind a tenant flag`.

### Task 8: API: recovery in the discovery settings

**Files:**
- Modify: `apps/api/src/routes/test-runs.ts:42-70` (`GET/PUT /v1/settings/discovery`)
- Modify: `apps/api/src/deps.ts` (config gains `recoveryAvailable: boolean` from `BROWSER_USE_RECOVERY === "on"` and a transport)
- Test: `apps/api/src/routes/test-runs.test.ts`

**Interfaces:**
- Consumes: Task 7's `recoveryEnabled`, `setRecoveryEnabled`.
- Produces: `GET` returns `{ available, enabled, recovery: { available: boolean, enabled: boolean } }`. `PUT` accepts `{ enabled?: boolean, recovery?: { enabled: boolean } }` (at least one field). It audits `settings.recovery.updated` with `{ enabled }`, and returns 422 `RECOVERY_UNAVAILABLE` when enabling while it is not available.

- [ ] **Step 1: Write failing tests:** `admin reads recovery availability and flag`; `admin enables recovery without touching discovery`; `enabling unavailable recovery is 422 RECOVERY_UNAVAILABLE`; `non-admin gets 403`; `PUT with an empty body is 400`.
- [ ] **Step 2:** Run `pnpm --filter @platform/api exec vitest run src/routes/test-runs.test.ts -t settings`. Expected: FAIL.
- [ ] **Step 3:** Implement. Keep the existing `{ enabled }`-only body working.
- [ ] **Step 4:** Run `pnpm --filter @platform/api test`. Expected: PASS.
- [ ] **Step 5: Commit** `Let admins turn on the recovery scout per tenant`.

### Task 9: Benchmark, activity copy and docs

**Files:**
- Modify: `tests/fixtures/demo-shop/src/server.js` (benchmark routes under `/benchmark/recovery/`: renamed continue button, intermediate section, hiding dialog, custom dropdown, accordion checkout, session rotation on POST, sign-in wall, a stuck step whose only way on is "Place order")
- Create: `scripts/recovery-benchmark.ts` (runs each case with recovery off and on, writes `.artifacts/recovery-benchmark/results.<model>.json` with rescue rate, wrong verdicts, scout destructive requests seen by the proxy, seconds and model cost per scout)
- Modify: `apps/web` activity timeline labels for `recovery.*` events (copy below), `README.md` (Recent improvements entry), `docs/operations.md` (enabling, flags, security-review prerequisite)
- Test: `tests/fixtures/demo-shop` route tests if present; a web component test for the event labels, following the existing timeline label tests

**Interfaces:**
- Consumes: everything above.

Copy (exact):
- `recovery.started`: "Browser Use is looking for a way past step {stepId}"
- `recovery.completed` with `found`: "Browser Use found a way past step {stepId} ({stepCount} steps)"
- `recovery.completed` otherwise: "Browser Use found no way past step {stepId}"
- `recovery.failed`: "Browser Use could not help with step {stepId}"
- `recovery.skipped`: "Browser Use was not asked about step {stepId}" (the reason goes in details)

- [ ] **Step 1: Write failing tests** for the timeline labels, and for each demo-shop benchmark route returning 200 with its control.
- [ ] **Step 2:** Run the web and demo-shop tests. Expected: FAIL.
- [ ] **Step 3:** Implement the routes, the labels, the script and the docs.
- [ ] **Step 4:** Run the tests (PASS). Then run `pnpm tsx scripts/recovery-benchmark.ts --scripted` (the scripted model; checks the harness end to end). Expected: the results file is written with all cases present. A hosted-model run needs cost approval and is **not** part of this task.
- [ ] **Step 5: Commit** `Add the recovery benchmark, timeline copy and docs`.
