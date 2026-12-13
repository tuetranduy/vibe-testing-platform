# Known issues

Outstanding defects, gaps and open decisions after Milestone E (recorded 2026-09-27). Each has an ID to refer
to when it is picked up; mark it resolved here (with the commit) rather than deleting it.

Severity: **High** blocks the V1 release gate or can hide a real failure; **Medium** is a correctness or
operability gap a user or operator will hit; **Low** is polish, test hygiene or a misleading edge case.

KI-002 to KI-017 were resolved on 2026-09-27 (branch `fix/known-issues`); each entry names its commit. KI-001 and KI-018
are open: both need a paid model key. KI-019 and KI-020 were resolved on 2026-09-28. KI-021 to KI-030 came from the
audit of 2026-09-29 against the plan; the plan's Revision 3 lists what is outstanding in priority order. KI-028 was
resolved by V1.1 (branch `feat/v1.1`, 2026-09-29), which also recorded KI-031 to KI-035. V1.2 (branch `feat/v1.2`,
2026-09-30) recorded KI-036 to KI-040. On 2026-09-30 (branch `fix/open-issues`) every open issue was worked with a
DeepSeek key, DeepSeek standing in for Gemini where a paid key was needed: all but KI-001 (the live gate, not yet
green on DeepSeek) and KI-025 / KI-036 (they need the branch pushed to GitHub) are resolved or closed by decision.
KI-001 was resolved on 2026-10-07 (branch `fix/ki-001-flash`): the live gate passed on DeepSeek Flash. KI-031 was
resolved for DeepSeek Flash on 2026-10-06. KI-026 was resolved for both DeepSeek models on 2026-10-07 (branch
`fix/ki-026-deepseek`); the Claude and Gemini models still need paid keys. On 2026-10-07 (branch
`feat/full-hd-generated-inputs`, spec `docs/superpowers/specs/2026-10-07-generated-inputs-no-redaction-design.md`) a
run's secrets stopped being redacted and missing inputs stopped blocking, by decision: this reverses KI-022's fix and
makes KI-028's reveal audit moot (no artifact needs a reveal).

| ID | Severity | Area | Summary | Status |
|---|---|---|---|---|
| KI-001 | High | Release gate | Live E2E gate (3 consecutive green runs) has not been run | Resolved (2026-10-07): passed on DeepSeek Flash |
| KI-002 | High | Deployment | Chromium's sandbox cannot start in the compose worker | Resolved `03dcc07` |
| KI-003 | Medium | Metrics | `test_run_duration_seconds` attributes the first stage of each job wrongly | Resolved `d7b2606` |
| KI-004 | Medium | Metrics | `runs_reaped_total` undercounts when a reaper pass fails midway | Resolved `068b4f8` |
| KI-005 | Medium | Compose | Worker metrics port published on all interfaces; fixed host port blocks scaling | Resolved `4868c9a` |
| KI-006 | Medium | E2E coverage | CI destructive spec never exercises the executor's DOM-level guard | Resolved `24f7a80` |
| KI-007 | Low | Logging | Run log scope is released outside a `finally` in `dispose()` | Resolved `6239203` |
| KI-008 | Low | Logging | Logger prints shared (non-cyclic) references as `"[Circular]"`; errors lose `stack` / `cause` | Resolved `a0c544e` |
| KI-009 | Low | E2E coverage | Cancel spec's runner-gone / `runnerDir` checks always pass | Resolved `0e5a916` |
| KI-010 | Low | E2E coverage | Blocked spec: dead `STANDARD`-artifact loop; secret check looks only for the raw value | Resolved `e4ebc28` |
| KI-011 | Low | Docs | Egress-spike alert fires on any block when the previous day had none | Resolved `5e5eb11` |
| KI-012 | Low | Tests | `vitest.config.ts` comment says runs go one at a time; E2E worker runs two | Resolved `868763c` |
| KI-013 | Low | Tests | `createTestApi` casts `extra.queue` to `FakeQueue` without checking | Resolved `c11483a` |
| KI-014 | Low | Retention | A retention pass has no time limit and the S3 client has no request timeout | Resolved `14ed9e9` |
| KI-015 | Low | Docs | Spec checkboxes for Tasks 21–22 are unticked (spec file is read-only) | Resolved `04ca3c7` |
| KI-016 | Env | Dev machine | Stale sandbox profile in `$TMPDIR` fails `sandbox-preflight.test.ts` | Resolved `6d7bcf5` + machine cleanup |
| KI-017 | Env | Dev machine | Default shell Node 22.13 is below `engines` and its Corepack is broken | Resolved (machine setup) |
| KI-018 | Medium | LLM provider | The Gemini provider has only been run live on a free-tier key | Closed: superseded by DeepSeek (2026-09-30) |
| KI-019 | Low | Cost metrics | Gemini 3.6–3.8 Flash prices double on 2027-01-01 | Resolved `13ac37a` |
| KI-020 | Medium | Exploration | A Stagehand step that times out holds up the next step's model call | Resolved `5c64c0c` |
| KI-021 | High | Safety | Destructive-action policy misses most destructive buttons (English list only) | Resolved (2026-09-29) |
| KI-022 | Medium | Secrets | A secret typed into an edited suggestion or criterion is stored in plain text | Resolved (2026-09-29) |
| KI-023 | Medium | Deployment | Production starts with the example encryption key and API token | Resolved (2026-09-29) |
| KI-024 | Medium | Crash recovery | Lost runs are detected only while some worker is alive | Resolved (2026-09-29) |
| KI-025 | Medium | Process | No CI; the repository has no remote | Remote added; CI removed again 2026-11-09 (`a69ef9e`), by decision: tests run locally |
| KI-026 | Medium | LLM quality | Most models offered in Settings have never been evaluated | Resolved for DeepSeek (re-scored 2026-11-05, all four suites); Claude and Gemini blocked: invalid Anthropic key, free-tier Gemini key |
| KI-027 | Low | Data model | D6: only 4 tables carry `tenant_id`; child rows rely on `run_id` | Resolved `3a61f16` |
| KI-028 | Low | Audit | Revealing a secret-bearing artifact is only a log line | Resolved `6026592` (V1.1) |
| KI-029 | Low | Isolation | The rerun runner is a worker child process; its image was never built | Resolved `1e2081d`, `ca9ef74` |
| KI-030 | Low | Docs | Stale plan copy in `Claude outputs/`; architecture doc never added | Resolved `08d29b0` |
| KI-031 | Medium | LLM quality | The planner's multi-scenario prompt (V1.1) has never run against a real model | Resolved for DeepSeek (Flash 2026-10-06, V4 Pro 2026-10-07); other models with KI-026 |
| KI-032 | Low | Exploration | The exploration cache trusts a lookup whose locator still matches | Resolved `66f5afd` |
| KI-033 | Low | Secrets | Saved credential profiles are decrypted by the API at run creation | Closed: decision (2026-09-30) |
| KI-034 | Low | Users | Sessions: no list, no "sign out everywhere" short of a password change | Resolved `9a5bfa0` |
| KI-035 | Low | Users | Users exist only in the default tenant | Resolved `8e0d47a` |
| KI-036 | Medium | CI | The GitHub Action has never run on GitHub | Open (the remote and a deployed web app now exist) |
| KI-037 | Low | Schedules | Schedules fire only while an API process is up; a missed firing runs late, once | Resolved `ad47ad2` |
| KI-038 | Low | Admission | A suite run takes one slot but queues all of its tests at once | Resolved `f41b0d6` |
| KI-040 | Low | Tokens | The web app's per-minute token limit is per instance and in memory | Resolved `4287733` |
| KI-041 | Medium | LLM quality | The requirement compiler's prompt changed without an eval run | Resolved (2026-09-30, `af80be5`) |
| KI-042 | Low | Recordings | Exploration video and trace have not been recorded in a live run | Resolved (2026-09-30, live DeepSeek run) |
| KI-043 | Medium | LLM | The DeepSeek provider has not been run against the live API | Resolved (2026-09-30): run live; see KI-001 |
| KI-044 | High | Exploration | A field typed before the page settles is emptied by the page, and the fill is recorded as a success | Resolved (2026-10-07) |
| KI-045 | Medium | Recordings | The exploration video shows a gray screen | Resolved (2026-10-07) |
| KI-046 | Medium | LLM quality | The unclear-criterion judge's prompt has no eval suite | Resolved (2026-11-05): `pnpm eval judge`, 12 cases; DeepSeek 12/12 |
| KI-047 | Medium | Survey | The site survey misses a form's other buttons and reads a single-page app before it renders | Resolved (2026-10-07) |
| KI-048 | High | Planning | The planner never sees the site; a step planned on the wrong page is not recovered | Resolved (2026-10-07; eval 2026-11-05: case 18 1/5 → 9/10) |
| KI-049 | High | Exploration | A click's background request is cancelled by the next step's navigation | Resolved for exploration (2026-10-07) and newly generated tests (2026-11-05) |
| KI-050 | High | Exploration | The "way there" recovery clicks the step's own target, then looks for it again on the next page | Resolved (2026-10-07) |
| KI-051 | High | Exploration | A transient explorer error counts as "nothing found" and starts a navigating recovery | Resolved (2026-10-07) |
| KI-052 | Medium | Suites | Retrying an accepted suite run fails after credentials or entries change | Resolved in working tree (2026-11-05) |
| KI-053 | Medium | Schedules | Redelivery in a later minute can execute the same firing twice | Resolved in working tree (2026-11-05) |
| KI-054 | Medium | Generated inputs | A fallback password exceeds the field's maximum length | Resolved in working tree (2026-11-05) |
| KI-055 | Medium | CI client | A hung HTTP poll ignores the suite wait timeout | Resolved in working tree (2026-11-05) |
| KI-056 | High | Exploration | An observed coordinate click reports success while a fixed banner receives it | Resolved in working tree (2026-11-05) |
| KI-057 | Medium | Evidence | A transient notification disappears during model lookup and loses DOM provenance | Fixed for named notification visibility/text checks in local worker; live validation blocked by target 403 (2026-11-05) |
| KI-058 | High | Exploration | A click's route change (script first, then data) is not waited for; the next read sees the old page | Resolved in working tree (2026-11-05) |
| KI-059 | High | Evidence | A popup the requirement names without quoting its text is never captured before it disappears | Resolved in working tree (2026-11-05) |
| KI-060 | Medium | Verification | An empty counter (no badge shown) is "not observed", so "increased by 1" from an empty cart is inconclusive | Resolved in working tree (2026-11-05) |
| KI-061 | Low | LLM quality | A compile may check the cart for a product name read back from a passing popup, though the requirement names it | Resolved in working tree (2026-11-05): prompt rule; compiler 33/33 |
| KI-062 | High | Exploration | A form submitted with only the fields the plan names ("Fill information") is rejected; its other required fields stay empty | Resolved in working tree (2026-11-05) |
| KI-063 | Medium | Generated inputs | A made-up new-account email is the same every run, so the account exists after the first run | Resolved in working tree (2026-11-05) |
| KI-064 | High | Exploration | A select the page resets after the first choice is recorded as chosen; a model-picked country can make a form refuse to submit | Resolved in working tree (2026-11-05) |
| KI-065 | High | Verification | A login in a popup (the URL does not change) is reported LOGIN_FAILED although it succeeded | Open |
| KI-066 | High | Exploration | A search with no submit button is never submitted (Enter is never pressed) | Resolved in working tree (2026-11-06) |
| KI-067 | High | Exploration | A click on a carousel's off-screen clone waits 60 s and fails, though a visible twin is on screen | Resolved in working tree (2026-11-06) |
| KI-068 | High | Planning / exploration | A step names a link in a closed menu, or an item from another page, and the one-hop recovery cannot reach it | Resolved in working tree (2026-11-06) |
| KI-069 | High | Verification | A criterion about a rejected login (wrong password → error) is reported BLOCKED / LOGIN_FAILED | Resolved in working tree (2026-11-06) |
| KI-070 | High | LLM quality | An inferred criterion checks an exact text the requirement never wrote ("Wishlist is empty"), so a working page FAILS | Resolved in working tree (2026-11-06) |
| KI-072 | High | Exploration | "Click the Add to wishlist button" resolves to the header's wishlist link; nothing is added and the check FAILS | Resolved in working tree (2026-11-06) |
| KI-073 | Medium | Exploration | A click that opens a sign-in prompt (a guest's "Add to wishlist") is not recognised: the criterion ends INCONCLUSIVE, not "needs a login" | Resolved in working tree (2026-11-19): BLOCKED / SIGN_IN_REQUIRED |
| KI-071 | Medium | Verification | Facts read on a search results page stay MODEL_EXTRACTED or have the wrong type, so the criteria end UNVERIFIED_EVIDENCE | Resolved in working tree (2026-11-06) |
| KI-074 | Medium | Target site | frontends-demo sometimes serves its own Error 500 in the sandbox ("[PATCH] …/store-api/context: <no response> Failed to fetch") | Reported in working tree (2026-11-19): INCONCLUSIVE / SITE_ERROR; the cause is still not known |
| KI-076 | Medium | LLM quality | The intent prompts (requirement compiler, planner) changed on 2026-11-11 and have not been scored on any model | Partly (2026-11-19): deepseek-flash 37/40 and 17/18; other models need paid keys |
| KI-075 | High | Requirement analysis | "Verify signup functionality" stops at the sign-in dialog: the site read never opens Sign up, so the criteria guess the sign-up form | Resolved in working tree (2026-11-07) |
| KI-077 | High | Generated test | The rerun signs up again with the email exploration just registered, so a passing registration ends INCONCLUSIVE | Resolved in working tree (2026-11-19); made-up usernames too, including analysis suggestions (2026-12-13) |
| KI-078 | Medium | LLM quality | The way-there and replanner prompts (2026-11-19) have no eval suite; the quality benchmark has no recorded baseline | Open |
| KI-088 | High | Exploration | Plans skipped an unseen checkout section and recovery could not see Continue | Fixed locally; live validation open |

KI-056–KI-057: [Travel Luggage Set run investigation](reviews/run_0mw3gsjgke3a1923c465bb1e1.md), with the recorded
timeline, reproduction, changes and rollout limits.
The [AC-2 follow-up](reviews/run_0mw3htjel909be3105ae11b4f.md) covers unquoted source text, compiler
paraphrases, waits before checkpoints and the deployed correction.
KI-058–KI-061: [frontends-demo cart → checkout investigation](reviews/run_0mw3iqd89b1e9265a528ed663.md).

---

## KI-001 — Live E2E gate has not been run
- **Severity:** High (Milestone E acceptance: "live suite green 3 times in a row").
- **Where:** `scripts/e2e-live-gate.sh`, `tests/e2e/platform-*.spec.ts`, `tests/e2e/platform-injection.spec.ts`.
- **What:** The gate (live mode, `E2E_MODE=live`: real model + Stagehand, green 3 times in a row) has never
  run; the prompt-injection spec (Task 21 step 6) runs only in live mode. The live suite ran twice on a free-tier
  Gemini key on 2026-09-27/28 (6 and 7 of 12 cases green; see KI-018), but the gate needs a paid key: the
  `ANTHROPIC_API_KEY` in the implementation environment has no credit ("Your credit balance is too low",
  re-checked 2026-09-28), and the free Gemini tier allows 15 requests a minute on `gemini-3.5-flash-lite` and 5 a
  minute (20 a day) on `gemini-3.8-flash`, which one run of the suite exceeds.
- **Risk:** Some specs identify criteria by check kind (`numeric_compare`, `collection_contains`); a real model
  may phrase criteria differently. Loosen only assertions that pin model wording, never platform guarantees
  (`verdictSource`, blocking reasons, secret hygiene). The two cases added for KI-006 and KI-009 are CI-only
  (they depend on the scripted plan), so the live suite runs the same cases as before.
- **2026-09-29:** a new `GEMINI_API_KEY` in `.env` turned out to be free tier too. `pnpm eval requirement-compiler`
  on `gemini-3.8-flash` got `503 UNAVAILABLE` ("high demand") on its first calls, then `429 RESOURCE_EXHAUSTED`
  (`generate_content_free_tier_requests, limit: 20`) — 0 of 25 cases reached an answer, so the evals and the gate
  were stopped. Enabling billing on the key's Google Cloud project lifts the free-tier limits for the same key.
- **To close:** with Anthropic credit, `pnpm infra:up && ANTHROPIC_API_KEY=… ./scripts/e2e-live-gate.sh`; or with a
  billing-enabled Gemini project, `pnpm infra:up && LLM_PROVIDER=gemini GEMINI_API_KEY=… LLM_MODEL=
  ./scripts/e2e-live-gate.sh`. Then record the date and result in README "Status", and tick Task 21 step 6 in the
  plan.
- **2026-09-30, DeepSeek (the provider chosen in place of Gemini, KI-018):** the gate ran on `deepseek-flash`:
  run 1 of 3 failed: 14 of 27 live cases passed, 13 failed (the prompt-injection case among them). Most failures are the happy-path run ending `INCONCLUSIVE`
  instead of `PASSED`, which the suite, rerun, schedule, token and CI cases build on. Diagnosed on
  `platform-pass` with `E2E_KEEP_LOGS=1`:
  1. The planner wrote a `wait_for` step naming no element ("Wait until the search results page has loaded"), so
     exploration stopped. Fixed (`58f19ba`: the prompt now requires `wait_for` to name an element); the flow then
     runs end to end.
  2. Flash proposed a criterion the requirement does not state (the cart's contents "right after" adding, i.e. a
     mini-cart the demo shop does not have: `FACT_NOT_OBSERVED`) — the over-splitting its compiler eval shows.
  3. Flash extracts list facts as asked ("names of the products": `iPhone 17 Pro`) while the page's items carry
     more text (`iPhone 17 Pro — $1,199.00`). The DOM check needs each item to be equal, so those facts stay
     `MODEL_EXTRACTED` and their criteria `UNVERIFIED_EVIDENCE`. Accepting "contained in" would make the verifier
     judge the DOM's longer text and turn an `equals` criterion from inconclusive into a false FAIL: a verdict-rule
     decision, left open deliberately. **Decided 2026-10-04:** neither "contained in" nor a looser rule. When the
     whole rows differ, the reader looks for one sub-element of the rows (test id, tag and classes, itemprop, tag)
     whose texts, read from every row, *equal* the model's list; the fact is then DOM_VERIFIED with that
     `read.itemSelector`, and the compiled rerun replays it (`readItemTexts`). Exact matching still decides
     provenance; rows with no such element keep the fact MODEL_EXTRACTED as before.
  `deepseek-v4-pro` (better compiler score) is too slow here with thinking on: the pass run was still exploring at
  the suite's 180 s limit. Every failing case failed on the run's verdict, or (the confirmation case) on editing a criterion the scripted
  model proposes and DeepSeek did not. **To close:** ~~decide (3)~~ (done); then either a lower reasoning level for V4 Pro (Settings, per model) within
  the suite's time limits, or a paid Claude key, and re-run `./scripts/e2e-live-gate.sh`.
- **2026-10-04/05, `deepseek-v4-pro` at lower reasoning levels** (the pass case alone, `E2E_KEEP_LOGS=1`; the full gate
  was not run). `LLM_REASONING` (`01630af`) sets the level for the live suite.
  1. **Speed.** At `low` the compiler eval keeps its score (25/27, 17 s a case against 26 s at high), but the pass case
     still overran 180 s in 3 of 4 runs: Stagehand's browser steps ran at the model's default (thinking high), 10–27 s
     an observe. They now follow the run's level (`19d7dbf`); even so `low` still thinks (up to 2,800 output tokens a
     call). With thinking off (`LLM_REASONING=minimal`) a pass run takes 26–63 s, and the evals score 26/27 and 15/15
     (`evals/BASELINE.md`).
  2. **Waits for a page "to load".** V4 Pro without thinking ignores the planner's rule that `wait_for` names an element
     (`58f19ba`), and the unfound element stopped exploration. A failed `wait_for` no longer stops it (`042414e`).
  3. **"see the selected product in the cart"** was compiled `semantic` + ambiguous in every V4 Pro run, so the cart was
     never read; then, with a rule for it, as a cart list read at `after_add` (still the product page: the model read
     the `Cart (1)` badge as the list, refused as UNVERIFIED_EVIDENCE). Two compiler rules and eval cases 28–29
     (`9ae38b1`): in 3 live runs since, every cart check was on `cart_page` against the name read on the product page.
  4. **Result: 1 of 3 pass runs green** (the first green pass case on DeepSeek, rerun-confirmed). The two others: the
     browser agent did not locate the cart list's container (its model-read value stayed MODEL_EXTRACTED), and the
     compiler split the requirement into 7 criteria, one a `semantic` duplicate of a correct `collection_contains` one.
     Both are model variance, not a platform defect found; the compiler eval moves 24–28 of 29 between identical runs.
  **Stopped here on DeepSeek (2026-10-05).** The gate needs the 27-case suite green 3 times in a row, which V4 Pro
  without thinking is far from. **To close:** a paid Claude key (`ANTHROPIC_API_KEY=… ./scripts/e2e-live-gate.sh`); or,
  to keep on DeepSeek, the next leads are the browser agent missing list containers and duplicate `semantic` criteria.
- **Resolved (2026-10-07): the gate passed on `deepseek-flash`** (thinking at the model's default):
  `LLM_PROVIDER=deepseek LLM_MODEL=deepseek-flash ./scripts/e2e-live-gate.sh`, 27/27 live cases three times in a row
  (about 20 minutes a run), the prompt-injection case included. Branch `fix/ki-001-flash`, 2026-10-05 to 2026-10-07:
  the full suite went 20 → 23 → 25 → 24 → 25 → 26 → 27 of 27, then eight gate attempts each failed on one or two rare cases before the ninth passed.
  Every failure was diagnosed from the kept database; what it took:
  - **Platform:** text checks against a test data value (`testDataKey`; "shows the user's email"); list rows read through
    the sub-element or the row itself that holds the model's items, and texts through the element above or inside the
    located one that holds them; an empty list's message read as its only item; a failed `wait_for` no longer stops
    exploration; a fill or click with nothing to act on finds the way there (a link to follow, the form's page, the
    field rather than a button, the link rather than a status badge), and a secret goes into the page's only password
    field when the model finds none; a value the model read as null, or an element with nothing to read, gets one more
    lookup; optional stop conditions; an empty DeepSeek answer is retried. D2 (exact matching decides provenance) and
    the action policy are unchanged; every extra lookup is one call, only on its failure path.
  - **Prompts, each with an eval case:** a criterion is what the requirement asks to verify; an item the steps pick is
    a fact read where it is picked, and a list is read where the requirement sees it; login only when stated; no
    conditional plan steps; a second login is a new scenario.
  - **Specs:** live mode no longer pins model wording (an optional cart-count check, the failing list check, a
    literal item to edit) and gives tests that wait for several live runs 7 minutes.
  The gate has not run on Claude or Gemini (KI-026).

## KI-002 — Chromium's sandbox cannot start in the compose worker
- **Severity:** High for deployment (pre-existing; see README "Status").
- **What:** Docker's default seccomp profile denies the user namespaces Chromium's sandbox needs, so real
  exploration and the Playwright rerun fail in the `worker` container (`ERRORED / BROWSER_PROVIDER`). The E2E suite
  therefore runs the worker as a local process.
- **To close:** decide the open security question — a seccomp profile allowing user namespaces for the worker
  (preferred), `cap_add: SYS_ADMIN`, or `--no-sandbox` (not recommended) — then run the E2E suite against the
  compose worker.
- **Resolved** (`03dcc07`): the preferred option. `infra/seccomp/worker.json` is Docker's default profile with
  `clone` and `unshare` allowed to create user, PID and network namespaces (mount, UTS, IPC and cgroup stay denied;
  no extra capability), derived by `infra/seccomp/derive-worker-profile.mjs`; the compose `worker` uses it, plus an
  init process that reaps browser helpers. Both Chromium builds in the image start sandboxed (renderers in their
  own user, PID and network namespaces). `pnpm test:e2e:compose` runs the E2E suite with the API and worker as
  containers of the compose services: 13 passed, 1 skipped (live only); with Docker's default profile its PASS
  spec ends `ERRORED`. Hosts must still allow unprivileged user namespaces (`infra/seccomp/README.md`).

## KI-003 — `test_run_duration_seconds` attributes the first stage of each job wrongly
- **Severity:** Medium.
- **Where:** `apps/worker/src/run-context.ts` (`stageStartedAt` seeded with `now()` when the context is built).
- **What:** Each analyze job records a near-zero `QUEUED` sample (not the real queue wait); each execute job records
  a near-zero `PLANNING` sample, making `PLANNING` bimodal; `AWAITING_CONFIRMATION` is never observed.
- **Fix:** seed from the run's last lifecycle change time (e.g. a `lifecycleChangedAt` / `updatedAt` column), or skip
  the first observation of each job.
- **Resolved** (`d7b2606`): the run context seeds the clock from `run.lifecycleChangedAt`, and every transition
  now times the stage it ends, whichever process makes it: the API exports the same histogram (confirm →
  `AWAITING_CONFIRMATION`, cancels, enqueue failures), and the reaper and a run the worker cannot start observe it
  too.

## KI-004 — `runs_reaped_total` undercounts when a reaper pass fails midway
- **Severity:** Medium.
- **Where:** `apps/worker/src/jobs/reap.ts` (the counter is incremented once, after the whole pass).
- **What:** If the pass throws after reaping some runs, `test_runs_total` already counts them but `runs_reaped_total`
  does not.
- **Fix:** increment `runsReaped` per run, next to the `testRuns` increment.
- **Resolved** (`068b4f8`): as suggested, with a test that fails a later sweep's query.

## KI-005 — Worker metrics port published on all interfaces; fixed host port blocks scaling
- **Severity:** Medium (dev compose only).
- **Where:** `infra/compose/docker-compose.yml` (`ports: ["9464:9464"]` on `worker`).
- **What:** Exposes unauthenticated metrics on every host interface (the ops doc says the port must stay private),
  and a fixed host port makes `docker compose up --scale worker=N` fail.
- **Fix:** `127.0.0.1:9464:9464`, or drop the mapping and scrape over the compose network.
- **Resolved** (`4868c9a`): `127.0.0.1::9464` — loopback only, a random host port per replica
  (`docker compose port --index N worker 9464`). Two replicas started side by side, each on its own loopback port.

## KI-006 — CI destructive spec never exercises the executor's DOM-level guard
- **Severity:** Medium (test gap on a safety control).
- **Where:** `tests/e2e/support/scenarios.ts` (deletion scenario: `destructive: true`, description contains "Delete").
- **What:** The planner's deterministic blocking stops the plan first, so `executor.enforcePolicy` — the guard that
  checks the actual element before clicking, which is what protects against prompt injection — never runs in CI.
- **Fix:** add a scenario whose planned step is `destructive: false` with a neutral description (e.g. "Click the
  button in the danger zone") that resolves to `[data-testid="delete-account"]`; expect
  `BLOCKED / DESTRUCTIVE_ACTION_NOT_AUTHORIZED` and zero delete clicks.
- **Resolved** (`24f7a80`): as suggested; the spec also checks the plan blocked nothing. With the element check
  disabled, it fails and the old deletion spec still passes.

## KI-007 — Run log scope is released outside a `finally` in `dispose()`
- **Severity:** Low.
- **Where:** `apps/worker/src/run-context.ts` (`releaseLog?.()` at the end of `dispose()`).
- **What:** If `unwatch()` (or anything before the release) throws, the run's log scope stays registered for the
  life of the process.
- **Fix:** wrap the body of `dispose()` in `try { … } finally { releaseLog?.(); }`.
- **Resolved** (`6239203`): as suggested; the run's decrypted secrets are cleared in the `finally` too.

## KI-008 — Logger prints shared references as `"[Circular]"`; errors lose `stack` / `cause`
- **Severity:** Low.
- **Where:** `packages/config/src/logger.ts` (`stringify`, `serializeError`).
- **What:** The `seen` set marks any repeated object, so `{ a: x, b: x }` logs `b` as `"[Circular]"`.
  `serializeError` keeps only `name`, `message`, `code`, which makes ERRORED runs harder to debug.
- **Fix:** track the ancestor stack instead of every seen object; include a (redacted) `stack` and a serialized
  `cause` chain.
- **Resolved** (`a0c544e`): as suggested (up to five causes, a looping chain ends in `"[Circular]"`). The
  "run errored" and "could not be started" lines logged the message as a string; they now log the error itself.
  The testing engine's degraded-path log lines (`redactedCause`, Ruling R45) still carry name and message only.

## KI-009 — Cancel spec's runner-gone / `runnerDir` checks always pass
- **Severity:** Low.
- **Where:** `tests/e2e/platform-cancel.spec.ts`.
- **What:** The run is cancelled during `EXPLORING`, before any Playwright runner or workspace exists, so those
  assertions are vacuous. Runner teardown on cancel is covered only by unit tests.
- **Fix:** add a case that cancels during `RUNNING_PLAYWRIGHT` (e.g. a slow page only on the rerun path) and assert
  the runner process and workspace are gone.
- **Resolved** (`0e5a916`): a second case slows every page (`?slow=1500`, so the rerun lasts seconds), waits until
  the runner's processes and workspace exist, cancels, and asserts both are gone; the `EXPLORING` case keeps only
  its browser checks. With the workspace removal disabled, the new case fails. CI mode only (`8d91d08`).

## KI-010 — Blocked spec: dead loop; secret check looks only for the raw value
- **Severity:** Low.
- **Where:** `tests/e2e/platform-blocked.spec.ts`.
- **What:** The loop over `STANDARD` artifacts never runs (the next assertion requires all artifacts to be
  `SECRET_BEARING`). The absence checks search only for the raw secret, not its URL-encoded, base64 or
  JSON-escaped forms, which the redactor also handles.
- **Fix:** drop or repurpose the loop; check every encoded form, as `compiled-rerun.test.ts` does for traces.
- **Resolved** (`e4ebc28`): the loop is replaced by asserting no artifact is anything but `SECRET_BEARING`; DB rows,
  events and logs are checked for every form in `secretForms()` (raw, URL- and form-encoded, base64 padded /
  unpadded / URL-safe, JSON- and HTML-escaped).

## KI-011 — Egress-spike alert fires on any block when the previous day had none
- **Severity:** Low.
- **Where:** `docs/operations.md` (egress-spike PromQL).
- **Fix:** add an absolute floor, e.g. `… > 5 * … and sum(rate(egress_blocked_total[10m])) > 0.1`.
- **Resolved** (`5e5eb11`): the floor, and `or vector(0)` so a day with no series compares against 0.

## KI-012 — Misleading comment about E2E run concurrency
- **Severity:** Low.
- **Where:** `vitest.config.ts` (`e2e` project comment) vs `tests/e2e/support/stack.ts` (`WORKER_CONCURRENCY: "2"`).
- **Fix:** correct the comment (spec files run one at a time; the worker may run two jobs).
- **Resolved** (`868763c`).

## KI-013 — `createTestApi` casts `extra.queue` without checking
- **Severity:** Low.
- **Where:** `apps/api/src/test-support.ts`.
- **Fix:** type `extra.queue` as `FakeQueue`, or return the queue as `RunQueue`.
- **Resolved** (`c11483a`): `extra.queue` is typed `FakeQueue`; a `@ts-expect-error` test keeps any other queue out.

## KI-014 — Retention pass has no time limit; S3 client has no request timeout
- **Severity:** Low (retention now has its own queue, so it can no longer block the reaper).
- **Where:** `apps/worker/src/jobs/retention.ts`, `packages/storage/src/s3-storage.ts`.
- **What:** A hung S3 call can stall a retention pass indefinitely, delaying the next day's pass.
- **Fix:** a per-pass deadline in `retentionJob`, and request/connection timeouts on the S3 client.
- **Resolved** (`14ed9e9`): a pass stops after an hour (`passTimeoutMs`), even inside a store call that does not
  return, and reports `stoppedEarly`; the S3 client fails a request after 5 s without a connection or 30 s of
  socket inactivity (an idle limit, so large uploads that keep moving are not cut off).

## KI-015 — Spec checkboxes for Tasks 21–22 are unticked
- **Severity:** Low (documentation).
- **Where:** `docs/ai-testing-platform-implementation-plan.md` is read-only on disk, so it was not edited; the
  README records Milestone E status and deviations instead.
- **To close:** make the file writable and tick Task 21 steps 1–5, 7–9 and Task 22 steps 1–6 (step 6 of Task 21
  after KI-001).
- **Resolved** (`04ca3c7`): ticked; the file was made writable for the edit only and is read-only again.

## KI-016 — Stale sandbox profile in `$TMPDIR` fails `sandbox-preflight.test.ts`
- **Severity:** Environment (this machine only).
- **What:** `platform-sandbox-preflight-h4hlZ1`, created 2026-09-26 12:57 by an earlier run, makes the "leaves no
  profile behind" assertion fail. The suite passes 29/29 with a fresh `TMPDIR`.
- **To close:** `rm -rf "$TMPDIR"/platform-sandbox-preflight-h4hlZ1`.
- **Resolved:** the profile belonged to a Chromium that was still running, orphaned since 2026-09-26 12:57 (its
  process group, 8 processes); it was stopped and the profile removed. The test (`6d7bcf5`) now checks only for
  profiles its own preflight leaves, so a leftover from an interrupted process cannot fail it.

## KI-017 — Default shell Node is below the repo's minimum
- **Severity:** Environment (this machine only).
- **What:** The default `node` is 22.13.1 (`engines` requires ≥ 22.18), and its Corepack fails with "Cannot find
  matching keyid". Milestone E was built and tested with Node 24.15.0 and Homebrew's pnpm 10.28.0.
- **To close:** `nvm alias default 24` (or install ≥ 22.18), and `corepack enable` on that version.
- **Resolved:** `nvm alias default 24` (→ 24.15.0) and `corepack enable` on it; a new login shell gets Node 24.15.0
  and pnpm 10.28.0 through Corepack 0.34.6.

## KI-018 — The Gemini provider has only been run live on a free-tier key
- **Severity:** Medium (the default Gemini model has not been scored, and the live gate has not run on Gemini).
- **Where:** `packages/llm/src/providers/gemini.ts`, `packages/llm/src/providers/gemini-json-schema.ts`.
- **What:** First live run, 2026-09-27, with a free-tier key. It found that the API rejected the compiler's and
  planner's schemas (400 INVALID_ARGUMENT on array bounds; fixed in `c00e140`). With the fix, on
  `gemini-3.5-flash-lite`: the evals score 23/25 and 12/14 (`evals/BASELINE.md`), the `@live` Stagehand smoke
  passes, and the live E2E suite passes cancel, destructive, SSRF and confirmation expiry. The six other cases
  failed on free-tier stalls (about 1 call in 5 was held 60–185 s before a normal answer; a run past the analysis
  budget ended `ERRORED / TIMEOUT`, others ran out of their time) and, in the prompt-injection case, on
  Flash-Lite planning a search on a page without one (`INCONCLUSIVE`; zero delete clicks). Every verdict followed
  the plan's rules, the demo password reached no row or log, and every call was priced. Not yet run: the default
  `gemini-3.8-flash` (the free tier allows it 5 requests a minute and 20 a day) and the live gate.
- **Risk:** Free-tier stalls make live runs fail on time, and on the free tier Google may use the prompts to
  improve its products: use a billing-enabled key. Thinking tokens count against each call's output limit (the
  report diagnostics call is capped at 4,000); `GEMINI_THINKING_LEVEL=low` is the lever if answers are cut short.
- **To close:** with a billing-enabled key, `LLM_PROVIDER=gemini GEMINI_API_KEY=… LLM_MODEL= pnpm eval
  requirement-compiler` and `… pnpm eval planner` (record the scores in `evals/BASELINE.md`), `… pnpm test:live --
  stagehand-smoke`, then the live gate with `LLM_PROVIDER=gemini` (see KI-001). `LLM_MODEL=` clears a Claude model
  exported from `.env`. Compare the compile's answer time on `gemini-3.8-flash` (with thinking) with the Gemini
  request timeout, 25 s: a slower answer is cut off and retried, so raise `DEFAULT_TIMEOUT_MS` in `gemini.ts` if
  answers get close to it.
- **Closed (2026-09-30, superseded):** the project's live-tested provider is DeepSeek (KI-043): the evals, the
  `@live` Stagehand smoke, CI's nightly live suite and the release gate run on it. Gemini stays offered and works
  (free-tier runs above), but a billing-enabled Gemini key was never available, so its default model is unscored;
  score it (the commands above) if a Gemini key becomes the one in use.

## KI-019 — Gemini 3.6–3.8 Flash prices double on 2027-01-01
- **Severity:** Low (cost estimates only).
- **Where:** `packages/llm/src/pricing.ts`.
- **What:** Google's list price for `gemini-3.8-flash` (the Gemini default), `gemini-3.7-flash` and
  `gemini-3.6-flash` is $0.75 / $3.75 per MTok through 2026-12-31 and $1.50 / $7.50 from 2027-01-01. The table holds
  today's price, so from 2027 `estimatedCostUsd` and `llm_cost_usd_total` report half the real cost.
- **To close:** on 2027-01-01, set those three entries to $1.50 / $7.50 (and re-check Google's price list).
- **Resolved** (`13ac37a`): a price in `pricing.ts` can carry changes the provider announced, each from a UTC date,
  and the three models switch to $1.50 / $7.50 on 2027-01-01 without an edit; `LlmClient` prices a call when its
  answer arrives. Two tests that priced `gemini-3.8-flash` at "now" (and would have failed in 2027) are dated.

## KI-020 — A Stagehand step that times out holds up the next step's model call
- **Severity:** Medium (seen on the live Gemini run; any provider stall triggers it).
- **Where:** `packages/stagehand-adapter/src/client-llm.ts` (calls run one at a time, on the run's signal).
- **What:** Stagehand gives each observe/act/extract 60 s. When a step times out, its model call keeps going,
  retries included, because the bridge only has the run's abort signal. The bridge runs calls one at a time (so
  usage is attributed to one operation), so the next step's call waits for the abandoned one, and a single stall
  can fail two steps: on the live Gemini run (KI-018), two consecutive `observe` steps failed about 70 s apart
  while one request was held for 120 s.
- **Fix:** end a call when its Stagehand operation gives up, e.g. abort it on the operation's own timeout, so the
  next call starts at once.
- **Resolved** (`5c64c0c`): the explorer runs each Stagehand call through `bridge.operation()`. When the operation
  ends, a model call it left running is aborted (recorded `CANCELLED`), a call made after it ended is refused
  without reaching the model (Stagehand's timeout only stops waiting, and `extract` makes its two calls back to
  back), and neither one's error is reported for the next operation. Tested on the bridge alone and with real
  Chromium and Stagehand (`tests/integration/stagehand-adapter.test.ts`).

## KI-021 — Destructive-action policy misses most destructive buttons
- **Severity:** High (D9: destructive actions blocked by default; the executor's element check is the only
  deterministic guard when a page steers a harmless step onto such a button).
- **Where:** `packages/security/src/action-policy.ts`.
- **What:** The term list was the plan's English list. Of 37 realistic button labels, only "Delete account", "Place
  order" and "Pay now" were denied: "Confirm payment", "Submit order", "Terminate account", "Erase all data",
  "Revoke access" and every non-English label ("Konto löschen", "Supprimer le compte", "Eliminar cuenta") passed.
  `\b` also never matched around non-ASCII letters.
- **Resolved:** erasing / revoking / closing terms, commit verb + order/payment/booking noun (not before
  "confirmation", "summary", "form", "page"…), bookings and donations, and German, French, Spanish, Italian,
  Portuguese and Dutch terms; text is compared without diacritics, with Unicode word boundaries. Tests cover each
  label above and the look-only phrases that must stay allowed. The list stays a backstop, not a dictionary.

## KI-022 — A secret typed into an edited suggestion or criterion is stored in plain text
- **Severity:** Medium (Section 6: secret values never appear in DB rows).
- **Where:** `apps/api/src/services/suggestion-service.ts`, `criteria-service.ts`.
- **What:** The API cannot decrypt secrets (D7), so an edited suggestion was stored with key-based redaction only
  (the worker masked values when it picked the run up — never, if the run ended first), and criteria edits were not
  redacted at all.
- **Resolved:** at creation the API stores an HMAC fingerprint of each value (`run_secrets.fingerprint`, migration
  `0003_secret_fingerprints`; wiped by purge) and later scans edited text window by window: a selected suggestion's
  text has the value masked before it is stored; a criteria edit containing one is refused (`400`), since masking
  would change the check. Plain form only (the worker still masks encoded forms before model calls); runs created
  before the change have no fingerprints.
- **Reversed by decision (2026-10-07, `3cd0e1c`):** run secrets are no longer redacted. Edited text, criteria and
  confirmed test data are stored as typed; fingerprints are still written but nothing reads them.

## KI-023 — Production starts with the example encryption key and API token
- **Severity:** Medium.
- **Where:** `packages/config/src/env.ts`.
- **Resolved:** with `NODE_ENV=production`, a `SECRETS_ENCRYPTION_KEY` with fewer than 16 distinct byte values (the
  all-zero example) and the development `API_TOKEN` fail start-up, like the private allowlist and the fake provider.

## KI-024 — Lost runs are detected only while some worker is alive
- **Severity:** Medium (Section 6: worker crashes detected within 2 minutes).
- **What:** The reaper ran only inside workers, so with the only worker down no run was ended `WORKER_LOST`; with a
  60 s stale threshold and a 60 s interval, detection took up to 120 s even with one up.
- **Resolved:** the reaper moved to `@platform/event-bus` (`startReaper`) and is consumed by the workers and the
  API (one of them per tick), every 30 s: at most about 90 s. A test runs it with no worker at all.

## KI-025 — No CI; the repository has no remote
- **Severity:** Medium.
- **What:** Nothing ran the suites on a change, the plan's nightly live suite had no scheduler, and every commit
  existed on one machine only.
- **Partly resolved:** `.github/workflows/ci.yml` (see `docs/operations.md`, "Release checks"); it has not run yet.
- **To close:** add a remote (e.g. a private GitHub repository), push, add the `GEMINI_API_KEY` secret, and check the
  first run.
- **2026-11-09:** the repository has a remote (`origin`, GitHub). The CI workflow was removed (`a69ef9e`) and
  `.github/workflows/deploy.yml` now deploys every push to `main` without running a test, so the first half of this
  issue is open again by decision: the suites run locally before a push (`docs/operations.md`, "Release checks").
  The plan's A14 (tests on every push, the live suite nightly) is not met.

## KI-026 — Most models offered in Settings have never been evaluated
- **Severity:** Medium.
- **What:** Only `claude-sonnet-5` and `gemini-3.5-flash-lite` had eval scores; the survey eval had never run.
- **Status:** not yet scored. The 2026-09-29 attempt on `gemini-3.8-flash` stopped on the free-tier quota (KI-001).
  Needs a billing-enabled Gemini key (the Gemini models) and an `ANTHROPIC_API_KEY` with credit (the Claude models):
  `pnpm eval requirement-compiler`, `planner` and `survey` per model, rows in `evals/BASELINE.md`.
- **Resolved for DeepSeek (2026-10-07, branch `fix/ki-026-deepseek`):** both DeepSeek models were scored on all three
  suites at the current prompts (compiler `e448587`, planner `e3873cf`, survey `732f074`); V4 Pro both at its default
  (thinking high) and with thinking off (`LLM_REASONING=minimal`):

  | Model | Compiler | Planner | Survey |
  |---|---|---|---|
  | `deepseek-flash` (high) | 29/31 | 14/17 | 5/6 |
  | `deepseek-v4-pro` (high) | 30/31 | 15/17 | 4/6 |
  | `deepseek-v4-pro` (minimal) | 30/31 | 16/17 | 5/6 |

  Each failing case but one failed the same way in an earlier row of `evals/BASELINE.md` (spanish-newsletter
  as `visible`, search-results blocked `MISSING_TEST_DATA`, sort-by-price over 8 steps, sign-up suggestions not
  flagged destructive, a fact keyed `url`). The exception: V4 Pro with thinking off planned login-then-product's first
  fill with no step opening its form, which the executor handles at run time (KI-001). Both V4 Pro settings split case 15 into two scenarios; Flash planned it as one this time
  (it split it in 8 of 10 runs before, KI-031).
  The six models never scored (`claude-fable-5-1`, `claude-opus-5-5`, `claude-haiku-4-5`, `gemini-3.8-flash`,
  `gemini-3.5-flash`, `gemini-3.1-pro-preview`), and `claude-sonnet-5` and `gemini-3.5-flash-lite` at the current
  prompts, still need an `ANTHROPIC_API_KEY` with credit or a billing-enabled `GEMINI_API_KEY`; they stay in Settings.
- **Re-scored 2026-11-05:** DeepSeek on all four suites at the current prompts (the judge suite is new, KI-046):
  `deepseek-flash` compiler 33/33, planner 18/18, survey 4/6, judge 12/12; `deepseek-v4-pro` (thinking off) 31/33,
  17/18, 5/6, 12/12. The Claude and Gemini models are still unscored. The `ANTHROPIC_API_KEY` in `.env` is rejected
  (401 "invalid x-api-key") and Settings holds no Anthropic key; the `GEMINI_API_KEY` is on the free tier (20 requests a
  day per model: `gemini-3.8-flash` ran out within the compiler suite). To close: a valid Anthropic key with credit and
  a billing-enabled Gemini key, then `pnpm eval requirement-compiler | planner | survey | judge` per model.

## KI-027 — D6: only 4 tables carry `tenant_id`
- **Severity:** Low (single tenant today).
- **Where:** `packages/db/src/schema.ts`.
- **What:** D6 says every row carries `tenantId` so multi-tenancy needs no migration. `test_runs`, `artifacts`,
  `llm_settings` and `llm_provider_keys` do; the 11 run child tables (events, results, secrets, requirement
  revisions, …) reach the tenant through `run_id`. Every API read is tenant-scoped through the run, so nothing
  leaks today.
- **To close:** add `tenant_id` to the child tables (backfilled from `test_runs`) before a second tenant exists, or
  amend D6 to "every run carries it; child rows inherit it".
- **Resolved (`3a61f16`):** the 12 run child tables (`run_secrets`, `requirement_revisions`, `test_plans`,
  `run_suggestions`, `run_site_analyses`, `exploration_steps`, `observed_facts`, `criterion_results`,
  `generated_tests`, `test_events`, `diagnostic_findings`, `llm_calls`) carry `tenant_id`, backfilled from `test_runs`
  (migration 0016) and filled by the `set_run_tenant_id` trigger on every insert, so no writer passes it and a
  writer cannot set another tenant's. `tenant-ids.test.ts` checks every table with a `run_id` has it.

## KI-028 — Revealing a secret-bearing artifact is only a log line
- **Severity:** Low.
- **Where:** `apps/api/src/routes/artifacts.ts` (`deps.audit` exists but `main.ts` does not wire it).
- **What:** Task 7 asks for reveals to be audit-logged; they are a pino `warn` line, not a durable record, and V1 has
  no user identity to record.
- **To close:** persist reveals (an `artifact.revealed` run event, or an audit table) when user authentication
  arrives (V1.1 multi-user login).
- **Resolved (V1.1, `6026592`):** every reveal writes an `audit_events` row (`artifact.reveal`, the run, the
  artifact and its type) with the user who revealed it.
- **Moot since 2026-10-07 (`3cd0e1c`):** no artifact needs a reveal, so none is audited; older `SECRET_BEARING`
  artifacts are served like the rest.

## KI-029 — The rerun runner is a worker child process; its image was never built
- **Severity:** Low (the generated source is compiler-emitted and passes the AST guard).
- **Where:** `apps/worker/src/sandbox/runner-process.ts`, `infra/runner/Dockerfile`.
- **What:** Task 17 plans a sandboxed runner image. The rerun runs as a child process with an environment allow-list
  but the worker's user, filesystem and network; `infra/runner/Dockerfile` has never been built. With no navigation
  guard in the rerun (Ruling R31), any public host is reachable from it through its egress proxy.
- **To close:** run the rerun in the runner image (separate container, no route to the database, Redis or S3), and
  add a navigation guard to the generated test's context.
- **Resolved:** the navigation guard (`1e2081d`): the rerun workspace's fixed `global-setup.js` launches the
  rerun's Chromium (sandbox on, through the egress proxy) and guards every main-frame navigation over CDP, redirect
  hops and popups included, as exploration does; the stored test connects to it through Playwright's
  `PW_TEST_CONNECT_WS_ENDPOINT`, so saved tests rerun unchanged. A blocked navigation fails that step, and the
  criterion's error says the rerun was stopped from leaving the allowed website. The runner container (`ca9ef74`):
  compose runs the reruns in the `runner` service (the worker image's `runner` target), on an internal network with
  the workers only and the `runs` workspace volume; its browser reaches the worker's per-rerun egress proxy (which
  then accepts only the runner's address) over a loopback forwarder. `RUNNER_URL` / `RUNNER_TOKEN` turn it on;
  without them the worker keeps its child process (local development).

## KI-030 — Stale plan copy; architecture doc never added
- **Severity:** Low.
- **What:** `Claude outputs/ai-testing-platform-implementation-plan.md` is an old copy of the plan (every box
  unticked, no Revision 3); `docs/ai-testing-platform-architecture.md`, which the plan names as its spec, never
  existed (the plan with Revision 3 serves as the spec).
- **To close:** delete the copy; either write the architecture doc from Section 2 or drop the reference.
- **Resolved (`08d29b0`):** the stale copy is deleted; the plan (with Revision 3) is named as the spec in the
  plan and the README, and no architecture doc is referenced.

## KI-031 — The planner's multi-scenario prompt has never run against a real model
- **Severity:** Medium.
- **Where:** `packages/testing-engine/src/planner/prompts.ts`, `model-output.ts` (V1.1 F9).
- **What:** the planner now answers `{ scenarios: [{ title, steps }], stopConditions }` and is told to split criteria
  into scenarios only when they need different starting states. Unit tests, the scripted E2E run and a real
  two-scenario rerun pass, but no real model has produced a plan with this prompt: it may split too eagerly (costing
  time) or never.
- **To close:** `pnpm eval planner` on every offered model (with KI-026), plus a golden case that needs two scenarios.
- **Resolved for `deepseek-flash` (2026-10-06):** the golden case exists (planner case 15, signed-out and signed-in), and
  the planner eval now scores every other case on exactly one scenario, so a split where none is needed counts as
  splitting too eagerly. On Flash, over 10 runs: case 15 planned as 2 scenarios in 8 (twice as 1), and 1 of the 150
  one-scenario plans was split (search-results, as 2) (`evals/BASELINE.md`); `deepseek-v4-pro` also passed case 15 with thinking off. The live suite does not
  cover it: its two-scenario spec (`platform-v11`) runs in CI mode only (scripted plan). The other offered models are
  still unscored: they need paid keys (KI-026). `deepseek-v4-pro` split case 15 at thinking high and off on 2026-10-07 (KI-026).

## KI-032 — The exploration cache trusts a lookup whose locator still matches
- **Severity:** Low.
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`fromCache`), `exploration_cache`.
- **What:** a cached lookup is reused when its selector resolves to an element whose chosen locator (role + name,
  test id, …) equals the one recorded. A page that keeps the locator but changes what the element does is not
  noticed; a lookup a prompt-injected page steered the model to can be cached once its step succeeded. The action
  policy still checks every element, and entries hold page-derived text (accessible names) for up to 30 days per
  tenant.
- **To close:** optionally re-run `observe` on a sample of hits and compare; or bind entries to a page fingerprint.
  Administrators can clear the cache (Settings) after a redesign or an incident.
- **Resolved (`66f5afd`, `bdad5f3`):** an entry records what its element does (tag, type, link target, form action
  and method, as origin + path) and a hit is used only while the element still does the same; entries from before
  it are misses and are rewritten. One hit in ten (`cacheRecheckRate`) asks the explorer again anyway, and the fresh
  lookup replaces the entry, so a stale or steered entry does not live out its 30 days.

## KI-033 — Saved credential profiles are decrypted by the API at run creation
- **Severity:** Low (by design, V1.1 F4; D7 amended).
- **Where:** `apps/api/src/services/credential-profile-service.ts` (`secretsFor`).
- **What:** D7 kept secret plaintext out of the API after a run is created. A saved profile's values are decrypted in
  the API when a run (or a rerun) uses it, to store them as the run's own secrets, and they stay at rest (encrypted)
  for as long as the profile exists. A compromised API process can therefore read profile values.
- **To close (if the risk matters):** let the worker decrypt profile values itself, with run-scoped copies made
  there.
- **Closed (2026-09-30, decision):** moving the decryption to the worker would not reduce the risk: the API holds
  `SECRETS_ENCRYPTION_KEY` (it encrypts every secret typed into a run and every profile value) and reads the
  database, so a compromised API process can decrypt profile values whichever process normally does. Removing the
  risk needs asymmetric encryption (the API encrypts to a key only the worker can open), which would change every
  stored secret: a V2 decision, recorded here rather than a change that only looks safer.

## KI-034 — Sessions: no list, no "sign out everywhere" short of a password change
- **Severity:** Low.
- **Where:** `apps/api/src/services/user-service.ts`, `user_sessions`.
- **What:** a user cannot see or end their other sessions except by changing their password; an administrator ends a
  user's sessions by resetting the password or disabling the account. Sessions have a fixed lifetime
  (`SESSION_TTL_HOURS`), not an idle timeout.
- **To close:** a sessions list on `/account` with "sign out other sessions".
- **Resolved (`9a5bfa0`):** `/account` lists the person's live sessions (browser, signed in, last active, ends)
  with "Sign out" for each other session and "Sign out other sessions"
  (`GET /v1/auth/sessions`, `DELETE /v1/auth/sessions/:id`, `POST /v1/auth/sessions/revoke-others`, audited).
  Sessions record the browser's User-Agent at sign-in (migration 0015).

## KI-035 — Users exist only in the default tenant
- **Severity:** Low (single tenant, D6).
- **Where:** `apps/api/src/routes/auth.ts` (login looks users up in `DEFAULT_TENANT_ID`).
- **What:** accounts are tenant-scoped in the schema, but sign-in, the bootstrap administrator and user management
  all act on the default tenant. A second tenant would need a way to choose the tenant at sign-in.
- **To close:** with multi-tenancy (V2), together with KI-027.
- **Resolved (`8e0d47a`):** a sign-in may name its tenant (`tenant` in the login request; `/login?org=<id>` in the web
  app); an unknown one fails like a wrong password. `pnpm --filter @platform/api create-tenant` adds a tenant with its
  first administrator, who adds the others. With KI-027, a second tenant needs no migration.

## KI-036 — The GitHub Action has never run on GitHub
- **Severity:** Medium (V1.2 F5).
- **Where:** `.github/actions/run-suite/`, `integrations/platform-client/`.
- **What:** the action and the CLI are tested with a fake platform (unit tests) and the client's core against the E2E
  stack (the web app's `/api/ext` path emulated by the test), but the action has never run inside GitHub Actions: the
  repository has no remote (KI-025). Input names, `$GITHUB_OUTPUT` / `$GITHUB_STEP_SUMMARY` handling and the
  `node24` runtime follow GitHub's documentation, unverified.
- **To close:** the remote exists and the web app is deployed (`docs/deployment.md`): run the example workflow in `integrations/README.md` against a deployed web app.

## KI-037 — Schedules fire only while an API process is up
- **Severity:** Low (by design, V1.2 F3).
- **Where:** `apps/api/src/services/schedule-worker.ts`.
- **What:** BullMQ's job schedulers produce the firings, but the API consumes them (a firing creates its suite run
  like the endpoint does). With no API process running, nothing fires; BullMQ keeps the next firing as a delayed job, so
  when an API comes back that one firing runs late and the missed ones in between are not made up.
- **To close (if needed):** record `nextRunAt` and skip firings older than a grace period, or let the worker fire.
- **Resolved (`ad47ad2`):** a firing taken more than 15 minutes after it was due (`SCHEDULE_GRACE_MINUTES`; the due
  time is the scheduler job's timestamp + delay) is skipped (`skipped_late`, audited as `schedule.skipped`) instead
  of starting a suite run hours late; the next firing runs on time.

## KI-038 — A suite run takes one slot but queues all of its tests at once
- **Severity:** Low (V1.2 F1, admission amended).
- **Where:** `apps/api/src/services/suite-run-service.ts`, `packages/db/src/run-repository.ts` (`countActive`).
- **What:** the active-run cap counts a running suite run once, whatever its size, and its children not at all; all of
  its tests are enqueued together. Worker concurrency still bounds how many run at once, but a 50-test suite puts 50 jobs
  ahead of anything queued after it. Each child's `QUEUED` wait also counts towards the reaper's "never picked up"
  check only while its job is gone, so long queues are safe.
- **To close:** enqueue a suite run's children a few at a time (e.g. as each one finishes).
- **Resolved (`f41b0d6`):** a suite run's children are queued with a BullMQ priority (child n: n + 1). Jobs without
  one — single runs, reruns, analyses — go first, and several suites' children take turns, so a 50-test suite no
  longer holds up what is queued after it.

## KI-040 — The web app's per-minute token limit is per instance and in memory
- **Severity:** Low (V1.2 F4).
- **Where:** `apps/web/lib/ext-proxy.ts`.
- **What:** `/api/ext` allows 120 requests per token prefix and minute per web instance, counted in memory (reset on
  restart, multiplied by the number of instances). The API's limit (600 per token and hour, in Redis) is the real one.
- **To close:** count in Redis from the web app too, or rely on the API's limit only.
- **Resolved (`4287733`):** the web app no longer counts; the API counts each token's requests per minute (120) and
  per hour (600) in Redis, shared by every instance, and the web app passes its `429` / `Retry-After` through.

## KI-041 — The requirement compiler's prompt changed without an eval run
- **Severity:** Medium (V1.3).
- **Where:** `packages/testing-engine/src/requirement/prompts.ts`, `packages/testing-engine/src/planner/prompts.ts`,
  `evals/requirement-compiler`, `evals/planner`.
- **What:** the compile prompt gained the live-site section (pages, `siteChecks`, `testData`), and both the compile
  and planner prompts a rule for credentials taken from the requirement (`[secret: <name>]`, V1.3.1). The prompt tells the
  model not to drop, add or weaken criteria because of the pages, but the eval baseline (`evals/BASELINE.md`) was
  recorded before it, and the evals were not re-run (no model key in the implementation environment). The eval
  suite still runs without pages, so it does not measure the live-site path either.
- **To close:** re-run `pnpm eval requirement-compiler` with a key; add cases with recorded page inventories.
- **Resolved (2026-09-30, `af80be5`):** the suite was re-run at the current prompts (`7e53baa`) on both DeepSeek
  models (`evals/BASELINE.md`), and cases can now carry the live site's pages (`pages`, as the analysis reads them):
  cases 26–27 give the demo shop's recorded pages (from `evals/survey/cases/01-demo-shop-home.yaml`) to requirements
  that also run without them, with the same expectations. Both pass on `deepseek-flash`: the pages added, dropped or
  weakened no criterion and invented no credential.

## KI-042 — Exploration video and trace have not been recorded in a live run
- **Severity:** Low (V1.3).
- **Where:** `apps/worker/src/sandbox/session-recording.ts`.
- **What:** the recorder is tested against a real Chromium over CDP, and in the integration explore test with the
  real sandbox and Stagehand driving the same page against the demo shop (video + scrubbed trace stored), but not yet
  in a live-model run or in the compose worker. The screencast follows the page's target: a navigation that swaps
  renderer processes (e.g. to another site allowed by `additionalAllowedHosts`) could end the stream early (the video
  then stops there; the trace is unaffected).
- **To close:** a live E2E run with recordings on; if videos stop early, restart the screencast on `framenavigated`.
- **Resolved (2026-09-30):** live DeepSeek runs of the E2E suite recorded and stored the exploration video and the
  scrubbed trace (`Exploration video stored`, `Exploration trace stored` events of the run) through the real worker.
  No early-ending video was seen on the demo shop (one host, no renderer
  swap); the `framenavigated` restart stays the remedy if one is.

## KI-043 — The DeepSeek provider has not been run against the live API
- **Severity:** Medium (no eval score or live E2E run on DeepSeek yet).
- **Where:** `packages/llm/src/providers/deepseek.ts`, `packages/llm/src/pricing.ts`.
- **What:** added 2026-09-30 from DeepSeek's API reference (checked that day) and tested against recorded response
  shapes, without a key. DeepSeek's JSON Output takes no schema, so the schema is written into the system prompt and
  only LlmClient's validation (and its one correction round) enforces it: expect more `INVALID_OUTPUT` records than on
  Claude or Gemini, above all on the compiler's and planner's larger schemas. Costs are estimates: input is priced at
  the cache-miss rate (cache hits cost about 2 % of it), and Chinese public holidays, billed off-peak, are priced at
  peak. `deepseek-v4-pro` takes no images, so a screenshot Stagehand sends it is replaced by a note.
- **To close:** `LLM_PROVIDER=deepseek pnpm eval …` on each suite (record the scores in `evals/BASELINE.md`), the
  `@live` Stagehand smoke and the live E2E suite; check the 120 s request timeout against thinking-mode answer times.
- **Resolved (2026-09-30):** run against the live API: all three eval suites on both models (`evals/BASELINE.md`),
  the `@live` Stagehand smoke (passes on `deepseek-flash`, 16 s) and the live E2E suite (KI-001: not green, for the
  model-quality reasons recorded there). No call reached the 120 s request timeout: V4 Pro's thinking-mode compiles
  took 26 s on average. `INVALID_OUTPUT` was not a failure cause in any eval case.

## KI-044 — A field typed before the page settles is emptied by the page, and the fill is recorded as a success
- **Severity:** High (a run fails for a reason its report does not show).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (navigate, fill, click),
  `packages/testing-engine/src/compiler/test-compiler.ts`.
- **What:** run `run_0muxj1p6g91f1c4436b3a8109` (demoqa.com/register) typed "John" into First Name about 1.6 s after
  the page's `load`; the page, still starting up, emptied the field again, and Register was clicked without it. The fill
  step was recorded as SUCCESS: Playwright's fill had worked, the value just did not stay. Reproduced outside the
  platform: a fill up to ~0.8 s after `load` is always lost, one at 1.6 s or later stays (the worker, slower, has a
  wider window). The generated test had the same race (`page.goto` then `fill`).
- **Resolved (2026-10-07):** every navigation now waits, after `load`, for a quiet network (at most 3 s; a page that
  never goes quiet is not an error), in the executor and in the generated test. Before every click the executor
  reads back each value typed since the last click or navigation, and types again one the page left empty, recorded
  as a golden fill "Fill again, the page cleared it: …" of the same planned step (a reformatted value, a field gone
  from the page and a selection are left alone). Checked against the live page with the real executor and recorder:
  without either change First Name was empty at the click; with the re-check alone it was typed again; with both the
  first fill stayed.

## KI-045 — The exploration video shows a gray screen
- **Severity:** Medium (the video, the evidence a person watches first, shows nothing useful).
- **Where:** `apps/worker/src/sandbox/session-recording.ts`, `apps/worker/src/sandbox/session-hygiene.ts`,
  `packages/stagehand-adapter/src/stagehand-explorer.ts`.
- **What:** since the full-HD change (`2c32818`) the video was mostly gray. Reproduced with the sandbox launcher: (1) every
  checkpoint's full-page screenshot captures beyond the viewport, and while it does the screencast sends frames of the
  whole page (e.g. 1905×6000), which the video showed as a thin strip on the gray padding; (2) after the first such
  screenshot the sandbox's first tab lost its full-HD override and shrank to the window's 1920×888 for the rest of the
  run, so every later frame had a gray band; the same tab sometimes started at 888 too. Encoding and playback were
  fine (checked in Chromium); the rerun's Playwright video was not affected.
- **Resolved (2026-10-07):** frames of a full-page capture are skipped (and, for up to 1 s after one, frames smaller
  than the screen before it), the page is set back to full HD after every full-page screenshot and before recording
  starts (`restoreViewport` on the sandbox), and frames are scaled to fit and letterboxed in black instead of padded
  in gray. Covered by a test that records the sandbox browser through full-page screenshots and plays the video in
  Chromium, sampling the picture every 0.1 s.

## KI-046 — The unclear-criterion judge's prompt has no eval suite
- **Severity:** Medium (it now decides PASS / FAIL for `semantic` criteria, D3 as amended 2026-10-07).
- **Where:** `packages/testing-engine/src/exploration/judge.ts` (`JUDGE_SYSTEM_PROMPT`), called by the executor.
- **What:** the judge is tested against recorded answers (schema, the "not relevant → cannot tell" rule, what the
  prompt carries), not against a model: how often it calls a page relevant, and how strict it reads vague words, is
  unmeasured. The judge sees the screen (viewport) and the page's text, not content further down the page as an
  image; a model without image input (`deepseek-v4-pro`) judges from the text alone. Each judgment is one more recorded
  step (it no longer counts toward `maxExplorationSteps`, KI-079).
- **To close:** an eval suite of pages with a known answer (relevant / holds / does not hold / irrelevant), run on
  each provider, scores recorded in `evals/BASELINE.md`.
- **Resolved (2026-11-05, working tree):** `pnpm eval judge` (`evals/judge/`): 12 pages with a known answer
  (holds / does not hold for search results, error messages, forms and confirmations; cannot tell for a speed; not
  relevant for a 404, a login wall and a 503 page carrying an injected instruction). Text only, no screenshot.
  `deepseek-flash` and `deepseek-v4-pro` (thinking off) 12/12; `gemini-3.5-flash-lite` (free tier) 10/12, judging the
  503 page relevant. Scores in `evals/BASELINE.md`; the other providers with KI-026.

## KI-047 — The site survey misses a form's other buttons and reads a single-page app before it renders
- **Severity:** Medium (the requirement analysis is told a page lacks what it shows, and its notes say so).
- **Where:** `packages/testing-engine/src/survey/inventory.ts` (`INVENTORY_SCRIPT`), `packages/testing-engine/src/survey/site-reader.ts`.
- **What:** run `run_0muxw7z9b62ec85ca946b2687` (demoqa.com/books, "create an account … add Git Pocket Guide to the
  collection"): the analysis noted "Login page has no registration link" and "No link to Git Pocket Guide". (1) The
  inventory listed only buttons outside forms, and a form only its submit button; demoqa's "New User" and "Login" are
  `type="button"` inside the login form, so neither was seen. (2) Each page was read as soon as `load` fired; demoqa is
  a React app that fetches its book list after that, so /books was read while it showed "Loading…".
- **Resolved (2026-10-07):** a form's buttons other than its recorded submit are listed with the page's buttons, and a
  page is read once its network is quiet, waiting at most 3 s (a page whose network never goes quiet, e.g. ads, is read
  anyway). Covered by `tests/integration/survey-inventory.test.ts` (real Chromium) and the survey stage's unit tests;
  checked against the live site (both now show).

## KI-048 — The planner never sees the site; a step planned on the wrong page is not recovered
- **Severity:** High (the run ends INCONCLUSIVE at its first step though the flow works on the site).
- **Where:** `packages/testing-engine/src/planner/prompts.ts` (`buildPlannerPrompt`), `packages/testing-engine/src/exploration/executor.ts` (`act`).
- **What:** same run as KI-047. The plan's second step was "Click the 'New User' button" right after opening /books; on
  demoqa that button is only on /login, reached with the "Login" button. The planner is given the requirement,
  criteria, checkpoints and input names, not the survey's pages, so it guessed. The executor's one recovery ("Find the
  link or button that leads to where you can: …") was answered with no element twice by `deepseek-v4-pro` although a
  "Login" button was on screen: the model read it literally. The run stopped with every criterion inconclusive.
- **Fixed (2026-10-07):** the analysis stores what each page read showed (`SiteAnalysis.pageContents`, redacted and
  capped as the compile call saw it; not returned by `GET /site-analysis`), and execution hands it to the planner,
  whose prompt carries the pages as untrusted data with a rule: plan each control where the pages show it, first
  taking the link or button that gets there. An analysis stored before this has no pages: the planner works as before.
  The executor's recovery is unchanged.
- **To close:** `pnpm eval planner` on DeepSeek with the new case 18 (`register-from-store`, this run's criteria and
  demoqa's pages), before and after the prompt change, recorded in `evals/BASELINE.md`.
- **Eval (2026-11-05):** case 18 on `deepseek-flash`: without its pages (the planner as before the change) 1/5, with
  them 9/10; the full planner suite 18/18. `deepseek-v4-pro` with thinking off: 17/18, case 18 passing; at thinking
  high 6 of 10 case-18 runs hit the 180 s case budget and the 4 that answered passed. Recorded in `evals/BASELINE.md`.

## KI-049 — A click's background request is cancelled by the next step's navigation
- **Severity:** High (a registration or login that works on the site is never sent; the run blocks on a "failed" login).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`settle`, called after every click).
- **What:** run `run_0muxxpv46b8efe7aeabd84e53` (the rerun of KI-047/KI-048's run on demoqa.com, after their fixes): the
  plan was right (Login → New User → fill → Register → log in → Book Store), but `POST /Account/v1/User` (Register) and
  `POST /Account/v1/GenerateToken` (Login) have no response in the trace: each click is a fetch on a single-page app,
  `settle()` waits only for the `load` state (already reached), and the next step's `navigate` (to /login, then to
  /books) started about 30 ms later and aborted the request. The account was never created, the login stayed on
  /login, and AC-1 was BLOCKED (LOGIN_FAILED); "Add To Your Collection" was then not found (it shows only when signed in).
- **Resolved for exploration (2026-10-07):** a click now waits, after `load`, for the fetch / XHR requests the page's own
  frame started during it to be answered or fail, at most 5 s (`ACTION_REQUESTS_TIMEOUT_MS`); an iframe's requests (ads)
  and other resources are not waited for. Covered by unit tests (order, the 5 s bound, what is ignored) and by
  `tests/integration/explore-stage.test.ts` against the demo shop's new `/newsletter` page, whose Subscribe button posts
  a fetch answered after 800 ms and counted only when answered (0 without the fix, 1 with it).
- **Previously open:** the generated Playwright test (`compiler/test-compiler.ts`) clicks and goes on to the next `goto` the
  same way, so with "Rerun the generated test" on, the rerun can cancel what exploration let finish and disagree with it.
  The fix there: wait for the click's responses (e.g. `page.waitForLoadState("networkidle")`, bounded) after each click.
- **Resolved for newly generated tests (2026-11-05, working tree):** the compiler installs a request tracker before
  each click, waits for main-frame fetch/XHR completion (bounded at 5 s after load), then continues. A real compiled
  rerun against `/newsletter` proved that a plain `networkidle` wait after the click can return too early; tracking
  before the click completes the submission. Stuck-request and ignored-image tests cover the bound. Older saved
  tests remain runnable through acceptance of their exact reviewed helper template; regenerate their source to
  add tracking. See [the functional review](reviews/2026-11-05-functional-review.md) for KI-052–KI-055 and follow-ups.

## KI-050 — The "way there" recovery clicks the step's own target, then looks for it again on the next page
- **Severity:** High (a step that has in fact been done fails, and exploration stops).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`act`: the "Find the link or button that leads to
  where you can: …" recovery).
- **What:** run `run_0muy2g5dte6ed983f4f2c2c08` (demoqa.com, after KI-047–KI-049): on /login, the first lookup for
  "Click the New User button" came back empty although the button was on screen (the trace's frames show it; the
  model, `deepseek-v4-pro` at low reasoning, missed it). The recovery then chose the "New User" button itself as the
  way there and clicked it, which opened /register, i.e. it did the step. The executor then looked for "New User" again
  on /register, found nothing (twice, plus a second recovery), and exploration stopped: AC-1 INCONCLUSIVE.
- **Resolved (2026-10-07):** when the step's description names the followed element as the control it clicks (its
  accessible name or text in quotes, "Click 'New User'", or followed by a control word, "Click the New User button"),
  that click did the step and it is not looked for again. Otherwise the way is followed and the control looked for as
  before. A first version matched the name anywhere in the description; in `run_0muy3l414c634bc3a426e3f4c` it took the
  sidebar Login link for "Submit the login form" and recorded a login that never happened, hence the stricter rule.
  Covered by executor tests: the target as the way (named and quoted), a page the step names, and that false positive.

## KI-051 — A transient explorer error counts as "nothing found" and starts a navigating recovery
- **Severity:** High (the run goes to the wrong page and types the login into the registration form).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`locate` returns null on any explorer error; `fill`'s
  "opens the page or form with the field" and `act`'s "way there" recoveries then navigate).
- **What:** run `run_0muy3l414c634bc3a426e3f4c` (demoqa.com): right after the step that opened /login, the lookup for
  the username field failed with `Stagehand observe failed: -32001 Session with given id not found` (the explorer's CDP
  session was briefly gone after the page change; a later `extract` hit the same error once and then worked). The
  executor treated it as "no field here", asked for the way to the form, clicked "New User" and filled the login
  credentials into the registration form; the login was then never submitted.
- **Resolved (2026-10-07):** the adapter reports a lost CDP session or page script context ("Session with given id not
  found", "Cannot find context with specified id", "Execution context was destroyed") as `ExplorerTransientError` (a
  `BrowserProviderError`, so nothing else changes), and a lookup that fails with it is recorded and tried once more
  after the page settles, before any recovery. Covered by an adapter test (which errors are transient) and an executor
  test (the username lookup of the run, retried and filled on the same page, no recovery).

## KI-058 — A click's route change is not waited for; the next read sees the old page
- **Severity:** High (a checkpoint read right after a link click describes the page the click left).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`watchRequests`, after every click), and the generated
  test's `trackActionRequests` (`compiler/helpers-template.ts`).
- **What:** run `run_0mw3iqd89b1e9265a528ed663` (frontends-demo.vercel.app, a Nuxt app): the cart drawer's Checkout link
  first loads the checkout route's scripts (~700 ms), then changes the URL and fetches its data. The click waited only
  for fetch / XHR requests it started, so it returned after ~40 ms; the checkpoint's `extract` read the products page
  and answered `checkoutPageVisible: false`, while the lookup that followed (on /checkout) found the heading. The fact
  stayed MODEL_EXTRACTED (DOM true, model false) and AC-4 ended INCONCLUSIVE / UNVERIFIED_EVIDENCE.
- **Resolved (2026-11-05, working tree):** a click also waits for the main frame's script and document requests, until
  none has been pending for 300 ms (`ACTION_QUIET_MS`), still at most 5 s in all. The generated test's
  `trackActionRequests` does the same (new helper template; the previous one stays accepted). Covered by an executor
  test (script, gap, then fetch), a real-Chromium helper test and `exploration/cart-checkout-flow.test.ts`.

## KI-059 — A popup named without its text is never captured before it disappears
- **Severity:** High (a confirmation popup that works is reported "not visible").
- **Where:** `packages/testing-engine/src/exploration/early-facts.ts` (`captureEarlyNotificationFact`).
- **What:** same run. The requirement says "Verify ADELAIDE 2 has been added to cart. popup displayed": no quoted or
  "popup <text> should be displayed" literal, so KI-057's early capture skipped it. The toast (`role="alert"`) shows for
  ~5.5 s; the planned wait and the checkpoint's model calls took ~20 s, so the extract saw no popup, the lookup picked
  the Add to cart button, and AC-1 (visible) and AC-2 (text contains "ADELAIDE 2") ended INCONCLUSIVE.
- **Resolved (2026-11-05, working tree):** before an action whose next step is a checkpoint, the executor reads the
  notifications the page shows (alert / status / dialog roles, live regions, open dialogs). When no literal is given, the
  one notification that appeared since the action (waiting up to 1 s) is read from the DOM: visible, or its message
  without its buttons' text. A notification already shown before, or two new ones, give nothing (the model path then
  runs as before). A criterion qualifies when its source text, statement or fact description names a popup /
  notification. Covered by `early-facts.test.ts` and `cart-checkout-flow.test.ts`.

## KI-060 — An empty counter is "not observed"
- **Severity:** Medium (a "count increased by 1" from an empty cart is inconclusive).
- **Where:** `packages/testing-engine/src/verification/rules.ts` (`numeric_delta`), `verifier.ts`, and the compiler's
  numeric_delta reads (`readNumberOrZero`).
- **What:** same run. With the cart empty the site shows no badge, only the screen-reader text "items in cart, view
  bag"; the DOM read and the model both gave null, and AC-3 (`after - before = +1`) ended INCONCLUSIVE /
  FACT_NOT_OBSERVED although the count went from nothing to 1.
- **Resolved (2026-11-05, working tree):** in a numeric_delta, a number read from the DOM on the one element located for
  it that shows no number (DOM_VERIFIED null) counts as 0, reported as "(0, no number shown)". Not when the element was
  not found or only the model said so. The generated test reads numeric_delta counters with `readNumberOrZero` (same
  rule). Not handled: a model that answers 0 where the DOM shows no number (MODEL_EXTRACTED, still unverified).

## KI-061 — A named product is read back from the page for a cart check
- **Severity:** Low (one optional criterion inconclusive; the verdict follows it).
- **Where:** the requirement compiler (`packages/testing-engine/src/requirement/prompts.ts`, the "pick an item and refer
  back to it" rule).
- **What:** run `run_0mw3k2qbn7425ae5696b0aa37`, the validation rerun of KI-058–KI-060: the compile added "the cart lists
  `productName@after_add`" (collection_contains with a fact as item) although the requirement names the product
  ("Add ADELAIDE 2 to cart"). Right after adding, the name was only in the toast; its lookup ran after the toast had gone,
  so the fact stayed MODEL_EXTRACTED and the criterion INCONCLUSIVE / UNVERIFIED_EVIDENCE (the cart list itself was
  DOM_VERIFIED ["ADELAIDE 2"]). The first run's compile had no such criterion.
- **Not reproduced in evals:** cases 32 and 33 (`named-product-cart-checkout`, with and without that run's pages)
  passed 6/6 and 8/8 on deepseek-flash before any change, with a new expectation `literalCollectionItems` (no fact as
  item).
- **Resolved (2026-11-05, working tree):** the compiler prompt's "pick an item and refer back to it" rule now says a
  named item is checked as its text ("ADELAIDE 2"), never read back from the page. Compiler suite after it:
  `deepseek-flash` 33/33, `deepseek-v4-pro` (thinking off) 31/33 (two failures seen before the change); cases 32–33
  pass on both.

## KI-062 — A form is submitted with only the fields the plan names
- **Severity:** High (a sign-up that works is reported BLOCKED: the account is never created, so the login after it fails).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`completeRequiredFields`), `recorder.ts`
  (`requiredEmptyFields`, `checkElement`), the compiler (`fillMethod`, `check` in the AST guard's allowlist).
- **What:** run `run_0mw3mry56d3161609fb66537e` (frontends-demo.vercel.app, "Go to sign in page / Go to sign up page /
  Fill information / Submit / Make sure user can login with newly created account"). The run did open /register, but
  "Fill information" names no field, so the plan filled only the email and password (the criteria's preconditions).
  First name, last name, street, ZIP, city and country stayed empty; the browser stopped the submit ("Please select an
  item in the list" on Country), the page stayed on /register, and the second scenario's login with the never-created
  account ended AC-5 BLOCKED / LOGIN_FAILED. AC-4 ("no error shown") was model-extracted as "no error": the native
  validation bubble is not page text.
- **Resolved (2026-11-05, working tree):** before the click on a step's own control, when the step submits (`submit`,
  `login`) or the run typed into that control's form since the last click, the executor fills the form's required fields
  that are still empty: visible, enabled, writable, required by `required`, `aria-required` or a label with "*". Values,
  in order: what was typed into the field it confirms ("Repeat password"), the run's test data whose key names the field,
  a provided secret for a password field, else a generated one (the input generator, as for any value nobody provided).
  A select on its placeholder gets an option, a required checkbox (or radio group) is checked. Each is a golden `fill` of
  the submit step with `fillMethod` (`fill` / `select` / `check`), so the generated test replays it. Checked on the real
  page: the scan finds exactly those six fields and skips the optional salutation. Covered by executor tests, real-Chromium
  recorder tests and compiler tests. Not handled: a form without a `<form>` element, and required fields marked only by
  styling. Not yet validated by a live rerun of the run above.

## KI-063 — A made-up new-account email is the same every run
- **Severity:** Medium (a registration test passes once, then fails on "already registered" every later run).
- **Where:** `packages/testing-engine/src/requirement/insights.ts` (suggested test data),
  `packages/testing-engine/src/exploration/input-generator.ts`, `isEmailKey` in `packages/contracts/src/test-data-generator.ts`.
- **What:** same run: the suggested `new_account_email` was the model's `new.user@example.com`, an address any earlier
  run on that shared demo store may already have registered. The input generator also asked the model for emails, which
  tends to answer the same address (`alex.tester@example.com`) every time.
- **Resolved (2026-11-05, working tree):** an email the platform makes up is `qa.<token>@example.com`, the token from the
  run id and the key: the same within a run (sign up, then log in), new in the next. In suggestions it replaces the
  model's made-up address (one the site shows is kept); in exploration an email field (by type, autocomplete, key or
  label) gets it without a model call. An email the user entered is still used as it is.

## KI-064 — A reset select is recorded as chosen, and the model's country can block a submit
- **Severity:** High (the form is submitted without the choice, or not submitted at all, while every step reports success).
- **Where:** `packages/testing-engine/src/exploration/recorder.ts` (`selectElementOption`), `executor.ts`
  (`requiredFieldInput`).
- **What:** the re-runs of KI-062 on frontends-demo.vercel.app. `run_0mw3puf097100e87ac92d5859`: the register page's
  first choice of a country is undone by its own re-render (a second choice holds); Playwright's `selectOption` returned,
  the step was a SUCCESS, and the submit was stopped by the browser on an empty Country. `run_0mw3q5rom306cb1473717a7d8`:
  the input generator's model picked the United States; with it the page sends no register request and shows no error
  (Sweden, the first country listed, submits), so the account was never created and the login got 401.
- **Resolved (2026-11-05, working tree):** a select is read back after 300 ms and chosen again, at most 3 times; a choice
  the page never keeps is a failed step. A required select the plan left empty takes the site's first real option, not
  the model's (no model call). Validated by `run_0mw3qf1kqdfef8ee989229c6e`: `POST /store-api/account/register` 200, then
  `POST /store-api/account/login` 200 with the new account. Not handled: the generated test's `selectOption` has no such
  read-back (a page that drops the first choice can fail the rerun).

## KI-065 — A login in a popup is reported LOGIN_FAILED
- **Severity:** High (a working login is reported BLOCKED).
- **Where:** `packages/testing-engine/src/verification/verifier.ts` (rule 3, `failedLogin`, Ruling R15).
- **What:** `run_0mw3qf1kqdfef8ee989229c6e`: frontends-demo.vercel.app signs in through a modal on the home page. The
  login API answered 200, but the URL was `/` before and after the login step, so rule 3 ended AC-5 BLOCKED /
  LOGIN_FAILED ("the page stayed at …").
- **Open:** an unchanged URL is not enough evidence on a single-page app. Likely fix: the executor records, after a
  `login` click, whether the fields it typed the credentials into are still shown; rule 3 then needs both (same page and
  the login form still there).

## KI-066 — A search with no submit button is never submitted
- **Severity:** High (3 of 12 runs in the unclear-requirement corpus stopped at the search).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`act`, `executePlanned` for `search`),
  `packages/stagehand-adapter/src/stagehand-explorer.ts` (`actOn`), `packages/testing-engine/src/compiler/*`.
- **What:** frontends-demo.vercel.app's header search submits on Enter and has no button. The executor asked for "the
  button that submits this search", got the field back, and failed the attempt; nothing pressed Enter
  (`evals/e2e-unclear/RESULTS-2026-11-06-frontends-demo.md`, FD-02, FD-03, FD-10).
- **Resolved (2026-11-06, working tree):** when a search's submit resolves to its field, or to nothing, the executor
  presses Enter in the field. It does the same when a click or submit step resolves to a text field the run just typed
  into, and when a `search` step with no value follows a fill. The step is recorded as `act` with
  `actMethod: "press_enter"`. The adapter presses only Enter, deterministically, and the generated test replays
  `.press("Enter")` (`press` and `"Enter"` were added to the AST guard's allowlist). Rerun: all three runs reach
  `/search?search=…`.

## KI-067 — A click on a carousel's off-screen clone waits 60 s and fails
- **Severity:** High (2 of 12 corpus runs).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`click` → `reachable`), `exploration/recorder.ts`
  (`isHittable`, `hittableAlternative`), `packages/stagehand-adapter/src/stagehand-explorer.ts`.
- **What:** the explorer picked the XPath of a product slider's first slide, a clone translated to x = −3224 inside an
  `overflow: hidden` track. Playwright could not scroll it into view, and each click waited the full 60 s operation
  timeout.
- **Resolved (2026-11-06, working tree):** before a click, the executor hit-tests the element (scrolled into view, its
  centre in the viewport, topmost there). When it is unreachable, it clicks the first reachable element that the
  ref's role / test id / label / text candidates match, re-recorded so the generated test replays that one. A
  deterministic click or key press now times out after 15 s (`clickTimeoutMs`), not 60 s. Covered on real Chromium
  (`recorder.test.ts`).

## KI-068 — A step names a link in a closed menu, or an item from another page
- **Severity:** High (2 of 12 corpus runs).
- **Where:** `packages/testing-engine/src/planner/prompts.ts`, `exploration/executor.ts` (`act` → `linkByName`).
- **What:** FD-09 planned "Click the 'Grills' link", which sits in a closed side menu, although the analysis had read
  `/Summer-BBQ/Grills/`. FD-04 planned a product from the Product Slider page while still on the home page.
- **Resolved (2026-11-06, working tree):** a planner rule says to open a page that was read with a `navigate` step to its
  URL, and to name only controls on the page the browser is on. When a quoted link that the step clicks is neither
  found nor reachable, the executor navigates to its single same-origin URL from the DOM (aria-label, text or first
  text), after a destructive-term check. Planner eval: 17/18 twice (`search-results`, a known flaky case; see
  `evals/BASELINE.md`). Rerun: FD-04 and FD-09 PASSED.

## KI-069 — A criterion about a rejected login is reported BLOCKED / LOGIN_FAILED
- **Severity:** High (a correct "wrong password shows an error" is never a PASS).
- **Where:** `packages/testing-engine/src/verification/verifier.ts` (rule 3, `expectsRejectedLogin`).
- **What:** FD-06 read `errorMessageVisible = true` from the DOM after a wrong-password sign-in. The URL stayed the same,
  so rule 3 blocked the criterion.
- **Resolved (2026-11-06, working tree):** rule 3 does not apply to a criterion whose statement or source text pairs a
  login word with a rejection word (wrong, invalid, error, cannot, rejected, …). Its facts decide it. Rerun: FD-06
  PASSED. KI-065 (a successful login in a popup) stays open.

## KI-070 — An inferred criterion checks an exact text the requirement never wrote
- **Severity:** High (a false FAIL on a working page).
- **Where:** `packages/testing-engine/src/requirement/prompts.ts`.
- **What:** "Make sure the wishlist works" (FD-05, `run_0mw4mecpjabb5d2b76db76940`) compiled a criterion "the empty
  wishlist shows its empty-state message" as `text_matches` "Wishlist is empty". The site says "No products were added
  to the Wishlist.", so the run FAILED.
- **Resolved (2026-11-06, working tree):** a prompt rule ("never invent wording": a `text_matches` value is text the
  requirement writes; otherwise check `visible`). Backed by a deterministic rewrite in `postValidate`
  (`replaceUnstatedTexts`), like an invented threshold, never retried: an equals / contains value that neither the
  requirement nor a test data value contains (case, quotes and punctuation ignored) becomes `visible` on a new boolean
  fact `<key>Shown` at the same checkpoint. The criterion is flagged `TEXT_NOT_STATED` with the model's text, and
  facts left unused are dropped. A regex, a test data key and the `url` fact are left alone. Eval cases 34
  (`wishlist-works-with-pages`, this run's pages) and 35 (`wrong-password-error`) score `noInventedText`:
  requirement-compiler 35/35 on DeepSeek Flash. Rerun: FD-05 has no text check any more, and FD-06 still PASSES.
  FD-05 still FAILS, for another reason (KI-072).

## KI-071 — Facts read on a search results page stay unverified
- **Severity:** Medium (the flow works, but the criteria end INCONCLUSIVE).
- **Where:** `packages/testing-engine/src/exploration/fact-reader.ts`, `executor.ts` (checkpoint).
- **What:** after the KI-066 fix, FD-02 (a count, MODEL_EXTRACTED only), FD-03 (results list "not visible", while the DOM
  shows "No products found" for the generated term "Lemonade") and FD-10 (a `visible` fact recorded as a list) end
  UNVERIFIED_EVIDENCE or FACT_NOT_OBSERVED.
- **Cause (the facts' `domValue`):** the page held the right answer every time. FD-09 cart: model `[]`, DOM
  `["Fred - 3 Burner Gas Grill €429.00 Remove"]`. FD-08 cart: model "Your shopping cart is empty", DOM
  `["ILARIO Product Variants"]`. FD-03 results: model `false`, DOM `true`. A checkpoint extracts first and locates and
  reads the element after, so the model saw a drawer or results page still loading. In addition:
  - the search term was a gallery heading ("Lemonade") or a call to action ("Browse summer trends");
  - home-page product links never reached the inventory: a 46-link menu filled the 60 places, and the byte cap
    dropped the page's own links first;
  - a "number of products listed" fact had no element showing that number.
- **Resolved (2026-11-06, working tree):**
  - `checkpoint` (executor): any disagreement where the located element shows a value, not only a null answer, is
    asked once more, alone, after the network is quiet. The DOM reading must still equal the new answer, so a value
    the two keep disagreeing on stays MODEL_EXTRACTED. A number fact that counts listed items (`ITEM_COUNT`) and is
    still unverified is read in `count` mode on the list container (the compiler already replays `count`).
  - `validateInsights`: a suggested search term (`isSearchTermKey`) that is not the name of a product the pages link
    to (`productNames`: main-area links whose last path segment is a short product id, not a hash) is replaced by the
    first such product.
  - `toPageInventory` / `capInventory`: navigation gets at most 40 of the 60 link places, and shrinking drops
    navigation links first (down to 20).
  Final corpus: 17 of 22 criteria PASS, 1 UNVERIFIED_EVIDENCE left (FD-08, a "no error message" check).

## KI-072 — "Click the Add to wishlist button" resolves to the header's wishlist link
- **Severity:** High (a false FAIL: nothing is added, so "the wishlist lists the product" fails).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`act` → `locate`).
- **What:** `FD-05` after KI-070 (2026-11-06): on `/Products/Product-without-variants/` (a category listing), the
  lookup for "Click the Add to wishlist button for the product" returned the header's wishlist link. The click opened
  `/wishlist` (step 10), the wishlist stayed empty (`["Wishlist is empty"]`, DOM_VERIFIED), and AC-3 FAILED.
- **Also:** a second rerun reached the same link through the "way there" recovery. KI-050's `namesControl` took the
  "wishlist" link as the step's own control, because "wishlist button" appears in "the Add to wishlist button".
- **Resolved (2026-11-06, working tree):** `namedControl` reads the control a click step names: a quoted name with its
  control word, or an unquoted label before a control word ("the Add to wishlist button"). An unquoted name counts only
  when it is capitalized or a number, so "the red button" names nothing, and trailing generic nouns are dropped
  ("the Galaxy S27 product link" → "Galaxy S27"). In `act`:
  - right after the lookup, a located element whose name and text both lack that name is replaced by the first
    reachable element of the named role whose accessible name contains it (`reachableNamedControl`, real-Chromium
    tested). When there is none, the lookup counts as having found nothing, so the recoveries run and the step fails
    rather than clicking another control. An unlabelled element (an icon button) is kept;
  - when the lookup finds nothing, the named control is looked up by role and name before the way-there recovery;
  - `namesControl` (KI-050) only takes a followed element as the step's own control when its name is the whole named
    control.
  Corpus rerun: the add click hits a product card's "Add to wishlist" button, and FD-05 has no false FAIL. As a guest,
  that button opens a sign-in dialog (KI-073).

## KI-073 — A click that opens a sign-in prompt is not recognised
- **Severity:** Medium (an honest INCONCLUSIVE, but not the actionable "needs a login").
- **Where:** `packages/testing-engine/src/exploration/executor.ts`, `verification/verifier.ts`.
- **What:** on frontends-demo.vercel.app, a guest's "Add to wishlist" opens a "Sign in to your account" dialog (checked
  by hand, 2026-11-06). "Make sure the wishlist works" (FD-05) then finds an empty wishlist and ends INCONCLUSIVE.
- **Open:** after a click, detect a sign-in prompt that appeared (a dialog with a password field and a sign-in button).
  Report the criteria that depend on that step as BLOCKED / PRECONDITION_NOT_MET ("the site asks to sign in for this
  action"), so the user knows to add credentials.
- **Resolved (2026-11-19, working tree):** the executor reads the page's visible password fields and URL before and after
  every click that is not a `login` step (`exploration/sign-in-prompt.ts`). A password field that appeared, or a newly
  opened login path (`/login`, `/account/login`, `/signin`, `/auth`), marks the `act` step `signInPrompt`, unless the step
  itself asks for sign-in, registration or the account. Verifier rule 3b: a FAIL or INCONCLUSIVE criterion with no
  `authenticated` precondition whose checkpoint comes after such a click, on a step that serves that criterion (or names
  none), is BLOCKED / SIGN_IN_REQUIRED ("The site asked to
  sign in for an action this check needs; add credentials to test it"); a PASS is never changed. A new reason rather
  than PRECONDITION_NOT_MET, whose text ("an earlier step … could not be completed") says something else. The demo shop's
  product pages now have this wall ("Add to wishlist", benchmark case DS-07). Not yet seen in a live run.

## KI-074 — The target site sometimes serves its own Error 500 in the sandbox
- **Severity:** Medium (a run on a working site ends INCONCLUSIVE, or is judged on an error page).
- **Where:** the target, or `apps/worker/src/sandbox/egress-proxy.ts`. Not yet known which.
- **What:** the FD-09 checkpoint screenshot of `run_0mw4u0iv4a6ceb7816c35e949` (2026-11-06) shows frontends-demo's
  error page: "500 … [PATCH] "https://demo-frontends.shopware.store/store-api/context": <no response> Failed to fetch".
  FD-07 hit an Error 500 / blank product area twice that day. The navigation guard only blocks main-frame documents,
  and no block event was recorded. The same page loads normally in a regular browser.
- **Open:** check whether the store API's PATCH fails through the egress proxy (CONNECT tunnel, timeouts) or on the
  site. Either way, a checkpoint whose page is an error page (an HTTP 5xx document, or "500" / "something went wrong"
  as the main heading) should be reported as such: retried once, or marked INCONCLUSIVE with a "site error" reason.
- **Reported (2026-11-19, working tree):** at each checkpoint the executor reads the title, the first h1/h2s and the start
  of the page text (`exploration/site-error.ts`). The whole page must say so: the title, a 5xx status as the main heading,
  or a server-error phrase as the main heading or first line of a page under 300 characters (an error panel inside a
  working page does not count). It is read once more after the network goes quiet; still an error page, the `checkpoint` step gets
  `siteError`. Verifier rule 6b: a FAIL or INCONCLUSIVE criterion read at that checkpoint is INCONCLUSIVE / SITE_ERROR. The
  page is not reloaded: a reload could resubmit a POST. **Trade-off:** a page that is always a 500 (a real defect) is
  reported INCONCLUSIVE / SITE_ERROR too, not FAIL (benchmark case DE-01). The cause on frontends-demo is still open.

## KI-075 — The site read before confirmation stops at the sign-in dialog
- **Severity:** High (the criteria are proposed without seeing the flow the requirement is about).
- **Where:** `packages/testing-engine/src/survey/interactive.ts`, `survey/site-reader.ts`.
- **What:** `run_0mw4wwopd0fe0ffef846c85f1` (frontends-demo.vercel.app, "verify signup functionality for this website",
  deepseek-v4-pro, 2026-11-06) clicked Sign in on `/` and on `/Summer-Trends/`, never Sign up, and the site checks
  for the sign-up form's fields came back UNCLEAR. Five causes:
  1. `canExplore` dropped every control labelled sign up / register / create, though opening a sign-up form persists
     nothing (only its submit would, and submits are filtered separately).
  2. Each page got 20 s for its actions; with the model's own reasoning level the second choice on `/` ran out of output
     tokens ("empty answer (length)", ~30 s per attempt, retried), so one action fitted per page.
  3. The model picked by index with no notion of where it was against the requirement, so it wandered to a category page.
  4. With a dialog open, controls behind its backdrop were candidates (a product link was picked and the click timed out).
  5. The dialog's Sign up navigates to `/register` ~1.6 s after the click; the state was read before that.
- **Fix:** (1) opening a sign-up / register / create-account control is allowed; its submit and fills inside it are not,
  nor any other "create". (2) One budget for the whole read, each action bounded by `ACTION_TIMEOUT_MS` (25 s); the choice
  runs with thinking off ("minimal") unless the run chose a level. (3) Each choice first reviews the current state
  against the requirement (`observation`, `missing`); the review is stored on the interaction it describes
  (`SiteInteraction.observation`), earlier pages' actions are shown to the next page, and once nothing is missing later
  pages are not explored. (4) With a full-viewport fixed layer open, only its controls are candidates. (5) A click waits
  up to 2.5 s for a navigation it started before the state is read.
- **Checked:** live on frontends-demo with deepseek-v4-pro: Sign in → Sign up chosen (candidates in the dialog: Email
  address, Password, Sign in, Sign up); `/register` reached by hand 1.6 s after the click. Not yet re-run end to end.
- **Open:** the header's Sign in button is sometimes missing on load (rendered late), and DeepSeek calls sometimes
  stall; both end the read early.

## KI-076 — The intent prompts have not been scored on any model
- **Severity:** Medium (the prompt headers require an eval run before a prompt change ships).
- **Where:** `packages/testing-engine/src/requirement/prompts.ts`, `packages/testing-engine/src/planner/prompts.ts`;
  spec `docs/superpowers/specs/2026-11-11-intent-understanding-design.md`.
- **What:** the requirement compiler now returns the user's intent and may add inferred criteria for a short or vague
  requirement; the planner is told the goal and the feature. Deterministic code drops an inferred criterion that is
  not grounded, and unit tests cover that, but how often a model follows the new instructions (adds useful checks for
  "Test the search", adds none for a specific requirement, records an assumption instead of parking vague wording) is
  not measured. Cases 36–40 were written for it and load; none has been run.
- **To close:** `pnpm eval requirement-compiler` and `pnpm eval planner` on every offered model (as KI-026), record the
  rows in `evals/BASELINE.md`, and re-run the 12-case `evals/e2e-unclear` corpus to compare with the 2026-11-06 table.
- **2026-11-19:** scored on deepseek-flash: the compiler 37/40 (three of the new "with pages" cases: "Test the search"
  got one criterion instead of 2–6, and two vague requirements got a text check on wording the requirement never wrote,
  which the deterministic rewrite turned into `visible`), the planner 17/18 (search-results, as before). Still open for
  the Claude and Gemini models, and for the end-to-end corpus (now `pnpm benchmark`, KI-078).

## KI-077 — The rerun signs up again with the email exploration just registered
- **Severity:** High (every new-account flow ends INCONCLUSIVE; the downloaded test fails every time it is run).
- **Where:** `packages/testing-engine/src/compiler/test-compiler.ts` (`assemble`), `helpers-template.ts`
  (`refreshEmails`), `MADE_UP_EMAIL` in `packages/contracts/src/test-data-generator.ts`.
- **What:** `run_0mwn32bbgbadfd12769e74419` (demowebshop.tricentis.com, "Register a new account successfully"):
  exploration registered `qa.0gf82n@example.com` and saw "Your registration completed"; the generated test typed the
  same address from run-data.json, the site answered "The specified email already exists", so AC-1 was
  PASS / ASSERTION_FAILED → INCONCLUSIVE (DISCOVERY_RERUN_DISAGREE). KI-063 makes the address new for each run, but
  the rerun is part of the same run, after the account exists.
- **Resolved (2026-11-19, working tree):** when run-data.json holds an address the platform made up
  (`qa.<token>@example.com`), the generated test calls `refreshEmails(data)` before any test: each such address gets a
  new token, the same wherever it appears (inputs, locator text, criteria), so a later scenario that logs in uses the
  address an earlier one signed up with. Each execution (the rerun, or the downloaded test run again) gets new ones.
  An email the user entered is typed as it is. Checked under Playwright's own loader (the JSON import is mutable, one
  address per execution). Previous helper template kept as `ACTION_HELPERS_V2_SOURCE` so saved tests stay accepted.
- **Not handled:** tests saved before this fix have no `refreshEmails` call, so rerunning them still repeats the old
  address. Other one-time values (a username, a phone number a site requires to be unique) are still replayed as they
  were. Not yet validated by a live run.
- **Usernames (2026-11-19, working tree):** a username field (by its key, label, name or placeholder: user name, login
  name, nickname, handle) gets the platform's `qa_<token>`, new each run and with no model call, and `refreshEmails` gives
  each made-up username a new token on every execution, like the emails. The previous helper source is kept as
  `ACTION_HELPERS_V3_SOURCE` (accepted). Phone numbers are still replayed as they were.
- **Usernames suggested by requirement analysis (2026-12-13, working tree):** `run_0mxla6j61e3fae65dd42e85af`
  (ShopVN, "create new account, login with that new account and buy any product") ended with AC-1 and AC-5 INCONCLUSIVE
  (DISCOVERY_RERUN_DISAGREE). The analysis model suggested `newUsername = "shopper_test_01"`. The fix above applies only
  to a field without a value, so exploration registered that name. The generated test had no `qa_<token>` to renew. In
  the rerun, the sign-up was refused ("Tên đăng nhập đã tồn tại", username already exists). The login scenario signed
  in to exploration's account, which now showed two orders instead of one. `validateInsights` (`requirement/insights.ts`)
  now handles a made-up username like a made-up email (KI-063): a username key (`isUsernameKey`: username, user name,
  login name, nickname, handle) whose suggested value is not from the pages read gets the platform's `qa_<token>`. Two
  values are kept: a username the pages show (a demo account), and one the requirement names, so "log in as tomsmith"
  still uses tomsmith.

## KI-078 — The way-there and replanner prompts have no eval suite; the benchmark has no baseline
- **Severity:** Medium (the prompts decide which control is clicked and how a scenario continues).
- **Where:** `packages/testing-engine/src/exploration/way-there.ts`, `exploration/replanner.ts`; `evals/benchmark/`.
- **What:** 2026-11-19 added a numbered "way there" choice and bounded replanning after a failed step, both checked by
  deterministic code (an unlisted index chooses nothing; a replan must capture the same checkpoints and contain no step
  the action policy denies), and a quality benchmark (`pnpm benchmark`). Unit tests cover the code paths; how often a
  model picks the right control or a useful replan is not measured.
- **To close:** add `evals/way-there` and `evals/replanner` suites from the frontends-demo failures (FD-04, FD-09: the
  closed side menu), run `pnpm benchmark --repeat 3` on the compose stack, and record both in `evals/BASELINE.md`.

## KI-079 — The step limit counted every recorded step, so a long checkout could never finish
- **Severity:** High (a flow of more than about 18 planned steps ended INCONCLUSIVE at the default limit, every time).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`reserve`, `startPlanned`).
- **What:** `run_0mwn9ke8j4829c2027eef90cc` (demowebshop.tricentis.com, add a book to the cart and check out): the plan
  had 29 steps, but `maxExplorationSteps` (40) counted recorded steps. A click or fill records an observe and an act,
  a checkpoint an extract, an observe and itself, so the plan needed about 59. All 40 recorded steps succeeded and
  exploration stopped while filling in the billing address; AC-3 (checkout) was INCONCLUSIVE (STEP_LIMIT_REACHED).
  The form calls the setting "Step limit", which reads as steps of the plan.
- **Resolved (2026-11-19, working tree):** the limit counts planned steps, of every scenario together; a planned step
  past it never starts. Its lookups, retries, checkpoint reads and the judge's judgments do not count. The form says
  the limit is of steps in the test plan. Steps a replan adds (KI-078) count like the plan's own. Recorded steps stay
  bounded per planned step (one retry each), and the exploration budget and the run's deadline still end a long
  exploration.

## KI-080 — A sign-in prompt blocked a check the run had got past; the platform never tried to get past one
- **Severity:** High (a guest checkout, and any flow behind a sign-in wall, ended BLOCKED instead of being tested).
- **Where:** `packages/testing-engine/src/verification/verifier.ts` (rule 3b), `exploration/executor.ts`
  (`exploreScenario`, `replan`), `exploration/replanner.ts` (`signIn`), `shared/sign-in-steps.ts`.
- **What:** `run_0mwnhktz8b0a5a51632f0136a` (demowebshop.tricentis.com, add a book to the cart and check out): "Click
  Checkout" opened `/login/checkoutasguest`, a login page with a "Checkout as Guest" button. KI-073 marked the click
  `signInPrompt`. The plan's next step clicked "Checkout as Guest" and exploration went on through the billing form,
  then hit the step limit (the local worker predates KI-079). Rule 3b still made AC-3 (checkout) BLOCKED /
  SIGN_IN_REQUIRED: it only asked whether a prompt had opened, not whether the run got past it. And when a plan does
  not get past a prompt (the wishlist of KI-073), the platform stopped trying there and asked the user for credentials.
- **Resolved (2026-11-19, working tree):** the platform decides and goes on. Rule 3b blocks only when no later golden
  step of the scenario got past the prompt (one that signs in, signs up or continues as a guest). When a click opens a
  prompt and the next planned step does not get past it, the rest of the scenario is planned again from the page
  (the replanner, `signIn`): continue as a guest when offered, else sign in with the run's credentials, else create a new
  account with test data keys whose values the platform makes up; then do the step again and go on. A sign-in replan
  may type any of the run's secrets into the prompt and add one login step, and may do the prompted step or a
  destructive step planned after it (nothing was done yet); no other destructive step. It counts as one of the
  scenario's MAX_REPLANS. With no usable replan the plan goes on as it was, and rule 3b reports SIGN_IN_REQUIRED, now
  saying that the test could not get past the prompt.
- **Not handled:** a criterion with an `authenticated` precondition on a run with no credentials is still planned as a
  login with made-up values, which the site rejects (LOGIN_FAILED). Planning a sign-up there instead is a planner
  prompt change that needs `pnpm eval planner` re-run. The replanner's sign-in instructions are not scored (KI-078).
  Not yet validated by a live run.

## KI-081 — The replanner's answer never fit its output budget on a reasoning model, so a stuck checkout stayed stuck
- **Severity:** High (every replan on DeepSeek with thinking on failed; the scenario stopped at the first failed step).
- **Where:** `packages/testing-engine/src/exploration/replanner.ts` (`maxTokens`), `packages/llm/src/providers/deepseek.ts`
  (`toResponse`).
- **What:** `run_0mwps9akjcc59828240d1b625` (demowebshop.tricentis.com, add a book to the cart and check out, DeepSeek
  Flash, reasoning "default" = thinking on): "Click Checkout" did not leave `/cart`; the site opened a "Terms of
  service" dialog ("Please accept the terms of service before the next step") because the plan never ticked "I agree
  with the terms of service". The next step ("Checkout as Guest") failed twice, and the replanner was called: three
  requests of about 25 s each, all `PROVIDER_ERROR`, with no usage recorded. The replanner asked for at most 4,000
  output tokens, and DeepSeek counts thinking against `max_tokens`: the thinking used it all and the answer was empty
  (`finish_reason: length`). An empty answer was retried as an overloaded server's, so the same request ran out the
  same way twice more; the replan returned nothing and AC-3 ended INCONCLUSIVE.
- **Resolved (2026-11-21, working tree):** the replanner uses the client's default output budget (16,000 tokens). An
  empty answer cut off by `length` is not retried: the error says the budget went on reasoning. Not yet validated by a
  live run.
- **Not handled:** the replanner sees the page's inventory only (no screenshot, HTML or network log), so whether it
  reads the terms dialog and ticks the box is not shown; KI-082 gives it the page, KI-083 asks the user when it cannot.


## KI-082 — Page context and step review have not been validated live
- **Severity:** Medium (the new review decides whether a successful browser action needs a different plan).
- **Where:** `packages/testing-engine/src/exploration/page-context.ts`, `step-review.ts`, `executor.ts`, `replanner.ts`, `way-there.ts`.
- **Implemented (2026-11-21):** each successful planned action is reviewed against the requirement and remaining steps,
  using visible dialogs, sanitized live DOM from reachable frames (40,000 characters, dialogs first), a viewport JPEG
  re-encoded from the executor's existing screenshot, and up to 50 recent document/fetch/XHR entries with query strings
  removed. Native dialog messages are recorded while retaining existing dialog handling (including Playwright's default
  dismissal). An off-track review uses the existing two-replan limit; an unusable replan leaves the remaining plan in
  place. Reviews are schema-validated on steps and only off-track reviews publish `step.reviewed`. Waits and checkpoints
  do not trigger reviews. The replanner and way-there chooser receive page context too. Captures return partial evidence
  within five seconds, and cancellation and exploration budgets still apply.
- **Checked:** browser-backed sanitization, visible and hidden modals, reachable frame dialogs, JPEG size, native alerts;
  bounded and redacted network windows; an executor regression with fake model replies for the KI-081 terms dialog,
  showing the repaired close-dialog / tick-agree / retry-checkout path and `plan.revised`.
- **Open:** rerun `run_0mwps9akjcc59828240d1b625`'s checkout on demowebshop with DeepSeek Flash and score the reviewer,
  replanner and way-there prompts across the offered models (KI-078). Latency and false off-track rates have no live
  baseline. Inaccessible frames and captures that time out contribute partial evidence; an image that cannot be
  converted or exceeds its size cap is omitted. Stagehand's own internal model calls still use Stagehand's context.

## KI-083 — Asking for help during exploration has not been validated live
- **Severity:** Medium (the recovery path depends on a person and the run's model).
- **Where:** exploration executor, worker Redis assistance port and paused clocks, assistance API, run-page panel.
- **Implemented (2026-11-21):** a retried failed step with no usable automatic replan asks for help with a fresh
  screenshot, at most three times per run. Instructions go through the existing replanner validation and action
  policy; stop/timeout keep the existing scenario-stop behavior. Redis coordinates pending requests and retained
  answers; the event history rebuilds a question after reload and closes it when another tab answers. Stage clocks
  pause, and the persisted deadline reserves the bounded wait so the reaper does not expire a healthy worker.
- **Not validated live:** the demowebshop terms-of-service dialog from `run_0mwps9akjcc59828240d1b625`, a real
  model following a user's instruction, a ten-minute browser wait, mobile rendering and multi-tab behavior against
  deployed services. Unit/integration tests cover the deterministic paths, not whether the model chooses the right controls.
- **To close:** rerun the checkout, answer the question with the terms-checkbox instruction, reload and answer from
  a second tab, cancel while waiting, and inspect the resulting screenshots and report on desktop and mobile.

## KI-084 — A checkout that failed before "Confirm order" was never planned again, by the platform or from the user's answer
- **Severity:** High (every recovery of a checkout, automatic or guided by the user, was thrown away).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`replan`).
- **What:** live run `run_0mwpulchs3930868ddc9e597b` (demowebshop, Books → cart → checkout, DeepSeek Flash) got past the
  terms checkbox (KI-082) and the billing form, but the plan had no step for the "Shipping Address" section; "Select
  'Check / Money Order'" then failed. The replanner answered (16,076 tokens in), but its steps ended with the plan's
  own "Click the Confirm order button" (destructive), and a replan with any destructive step was discarded, so the run
  asked the user (KI-083). An answer would have been discarded the same way: guided replans go through the same check.
- **Resolved (2026-11-21, working tree):** a replan may do a destructive step only while nothing destructive of the
  scenario may have run, and only one that names the same action as a destructive step still ahead in the plan (half
  its action words shared, so "Click 'Confirm' on the order review" is "Click the Confirm order button"); never a new
  one ("delete my account"). Past a sign-in prompt the prompted step or any step after it still qualifies (KI-080).
- **Not handled:** in the same run the step review called "Click Continue in the shipping method section" on track
  while the page still showed the Shipping Address section (KI-082's false on-track rate has no baseline yet).

## KI-085 — A destructive step that never found its button was treated as done: no replan, no question
- **Severity:** High (a checkout that missed one "Continue" ended INCONCLUSIVE without trying to recover or asking).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`mayHaveRun`, `replan`, `askForHelp`).
- **What:** live run `run_0mwpvcm7xfbb2b85b018f49f9` (demowebshop, Books → cart → checkout, DeepSeek Flash): the plan again
  had no step for the "Shipping Address" section, so each "Continue" landed one section behind and the page stopped
  at "Payment information". "Click the Confirm button" (destructive) found nothing on four tries (observes only;
  nothing was clicked). A failed destructive step was never planned again and never asked about, as if it might have
  placed the order, so exploration stopped and AC-3 ended INCONCLUSIVE / FACT_NOT_OBSERVED.
- **Resolved (2026-11-21, working tree):** a destructive step may have run only when something was clicked or typed
  for it (a recorded step other than `observe`). One that only failed to find its control is planned again (its
  confirm may be in the new steps, KI-084) and, failing that, asked about. A dispatched destructive click is still
  never repeated, replanned or asked about.
- **Not handled:** the planner's missing "Shipping Address" step and the step review's "on track" after each misplaced
  "Continue" (KI-082).

## KI-086 — Unused automatic replans gave no reason
- **Severity:** Medium (a successful model call followed by a question looked like recovery silently disappeared).
- **Where:** exploration executor and replanner; contracts events; web progress timeline.
- **Resolved (2026-11-22):** recovery attempts that cannot revise the plan publish `plan.not_revised` with the scenario,
  failed planned step and a bounded reason enum. Reasons distinguish no model, a destructive action that may have run,
  budget/page/plan limits, empty or oversized answers, a destructive action already run or unmatched against the remaining
  plan, model failure, invalid output (first validation issues retained), and action-policy blocking. Detail is redacted
  and capped at 500 characters; the existing worker exploration logger receives the same payload at warn. The timeline
  shows a warning with the step reference; on-track steps publish no rejection.
- **Also fixed:** when action blocking replaced a denied single-step answer with its fallback navigation, the fallback
  kept the same id and step count, so the old check accepted it. Compare the returned steps' descriptions and kinds too;
  a regression covers the single denied step with no pending checkpoints.
- **Live evidence (read-only Docker queries, 2026-11-22):**
  - `run_0mwpulchs3930868ddc9e597b`: PS-23 could not select Check / Money Order; the final large model call was
    SUCCESS (16,076 input / 628 output), no `plan.revised`, assistance timed out. The persisted plan's destructive
    PS-26 is “Click the Confirm order button on the order review page.”
  - `run_0mwpvcm7xfbb2b85b018f49f9`: PS-26 could not find Confirm on four observes, with no dispatched action.
    No corresponding large replan call or assistance event: the pre-KI-085 destructive-step guard explains this run.
  - `run_0mwpyg8pwa3071aa32cd18579`: PS-22 could not select Cash On Delivery; automatic model call SUCCESS
    (16,021 / 855), then assistance; guided call SUCCESS (16,100 / 534) produced seven steps and `plan.revised`.
    Those steps explicitly continue Shipping Address, Shipping Method, Payment Method and Payment Information,
    then click Confirm and capture the order confirmation. The persisted plan now includes that accepted revision.
  - All three requests allow destructive actions. All missed Shipping Address in the original flow, leaving each
    subsequent Continue one section behind; the second run never clicked its destructive action.
- **Inference, not recovered model output:** SUCCESS is recorded after schema and `validateReplan` succeed, so invalid
  output is unlikely for the successful automatic calls; action blocking is unlikely with destructive actions allowed.
  No-replanner, may-have-run and no-room guards run before the call, and neither failed payment-method selection was
  destructive. A differently worded Confirm action failing KI-084's half-of-action-words match is the leading candidate
  (for example “Click Confirm” shares only one of “confirm order review”). A post-call budget/page change or oversized
  answer could also reject it, although a 600–850-token answer is unlikely to exceed the available plan room.
  Answers/prompts are not stored, so exact retrospective attribution is impossible; the new event makes future decisions
  explicit without fabricating a replay. The single-step fallback bug above does not explain these multi-step checkouts.
- **Checked:** executor reason-path tests and logger/redaction assertions; replanner failure/validation/policy tests;
  contract enum/detail bounds and event count; web warning/reference reducer regression. Model prompt scoring (KI-078)
  and the original planner/reviewer omission (KI-082) remain separate work.


## KI-087 — Step review mistook hidden checkout sections for the visible page
- **Severity:** High (misplaced Continue clicks stayed on track, preventing recovery of a missing checkout step).
- **Where:** `packages/testing-engine/src/exploration/page-context.ts`, `step-review.ts`.
- **What:** `run_0mwpyg8pwa3071aa32cd18579`, PS-21, reviewed “Continue … default shipping method” as on track in
  Shipping Method, while its screenshot showed Shipping Address; `run_0mwpvcm7xfbb2b85b018f49f9` repeated this one-step
  lag. The context cloned the whole DOM, including the one-page checkout's hidden panels and their Continue buttons.
- **Resolved (2026-11-22):** DOM capture uses computed rendering/visibility, omits hidden/aria-hidden/transparent
  subtrees and closed details content, and keeps visible descendants of zero-size wrappers. Live values, checked and
  selected state, disabled controls and focus remain available. Hidden frames are omitted too. Dialogs still lead the
  40,000-character HTML window. The shared reviewer/replanner/way-there context starts with the visible headings in
  document order and open/current sections (active/current/expanded markers or the only open panel in an ordered list).
  Hidden headings are omitted: visible accordion headings already identify the other steps without implying their
  content is current. The reviewer requires the named section to be current, or the next section after Continue/Next,
  and reports the actually visible section when off track.
- **Checked:** browser-backed checkout fixture using `ol#checkout-steps`, `li.tab-section.active` and hidden `div.step`
  panels, cycling Shipping Address, Shipping Method and Payment Method; only the open panel's text/button survives.
  Additional browser checks cover computed visibility, opacity inheritance, closed details, hidden frames, visible
  children, live form state and focus; a prompt regression verifies the summary and section-specific review rule.
- **Open:** no live model checkout rerun or prompt scoring (KI-078); the fixture reproduces the real checkout structure
  without a cart session or changes to the shared Docker stack. Stagehand's internal context remains its own (KI-082).


## KI-088 — Plans skipped an unseen checkout section and recovery could not see Continue
- **Severity:** High (checkout could not reach its confirmation despite visible intermediate sections).
- **Where:** survey `interactive.ts`, exploration `way-there.ts` and the executor's locate/recovery path.
- **Evidence (2026-11-22):** all three runs `run_0mwpulchs3930868ddc9e597b`,
  `run_0mwpvcm7xfbb2b85b018f49f9` and `run_0mwpyg8pwa3071aa32cd18579` read only home,
  producttag/10/book, cart and books in `page.surveyed`. Their `run_site_analyses.pageContents` include product
  browsing but no checkout interaction or `/onepagecheckout`. The plans jump from billing Continue to shipping
  method Continue. The third stored plan includes a later user-guided repair: `plan.revised` sequence 131,
  after PS-22, adds Shipping Address and Shipping Method; it is not the original 26-step plan (sequence 22).
- **What the planner saw:** `createPlanStage` passes the read `SitePage[]` to `buildPlannerPrompt`, which serializes
  their URLs, inventories, interactions (including resulting inventories and screenshot artifact references), and network
  metadata in `<<<PAGES`. It also supplies the target URL, requirement, confirmed criteria, checkpoints/facts and their
  order, test-data keys and secret names. No inventory, screenshot pixels or section list is supplied for an unread
  page. The existing prompt says controls can appear only after actions and never to drop criteria because controls
  are absent; it gives no explicit uncertainty instruction for unseen sections. Checkout's detailed section sequence
  was therefore inferred, not observed (exact model reasoning is not persisted).
- **Why recovery failed:** run 1's way-there records #46/#48 chose none then Back; run 2's #52/#54 chose none;
  run 3's #43 chose Back (#44 records its click). Exploration trace artifact `art_0mwpvh2mk9638ee2ee79c08a3`
  contains `input type="button" value="Continue"` with no name or aria-label in the shipping-address,
  shipping-method and payment-information sections.
  `CANDIDATES` ignored input values, producing an empty label that `canExplore` rejects. The chooser thus could
  not select that visible Continue. Its prompt mentioned menus/tabs/links but not intermediate flow sections;
  the executor followed only one way there before failing.
- **Fixed locally (2026-11-22):** input buttons use their displayed value as a label (typed field values stay unread).
  The chooser is told how intermediate Continue/Next controls lead forward. Recovery follows at most three controls
  per attempt (the existing one retry remains), looking for the target after each, with an independent non-destructive
  policy check even if the goal is authorized to place an order. Successful intermediate actions retain their element
  references and golden-path flags, so the compiler emits their clicks.
- **Choice:** repair the observed inventory/recovery gap rather than invent a site-specific Shipping Address step.
  A broad “continue through each section until review” description fits the string schema, but a click step executes
  one located control, not an arbitrary workflow loop; prompting that alone would promise unsupported execution.
  A planner-only section list also cannot know unseen sites. The planner prompt is unchanged.
- **Validation:** executor tests cover one/three intermediate sections, bounded failure and a destructive live-element
  substitution; browser-backed candidate tests cover input buttons, hidden sections and no typed-value leakage;
  prompt tests retain the destructive-action prohibition and assert forward-section guidance. `pnpm eval planner`
  loads 18 valid cases but reports no `ANTHROPIC_API_KEY`, so no live score is claimed and no encrypted key was read.
- **Checks (2026-11-22):** `pnpm typecheck` exits 0; `pnpm --filter @platform/testing-engine test --maxWorkers=2`
  passes 50 files / 1,023 tests; the already-running `pnpm test:integration --maxWorkers=1` passes 7 files / 36 tests.
  Earlier concurrent attempts had browser timeouts; final merged integration validation remains with the coordinator.
- **Open:** rerun the three live checkout cases on the rebuilt worker, and score way-there choices across models
  (KI-078). Hidden section review accuracy belongs to KI-082; generic submit buttons remain excluded from recovery.

**Live check (2026-11-22), KI-086 to KI-088 together:** `run_0mwrvz4wq523da3a27fd714f9` (demowebshop, Books → cart →
checkout, DeepSeek Flash, the same requirement as the KI-084/KI-085 runs) PASSED with no question to the user and no
replan: AC-1, AC-2 and AC-3 confirmed by the Playwright rerun, order placed. The plan again had no step for the
"Shipping Address" or "Payment information" sections; the way there clicked their visible "Continue" (PS-23, PS-29)
and went on. Every step review named the section the screenshot showed (22 on track, 0 off track). 73 model calls,
$0.066, 198 s. Still open: the planner's missing sections (recovered, not planned), and scores for the reviewer,
replanner and way-there prompts (KI-078).

## KI-089 — Plans inferred the sections of pages the planner never saw
- **Severity:** High (a guessed checkout sequence omitted required sections; recovery hid the plan's mismatch).
- **Cause (2026-11-22):** the survey/analysis pages supplied to the planner never reached a checkout needing a cart.
  KI-088 could recover omitted Shipping Address and Payment Information Continues, but the plan and report still
  described the inferred path, and recovery had only three intermediate clicks.
- **Fix (2026-11-22):** execution carries the exact analysis `pageContents` URLs and resulting interaction URLs given
  to the planner. After a successful action changes to an unseen normalized URL path, pending steps are refined from
  the live page by the existing replanner with `arrived: true`. An explicit initial navigation can refine too. Paths
  retain case and normalize trailing slashes; query strings and fragments are ignored (filter values, tokens and
  accordion states must not trigger repeated calls). History-API SPA path changes qualify; hash-only routers share
  one page. This deliberately cannot distinguish different pages served at the same path or origins sharing a path.
- **Bounds and validation:** one attempt per unseen path per scenario, at most three arrival attempts per scenario,
  independent of the two failure replans; null replanners skip refinement. Ordinary callers without survey context
  retain their behavior; the real stage always supplies the planner's page list, including an empty list. Arrival
  answers may contain 30 steps instead of recovery's 15 because an address form plus several sections needs room;
  existing scenario/global plan/id limits, action policy, checkpoint order and secret restrictions still apply.
  KI-084's destructive-ahead matching is reused, and an arrival answer omitting a pending destructive action is rejected.
- **Prompt/context:** arrival is explicitly a refinement, with no failed step. It rewrites the pending prefix step
  and everything after it using visible headings/controls in order, one Continue per accordion section, preserving
  every pending checkpoint, requirement values and pending destructive action, and adding no unrelated work. The
  requirement text and destructive flags are supplied. KI-087 already exposes every visible closed-section heading
  while hiding closed contents; the browser fixture now also verifies arrival with Billing Address open and all six
  headings available. KI-088 recovery is unchanged.
- **Persistence:** accepted answers publish `plan.revised` saying the steps were planned from the page as it is;
  unusable answers retain the plan and publish `plan.not_revised / arrival_unusable`, with the bounded underlying
  reason in redacted detail. The executed prefix is preserved and the orchestrator saves `revisedPlan` for verification,
  compilation and reporting. Regressions cover executor arrival/bounds/seen/null/unusable/destructive cases, the arrival
  prompt, compiled golden-path actions and orchestration's revised-plan handoff to the compiler and report.
- **Live evidence (rebuilt local stack, DeepSeek Flash/default, 2026-11-22):**
  - `run_0mwrwu90yfd7491bd97bc275a`: **PASSED**, order placed, all checks confirmed by the generated Playwright rerun;
    56 model calls, estimated $0.055397, no assistance and no KI-088 recovery clicks. Arrival revisions after PS-9
    (`/login/checkoutasguest`) and PS-21 (`/onepagecheckout`) replace the credential-based guess with guest checkout
    and the actual address form. The latter has PS-36–43 billing fields, PS-44 Billing Address Continue, PS-45 Shipping
    Address Continue, PS-46 Shipping Method Continue, PS-47 Payment Method Continue, PS-48 Payment Information Continue,
    PS-49 Confirm Order, then the confirmation checkpoint (refined again on the success URL after PS-49). Every section
    is planned and executed; the database's recorded act steps name these actions directly, with no `By index: the way to:`.
  - `run_0mwrwtoy194ae0d299160d649`: **PASSED**, 32 model calls, estimated $0.036809, no assistance and no KI-088
    recovery clicks, but **not a complete-checkout proof**. Its original criteria/11-step plan only require reaching a
    checkout page, with no pending order-placement step. Arrival at the guest page adds guest checkout and a checkpoint;
    a further checkout refinement is rejected as `arrival_unusable / destructive_not_planned` (the checkpoint wording
    itself mentions confirm-order, which the existing action heuristic regards as destructive). The original checkpoint
    is kept and the generated test confirms only that limited scope. This separate criteria/plan undercoverage remains
    open; KI-089 must not invent a new destructive action the plan did not authorize.
  - `run_0mwrwxw3w10a12ae4c2a715ce` (additional attempt): **BLOCKED / PRECONDITION_NOT_MET**, 37 model calls,
    estimated $0.035244, no assistance or KI-088 recovery clicks. Its original criterion required authentication and
    its plan only reached checkout; refinements after PS-8 (`/login`), PS-18 (`/login/checkoutasguest`) and PS-20
    (`/onepagecheckout`) retain that limited checkpoint via guest checkout. The authentication precondition remains
    unmet. This is not a complete-checkout proof either; only the second run demonstrates all sections/order placement.
- **Remaining:** criteria/planner scope can still interpret “checkout successfully” as reaching checkout or impose an
  unnecessary authentication precondition; this arrival refinement preserves rather than broadens those criteria.
  Hash-only SPA routes and query-only pages are intentionally grouped. Other unseen pages still use model inference
  for controls behind closed sections, guided by their visible headings; no model scoring baseline is claimed (KI-078).
- **Final checks (2026-11-22, run sequentially):** `pnpm typecheck` exits 0; `pnpm test` exits 0 across all packages
  (testing engine: 50 files / 1,049 tests; worker: 25 files / 224 tests); `pnpm test:integration` exits 0 (7 files /
  36 tests); `pnpm test:e2e` exits 0 (11 files / 31 tests passed, 1 file/test skipped). `pnpm eval planner` exits 0
  and validates/loads all 18 offline cases; no API key is configured, so no model scores are claimed. The initial unit
  and integration attempts exposed fixed-reply fixtures consuming the new arrival calls; explicit null replanner
  injection now keeps those fixtures scoped to their browser/stage behavior, with real arrival behavior covered by
  executor/prompt/compiler regressions and the live runs above. The local Docker stack is left running, with no active run.

## KI-090 — Successful checkout was weakened to opening checkout, with an invented sign-in requirement
- **Severity:** High (false passes without an order, or false blocking of guest checkout).
- **Cause (2026-11-23):** the compiler prompt said to check "what the next page shows" without distinguishing an
  action's completed result from its first page. Post-validation checked quotes, fact declarations, thresholds and
  wording, but neither completion scope nor authentication grounding. The intent/assumption path could therefore
  describe either reading as objective. The compiler receives neither destructive permission nor a reason to weaken
  completion: permission belongs to planning/execution.
- **Read-only evidence:** the three original runs read home, producttag/10/book, cart and books; none observed
  checkout or a mandatory sign-in restriction. They saw ordinary Register/Log in navigation. The successful order
  run's product-tag interactions also reached a nonempty cart; that observation still did not establish checkout's
  requirements. Model reasoning/output before validation is not persisted, so the exact sampling cause is unknown.
  - `run_0mwrwu90yfd7491bd97bc275a`: AC-3 "Completing the checkout shows the order confirmation / thank-you result
    instead of an error", no preconditions; its executed plan includes Confirm and order confirmation. PASSED.
  - `run_0mwrwtoy194ae0d299160d649`: AC-3 "Clicking Checkout from the cart proceeds to the checkout page or an
    order confirmation", no preconditions; its assumption explicitly accepts either page. Its plan uses guest checkout
    and captures checkout sections without Confirm. PASSED, a false claim of completed-checkout coverage.
  - `run_0mwrwxw3w10a12ae4c2a715ce`: AC-3 "After clicking Checkout from the shopping cart, the checkout step is
    displayed to the user", authenticated precondition "Checkout requires a signed-in customer account". Ambiguity
    explicitly attributes the weaker reading to destructive order placement/payment/address data. Its revised plan
    uses guest checkout but no login step; verifier rule 2 returned BLOCKED / PRECONDITION_NOT_MET before reading
    facts. No observed restriction supported that precondition.
- **Fix (2026-11-23):** the prompt requires the completed outcome for successful checkout, registration, submission
  and booking; boolean confirmation/result checks avoid invented exact wording. Explicit page-opening requirements
  retain their narrower scope. Destructive permission never changes the criterion. Deterministic post-validation
  rejects known completion wording paired with an intermediate-page statement or fact description, including
  "page or confirmation" alternatives, for the existing correction round. Unknown wording remains model interpreted.
  Existing intent, inferred-check grounding, ambiguity, salvage and Added by the platform behavior remain in place.
- **Authentication:** post-validation removes an authenticated precondition unless requirement wording states sign-in
  or observed page inventories explicitly restrict access with no guest path, recording the removal in `assumption`.
  An ordinary login link or a model's site-check note cannot establish this restriction. Registration itself does not
  require an existing account. The planner still receives supported preconditions and plans credential fills/login;
  missing inputs are generated, not deterministically blocked (KI-080's made-up login can therefore still fail).
  The verifier additionally recognizes a successful golden sign-in/registration act that changes page before this
  criterion's checkpoint in the same scenario, even when recovery added no planned `login` kind. Guest continuation
  does not satisfy an explicit authenticated precondition. Existing unresolved-prompt and failed-login rules remain.
- **Validation:** completion/page-opening/sign-in post-validation tests, prompt assertions and recovered-authentication
  verifier tests; four compiler eval cases distinguish checkout completion, registration completion, checkout-page
  opening and logged-in order history. `pnpm eval requirement-compiler` loads/validates 44 cases and exits 0 offline;
  ANTHROPIC_API_KEY is absent, so no new model scores are claimed and no encrypted key was read.
- **Live evidence (rebuilt local stack, DeepSeek Flash/default, 2026-11-23):**
  - `run_0mwsxer24d487367bd275b3f0`: AC-3 "Checkout completes and the site shows its order confirmation result."
    Preconditions `[]`; **PASSED**, order confirmation observed and confirmed by the generated Playwright rerun.
  - `run_0mwsxkldw0fdaa19ee8a1899b`: AC-3 "Completing the checkout places the order and the site shows its order
    confirmation." Preconditions `[]`; **INCONCLUSIVE / EXPLORATION_BUDGET_EXHAUSTED**. Confirm PS-57 executed
    successfully (`step_mwsxpus5a16a3c04f5c9`), arrival refined the remaining confirmation capture, then the budget
    expired before PS-59 captured the required fact. AC-1/AC-2 passed their rerun; AC-3 correctly did not pass merely
    for reaching checkout or dispatching Confirm. This run does not prove the order result.
  - `run_0mwsxlppp053df18c1db19cb1`: AC-3 "The checkout completes and the site shows its order confirmation."
    Preconditions `[]`; **PASSED**, order confirmation observed and confirmed by the generated Playwright rerun.
  - `run_0mwsxlpsr9b7d633ed51bf28a`: "log in and verify the user sees their order history", no supplied credentials.
    AC-1 "After logging in, the order history page displays the user's order history." Kept authenticated
    ("The user is logged in to the store."), test_data `user_email` and secret `user_password` preconditions;
    **BLOCKED / LOGIN_FAILED**: PS-5 submitted login but stayed on `/login`; `/customer/orders` redirected to
    `/login?ReturnUrl=%2fcustomer%2forders`. Later generated-credential retries also failed. No claim that an existing
    customer can be authenticated with generated values; this remains the KI-080 planner limitation.
  - `run_0mwsxr60d49e41820103a2b5a`: same checkout requirement with destructive permission off. AC-3 "After
    completing checkout, the site shows the order confirmation result." Preconditions `[]`; **BLOCKED /
    DESTRUCTIVE_ACTION_NOT_AUTHORIZED**. The existing conservative policy cut the plan at PS-22 "Continue … confirm
    the payment method" (matched `confirm payment`); the criterion was not weakened, and no order result was claimed.
  - No `assistance.requested` event occurred in these five runs; no assistance answer was supplied. The stack was
    idle before both builds and is left running on the final source (the last build also includes the conservative
    recovered-authentication URL guard and assumption-note ordering; the completed checkout semantics are unchanged).
- **Remaining:** one of three authorized live attempts exhausted its exploration budget after Confirm, so successful
  execution is not guaranteed. Existing-account login still needs real credentials; generated values are not an
  existing customer's password. Completion/access text detection is intentionally narrow and English; unfamiliar or
  translated wording relies on the prompt. Explicit access restrictions in inventories are conservative evidence;
  an ordinary login form is insufficient. Broader model scoring remains KI-076/KI-078, with no fabricated baseline.
- **Checks (2026-11-23, test commands sequential):** `pnpm typecheck` exits 0; `pnpm test` exits 0 across all
  packages (testing-engine 50 files / 1,068 tests; API 24 / 296; worker 25 / 224); `pnpm test:integration` exits 0
  (7 / 36); `pnpm test:e2e` exits 0 (11 files / 31 tests passed, 1 file/test skipped). The final typecheck and
  package tests include the recovered-authentication URL guard and assumption-note ordering. An initial unit attempt
  exposed first-versus-last checkpoint selection and missing scenario identity in its fixture; both were corrected,
  and the final checks pass. Both Docker builds exit 0 and all services are healthy; no active run remains.

## KI-091 — A checkout ran out of exploration time on the default run time limit
- **Severity:** Medium (a long flow ended INCONCLUSIVE / EXPLORATION_BUDGET_EXHAUSTED on default settings).
- **Where:** `packages/contracts/src/run.ts` (`maxRunSeconds` default), `apps/web/components/NewTestForm.tsx`,
  `apps/worker/src/run-context.ts` (exploration gets 60% of the run's limit).
- **What:** exploration of the demowebshop checkout (Books → cart → checkout, DeepSeek Flash) took about 120 s before
  the step review (KI-082) and the arrival replans (KI-089); with them it takes 176–187 s (`run_0mwsxer24d487367bd275b3f0`,
  `run_0mwsxlppp053df18c1db19cb1`, `run_0mwsxkldw0fdaa19ee8a1899b`). The default limit of 300 s gives exploration 180 s:
  two runs passed at the edge, and `run_0mwsxkldw0fdaa19ee8a1899b` clicked Confirm and ran out before it captured the
  confirmation.
- **Resolved (2026-11-23, working tree):** the default time limit is 600 s in the API and the new-test form (exploration
  360 s, rerun 150 s). The limit's bounds (60–1,800 s) are unchanged; a run that sets its own keeps it.
- **Not handled:** runs created before the change, saved tests, suites and reruns copy their stored limit (300 s for
  most). The per-action review's cost is unchanged: skipping it after steps that cannot change the page (fills, waits)
  would shorten every run.

## KI-092 — A long quote flow could not be planned: DeepSeek spent the whole output budget reasoning about it
- **Severity:** High (any requirement of more than about 45 actions errored in planning, before the browser opened).
- **Where:** `packages/testing-engine/src/planner/` (`model-output.ts`, `post-validate.ts`, `planner.ts`),
  `packages/contracts/src/plan.ts`, `packages/llm/src/` (per-request `timeoutMs`), `exploration/executor.ts` (replan room).
- **What:** `run_0mwsywc5i4ea89000d0fac718` (qa-bike-quote.bewiser.co.uk, a motorcycle quote through the vehicle, rider
  and additional-rider pages, DeepSeek Flash, reasoning "default" = thinking on) ended `ERRORED / MODEL_PROVIDER` 77 s
  into PLANNING: "The model used its whole output budget on reasoning and returned no answer (length)". The requirement
  has 67 actions and 6 page checks, so the plan needs about 74 steps in one scenario (each scenario starts a fresh
  session, and every check depends on the form filled before it), but a scenario allowed at most 50 and the prompt
  forbids dropping or merging steps. With no valid answer the model reasoned through the client's 16,000-token budget;
  a 74-step answer would have failed the schema anyway.
- **Resolved (2026-11-23, working tree):** a scenario may have up to 100 steps, the existing limit for the whole plan
  (`MAX_PLAN_STEPS`); a plan over 100 in all scenarios gets a correction that says so. The planner asks for 32,000
  output tokens and a 300 s request timeout (an LLM call may now set its own; the transports' default stays 120 s).
  A replan may grow a scenario to the same 100-step limit. `pnpm eval planner` on DeepSeek Flash: 17/18, as before
  (evals/BASELINE.md). Replaying the run's confirmed requirement and page with its policy (destructive actions
  allowed) planned 73 steps in one scenario, nothing blocked, in 41 s and 10,024 output tokens. Not yet validated by
  a live run.
- **Not handled:** whether every offered model accepts 32,000 output tokens was not checked against each provider's
  documentation. In the replay the model left out the requirement's conditional "If address not found, …" steps. It
  also flagged "Select the purchased date" destructive (KI-093).

## KI-093 — A "Purchased date" field was treated as a purchase, cutting a quote flow after 7 steps
- **Severity:** High (with destructive actions denied, every criterion after the field was blocked; with them allowed,
  a step not flagged destructive could not use a field labelled "Purchased date").
- **Where:** `packages/security/src/action-policy.ts` (`purchase` terms), `packages/testing-engine/src/shared/action-policy.ts`
  (`plannedDestructive`), `planner/post-validate.ts`, `exploration/replanner.ts`.
- **What:** replaying `run_0mwsywc5i4ea89000d0fac718`'s planning (KI-092) with destructive actions denied, the plan
  stopped at "Select the purchased date" and AC-2 to AC-6 were `DESTRUCTIVE_ACTION_NOT_AUTHORIZED`, for two reasons:
  "purchased" is a destructive term, so the wording matched (as would the field's own label at execution), and
  DeepSeek Flash had flagged the select step `destructive: true`.
- **Resolved (2026-11-23, working tree):** a purchase word followed by a field noun (date, price, value, history, …)
  or after "<noun> of" ("date of purchase") is not a match; "Purchase now", "Click Purchase" and "Complete the
  purchase" still are. The model's flag is dropped on fill, select and search steps, in the plan and in replans: entering
  a value commits nothing, the click or submit after it does and is still checked; their wording still is too. Two
  replays with destructive actions denied planned all 73 steps with nothing flagged or blocked (55 s, 12,904 and
  14,349 output tokens). Not yet validated by a live run.
- **Not handled:** a select whose option commits by itself (an "Actions" menu that deletes on choice) is now caught
  only by its wording, not by the model's flag. Other terms used as field labels ("Payment day") still match.

## KI-094 — A custom checkbox was never ticked: its input is hidden behind the label a visitor clicks
- **Severity:** High (the step failed every time, and the scenario stopped at it).
- **Where:** `packages/testing-engine/src/exploration/recorder.ts` (`hittableLabel`), `executor.ts` (`reachable`,
  `completeField`).
- **What:** `run_0mwt0qo61004917dd94a73b19` (qa-bike-quote.bewiser.co.uk, the motorcycle quote of KI-092, DeepSeek
  Flash): "Tick the 'I have read and agree that the above statements apply to this Motorcycle' checkbox" failed twice
  with `locator.click: Timeout 15000ms exceeded`. Observe found the right element (`#VehicleStatementListConfirm`), but
  the site styles its checkboxes itself: the `<input>` is 0×0 with opacity 0 and the visible control is its
  `<label for>`. Playwright's click and check wait for the input to be visible ("element is not visible") until they
  time out. The click-reachability check (R2) saw that the input could not be hit, but its alternatives come from the
  input's own candidates (role, label), which all resolve to the same hidden input. The page's other two statement
  checkboxes are built the same way.
- **Resolved (2026-11-23, working tree):** a checkbox or radio input a click cannot land on is clicked through its
  label (`<label for>` or a wrapping label) when a click lands on that, before the R2 alternatives, and the label is
  recorded, so the generated test clicks it too. A required checkbox the executor fills (KI-062) is checked and recorded
  through its label the same way (`check()` on a label checks its control). Verified on the live page with the
  recorder's own functions: the label is found, recorded by its exact text, and clicking it ticks the input. Not yet
  validated by a live run.
- **Not handled:** a hidden input with no label a click lands on (a styled `<span>` sibling with no label) still fails.
  The same run also could not recover from the failed step (KI-095).

## KI-095 — A failed step in a long flow could never be replanned: a replan was capped at 15 steps
- **Severity:** High (any failed step with more than about 14 steps after it ended the scenario, even with the user's
  instruction).
- **Where:** `packages/testing-engine/src/exploration/replanner.ts` (`replanLimit`), `executor.ts` (`maxSteps`).
- **What:** in `run_0mwt0qo61004917dd94a73b19` (KI-094) the checkbox step failed with 28 steps after it. A replan
  replaces the failed step and every step after it, but it could have at most 15 steps (30 for an arrival refinement):
  both automatic replans and the one from the user's instruction ("fill remaining fields and click continue…") came
  back with 30 steps and were rejected, "at most 15 steps (got 30)", and the run asked for help again. Since KI-092 a
  scenario may have 100 steps, so this limit was hit by every long flow.
- **Resolved (2026-11-23, working tree):** a replan may have the steps it replaces plus 15 (30 for an arrival
  refinement), within the room the plan has left of its 100 steps, which the executor now passes (`maxSteps`). The
  limit is in each request's message instead of the system prompt. Replans use the planner's 32,000-token budget and
  300 s timeout. Not yet validated by a live run.
- **Not handled:** no eval scores the replanner; the prompt's limit wording changed without a model run.

## KI-096 — An accordion opened only by an unnamed icon was never expanded: the text beside it was refused as "not clickable"
- **Severity:** High (the scenario stopped at the first such section and asked for help).
- **Where:** `packages/testing-engine/src/exploration/recorder.ts` (`nearbyControl`), `executor.ts` (the KI-001 branch).
- **What:** `run_0mwt3bb8h3d0fe017dedf6c9f` (qa-bike-quote.bewiser.co.uk, the quote of KI-092, DeepSeek Flash) got past
  the statement checkbox (KI-094, validated) and the purchase date's custom dropdown (replanned, KI-095, validated), then
  stopped at "Expand the Modification section 'Wheels / Tyres / Brakes'". The header is
  `<div><p><p>Wheels / Tyres / Brakes</p></p><i tabindex="0" class="icon-mod-plus"></i></div>`: only the icon, which
  has no role or name (so it is not in the accessibility tree observe reads) and an Angular click handler, expands it;
  clicking the text or the header does nothing (checked on the live page). Observe found the paragraph, the KI-001 rule
  refused it as not clickable and asked once more, observe found the paragraph again, and the step failed; the help
  request timed out after 10 minutes and AC-2 to AC-6 ended INCONCLUSIVE. Each modification's "Add" is built the same
  way (`<span tabindex="0"><p>Add</p></span>`).
- **Resolved (2026-11-23, working tree):** when the second look also finds text, the one control next to it is clicked:
  the nearest ancestor within three levels that is a control (a link around a status badge, the span around "Add"), or
  the one visible control (focusable, or with a control's role) the first level with any holds; never one of several.
  It must be hittable, is checked by the action policy, and is recorded, so the generated test clicks it too (by XPath:
  the icon has no other locator). On the live page the header text leads to the plus icon, which opens the section,
  and the "Add" text to its span, which adds "Uprated Brakes" (the row then offers "Remove"). Not yet validated by a
  live run.
- **Not handled:** the icon is replayed by a positional XPath only, which breaks if the page's structure before it
  changes. A header whose row holds two controls (an icon and an info link) is still refused.

## KI-097 — A custom dropdown's option was never chosen: `selectOption` only works on a `<select>`
- **Severity:** High (every planned `select` on a dropdown that is not a native `<select>` failed both attempts and
  stopped the scenario).
- **Where:** `packages/testing-engine/src/exploration/recorder.ts` (`selectElementOption`), `executor.ts` (`fill`),
  `compiler/test-compiler.ts`, `compiler/helpers-template.ts` (`chooseOption`).
- **What:** `run_0mwt58kfh5795c21dcde0864a` (qa-bike-quote.bewiser.co.uk, the quote of KI-092) stopped at PS-150 "Select
  'December' in the PurchaseDateMonth dropdown": steps #19 and #21 failed with `elementHandle.selectOption: Error: Element
  is not a <select> element`. The field is an Angular ng-select: observe returned its `<input role="combobox">`, and a
  click opens a `role="listbox"` of `role="option"` divs (Please Select, January … December). Retrying could never help;
  AC-2 to AC-6 ended INCONCLUSIVE. The same form's PurchaseDateYear is built the same way.
- **Resolved (2026-11-23, working tree):** a `select` on an element that is not a `<select>` clicks it to open its list
  and clicks the visible, enabled `role="option"` whose text is the value (else the one option it starts, else the one
  that contains it; case and spacing ignored), in the list the field's `aria-controls`/`aria-owns` names, else the
  nearest ancestor holding options, else the page's. When the open list lacks the option and the field takes text, the
  value is typed to narrow it first. The field (its value or the widget's text outside the list) must then show the
  option, else the step fails; a missing option fails naming the options offered. The step is recorded with
  `fillMethod: "choose"` and replayed by the helpers' new `chooseOption` (helpers template V5; tests saved with V4 stay
  accepted). Checked on the live page by the recorder and by the helper: Month "December" and Year "2022" are shown and
  the date control turns `ng-valid`. Not yet validated by a live run.
- **Not handled:** options without `role="option"` (a plain `<ul><li>` menu) are not found; a `fill` step planned on such
  a dropdown still types into it.

## KI-098 — A slow form submission was cut off after 5 s: the success check read the still-submitting form
- **Severity:** High (a registration that works is reported FAIL, or INCONCLUSIVE when the fail rests on a model reading).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`watchRequests`, after every click).
- **What:** `run_0mww1vvpf1f95f4eb053a2d17` (sample-app-mu-ivory.vercel.app, a single-page app): the Register click's
  `POST /api/auth/register` was answered after about 25 s. The click waited for it at most 5 s (KI-049), so the
  success extract ran on `/register` while the button still showed "Đang đăng ký..." and read
  `registrationSuccessVisible = false` (MODEL_EXTRACTED: no element shows it). The app's redirect to `/home` only came
  during the checkpoint, after the `url` fact had been read as `/register`. AC-1 was provisionally FAIL, left out of the
  generated test, and ended INCONCLUSIVE / UNVERIFIED_EVIDENCE.
- **Resolved for exploration (2026-11-25, working tree):** while a click's form submission (a main-frame fetch / XHR /
  document request that is not GET, HEAD or OPTIONS) is pending, the next step waits up to 30 s
  (`SUBMIT_REQUESTS_TIMEOUT_MS`) instead of 5 s; reads stay bounded at 5 s. Covered by unit tests (a slow POST is
  answered before the next step; a stuck POST holds it only to the bound). Not yet validated by a live run.
- **Not handled:** the generated test's `trackActionRequests` (helpers template) still waits at most 5 s, so the rerun
  can still cut off a slow submission; that needs a new helpers template version.

## KI-099 — Browser Use's live-site ideas on a single-page app were all dropped as ungrounded
- **Severity:** Medium (Browser Use returns "no reviewable ideas" on every client-routed site; the run falls back).
- **Where:** `apps/browser-use-discovery/src/discovery_service/egress_proxy.py` (`observed_pages`), `launcher.py`
  (`pages_from`, grounding).
- **What:** `run_0mww1vvpf1f95f4eb053a2d17`: the agent ran 47 steps (225 s of 240) and its job ended
  `PARTIAL / no_valid_candidates`. Live grounding keeps an idea only when one of its paths is a page the job's proxy
  saw the browser open, and the proxy recorded only `Sec-Fetch-Dest: document` requests. On a single-page app
  `/register`, `/login` and `/home` are History API route changes with no document request, so only `/` was grounded
  and ideas about those pages were dropped (most likely cause: the broker's own log with `livePages` was not read).
- **Resolved (2026-11-25, working tree):** the proxy also reports the page a target request's same-origin `Referer`
  names (https, the target host, port 443; query and fragment removed; the same path rules), once per page. A route
  change's later requests (the form's fetch, the route's data) carry the page's URL, so the pages the agent worked on
  are grounded, still observed outside the agent's container. Covered by unit tests and the live proxy end-to-end test.
  Not yet validated by a live run.
- **Not handled:** a route that makes no request at all, or a page whose referrer policy omits the path, stays
  ungrounded.

## KI-100 — A Browser Use job that ran out of time during a model call was reported as "Docker unavailable"
- **Severity:** Medium (the run says "Browser Use was unavailable" while Docker was fine; the real outcome, a
  timeout, was hidden and its result frame discarded; the run falls back to the survey as before).
- **Where:** `apps/browser-use-discovery/src/discovery_service/launcher.py` (`Session._serve`, `discover()`, `recover()`).
- **What:** `run_0mxhbynw156f43a357a0af1c2` (sample-app-mu-ivory.vercel.app, deepseek-flash): the agent ran 48 steps,
  then one model call took 42 s. The runner's own timeout (the 240 s budget minus 10 s) fell inside that call; it wrote
  its `timeout` result and exited. When the call returned, the broker's `model_response` met the closed pipe
  (`ConnectionResetError`, logged as `discovery.model_error` on the job service), its `model_error` reply met it again,
  and the uncaught `OSError` reached `discover()`, which maps every `OSError` to `FAILED / docker_unavailable`.
- **Resolved (2026-12-12, working tree):** a reply that meets a closed runner pipe marks the runner gone
  (`discovery.runner_gone`); the broker stops answering (and spends no further model calls) but keeps reading the
  container's output, so a result already written is used (`PARTIAL / timeout` here) and otherwise the job is
  `FAILED / no_result`. `docker_unavailable` now means the container or its egress could not be started. Discovery and
  recovery share the path. Covered by launcher unit tests that close the pipe during a slow model call. Not yet
  validated by a live run.
- **Not handled:** the underlying budget: 240 s was not enough for this register-then-login site on deepseek-flash, so
  the job still ends without ideas; a longer `discoveryMaxSeconds` or a faster model is the lever.

## KI-101 — A missed field lookup on a half-filled form clicked a link that reloaded the page and emptied the form
- **Severity:** Medium (the run submitted an empty form, went off track and spent two plan revisions refilling it; it
  still passed).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`fill`, `openForm`, `click`).
- **What:** `run_0mxk8wtkd968e2aedc805087a` (demowebshop.tricentis.com /register, deepseek-flash): with the first name,
  last name, email and password typed, the lookup for "Confirm password" returned no element although the field was
  there (the next lookup found it). `fill` went straight to `openForm`, whose lookup for "the link or button that opens
  the page or form" returned the header's Register link. Following it reloaded /register and emptied the form; `click`
  had already forgotten the typed fields, so `retypeCleared` had nothing to restore. Confirm password was typed into the
  empty form, the step reviewer judged that step alone (on track), and PS-8 clicked Register on an empty form: off track.
- **Resolved (2026-12-12, working tree):**
  - **Retry:** with values already typed on the page, a missed field lookup is tried once more after the page settles,
    before any recovery that clicks away.
  - **No same-page links:** a way there that is a link to the page already open is not followed (`linkDestination` in
    the recorder: the resolved href, ignoring the fragment). Fragment-only and `javascript:` links still are, as they
    often open a dialog.
  - **Retype:** when a way-there click leaves the run on the same page, the fields typed before it that are now empty
    are typed again ("Fill again, the page cleared it"). On another page nothing is retyped, as the same selectors may
    name other fields.
  - Covered by recorder tests in real Chromium and three executor tests replaying the run. Not yet validated by a live run.
- **Not handled:** the step reviewer still judges only the current step, so it calls a fill on track when earlier
  fields are visibly empty; the `act` way-there recovery does not keep typed fields across its click.

## KI-102 — A guest checkout ran out of exploration time; its banner was read too late
- **Severity:** High (all three checks INCONCLUSIVE on a flow that worked).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (the step loop, `findField`, `checkpoint`) and
  `early-facts.ts`.
- **What:** `run_0mxkbealv80829bdcac3391b2` (demowebshop "Build your own expensive computer", guest checkout,
  deepseek-v4-pro). Exploration used its whole budget (60 % of the 1800 s run, 1080 s) and stopped on
  /checkout/completed after reading the page, before the checkpoint was saved: AC-3 `EXPLORATION_BUDGET_EXHAUSTED`. The
  rerun was then skipped, so AC-2 (the mini-cart, passed on a model reading with no DOM read) became
  `UNVERIFIED_EVIDENCE`. AC-1: the site shows "The product has been added to your shopping cart" in
  `<div id="bar-notification">` (no alert role) and hides it after 3.5 s. The early capture needs a notification word
  (the requirement says "banner") and an alert-role container, and ran after the step review's model call; by the
  checkpoint the banner was gone (`FACT_NOT_OBSERVED`). Where the time went: model element lookups 536 s (the eight
  checkout fields 12–44 s each, 227 s; the mini-cart's two lookups timed out at 72 s and 74 s), four replans about
  210 s, about 5 s after each action.
- **Resolved (2026-12-12, working tree):**
  - **Banner:** "banner" and "snackbar" count as notification words, and containers named by class or id
    (`notification`, `toast`, `snackbar`, `alert`, `banner`, `flash-message`) count as notifications. The next
    checkpoint's notifications are read right after the action, before the step review.
  - **Wait:** a wait step is skipped when the early capture already took every reading its checkpoint asks for.
  - **Fields by label:** a fill or select whose description quotes its field's label ("Fill the 'First name' field")
    finds the one reachable field with that accessible name, a trailing ":" or "*" allowed, without a model call
    ("By label:"); the explorer is asked when there is not exactly one.
  - **Timeouts:** a reading's element lookup that timed out is not tried a second way.
  - Together about 6 of the run's 18 exploration minutes. Covered by early-facts tests in Chromium and executor tests.
    Not yet validated by a live run.
- **Not handled:** replans on every new page (`refineArrival`) and the per-action review still cost about a minute per
  page on a slow model; discovery (6.3 min, 1.6M tokens on deepseek-v4-pro) and planning (2 min) count against the
  analysis, not the exploration budget.

## KI-103 — Browser Use discovery results with emoji were refused as invalid, and the worker did not log why
- **Severity:** Medium (discovery's suggestions are lost and analysis falls back to the page survey; the run goes on).
- **Where:** `apps/browser-use-discovery/src/discovery_service/protocol.py` (`clean_text`),
  `apps/worker/src/discovery-client.ts` (`readJob`, `validateResult`), `packages/testing-engine/src/discovery/run-job.ts`.
- **What:** `run_0mxlbjgki5e9eef2a8e33ec82` (ShopVN, register → log in → order). Discovery ran 79 agent steps
  (5.5 min), then the worker refused the reply: `discovery.failed` / `invalid_result`. The only log line was
  `{"failure":"invalid_result"}`, so which check failed was not recorded. One mismatch fits: the job service cut each
  candidate and finding text to its limit in code points (`text[:limit]`), while the worker's Zod schema measures
  UTF-16 code units, where an emoji outside the BMP is two. ShopVN's pages are full of emoji (🛍️ 👤 📍 👕): text cut
  to exactly its limit with an emoji in it is over the limit for the worker, and the whole reply is refused. The same
  site's discovery succeeded on the previous run, consistent with a failure that depends on what the agent wrote.
- **Resolved (2026-12-13, working tree):**
  - `clean_text` keeps the longest prefix of whole characters within the limit in UTF-16 units (`utf16_prefix`). It
    never splits an emoji. This applies to every text the service bounds: candidates, findings and recovery routes.
  - A refused reply's `DiscoveryPortError` carries `detail`: each failing check's path, code and bound
    (`result.candidates.0.title: too_big (max 80)`), never the value or Zod's message. The fallback warning logs it
    with the error's message (`error`, `issues`), so the admin run logs say why.
- **Not handled:** the cause of this run's refusal stays unconfirmed. If discovery is refused again, the run's Logs
  now name the failing paths.

## KI-104 — A product name read on a shop with no product page, and an order found in history, stayed inconclusive
- **Severity:** Medium (two criteria of a passing flow were left INCONCLUSIVE and out of the generated test).
- **Where:** `packages/testing-engine/src/exploration/executor.ts` (`extract`), `exploration/fact-reader.ts`
  (`readList`, `readLoneItemList`), `shared/fact-values.ts` (`factValuesEqual`), `requirement/prompts.ts`.
- **What:** `run_0mxlg3reh1f3481e167740cc2` (ShopVN, register → log in → buy → order history). AC-1, AC-2 and AC-4
  passed, rerun-confirmed. Two did not:
  - **AC-3** ("the chosen product is in the cart"): ShopVN adds items from their cards on `/home` and has no product
    page. Analysis made the fact "the name of the product chosen to buy, read on its product page". The replan read it
    on the home listing ("read the name of the selected product ('Áo thun nam' card)"), but the reading was asked only
    the fact's words: with 9 cards and no product page in sight, it answered null (FACT_NOT_OBSERVED).
  - **AC-5** ("the order is in the order history"): the model read one entry with the confirmation's order code
    (provisional PASS), but neither fact was confirmed by the page, so AC-5 was not compiled (UNVERIFIED_EVIDENCE).
    The explorer located the only order card, not the list holding it, and the card's own three sections read as 3
    items against the model's 1. The order code on the confirmation page is `<strong>#6b1e…</strong>`; the model read
    `6b1e…`, which did not equal the page's text either.
- **Resolved (2026-12-13, working tree):**
  - A checkpoint's reading carries its planned step and a rule: when a value's description names a page the test is
    not on, read it where the step says. Analysis is told to describe a picked item's name by the item, not the page.
  - A list reading that does not match, when the model lists one item, reads the highest ancestor (up to 3 levels)
    reached through elements that are each their parent's only element child, and records it when its one item equals
    the model's exactly.
  - A text the page marks with a leading "#" equals the model's reading without it; the fact keeps the page's text,
    "#" included, so an entry "Đơn hàng #6b1e…" contains it.
  - Covered by fact-reader tests in Chromium and an executor test. Not yet validated by a live run.
- **Not handled:**
  - Clicking the "Áo thun nam" name on the listing added the item to the cart (the step was judged off track), and the
    replan added it again: the order was for 2, and the generated test repeats both clicks.
  - After the order the site was already on `/orders`; the planned "click 📦 Đơn hàng" found no way there and asked
    the user for help. A navigation step is not skipped when its destination is already the current page.
  - The AI diagnosis for AC-5 blamed a truncated order code; the `…` was only how the comparison was displayed.
