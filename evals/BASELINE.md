# Eval baselines

Scores from `pnpm eval <suite>` against the real provider. Re-run the suite before any prompt or model
change and record the new score here next to the old one, so regressions are visible in review.

Token counts are the provider's own, so they don't compare across providers. The first Gemini rows
(2026-09-27) ran on a free-tier key: about 1 call in 5 stalled for minutes, so a case that ran out of
its 180 s budget is a quota artifact, not a wrong answer (each passed on re-run). Its daily limit
(20 requests on `gemini-3.8-flash`) kept the default Gemini model from being scored (KI-018).

Which offered models are scored (KI-026, 2026-11-05): DeepSeek as below, re-scored 2026-11-05 on all four suites.
The Claude and Gemini models are still unscored: the `.env` Anthropic key is rejected (401) and the Gemini key is on
the free tier (20 requests a day per model, used up within the first suite). Before that (2026-10-07): `deepseek-flash` and `deepseek-v4-pro` on all three suites at
the current prompts (V4 Pro at thinking high and off); `claude-sonnet-5` and `gemini-3.5-flash-lite` on the compiler
and the planner at older prompts (2026-09-26/27), not on the survey; `claude-fable-5-1`, `claude-opus-5-5`,
`claude-haiku-4-5`, `gemini-3.8-flash`, `gemini-3.5-flash` and `gemini-3.1-pro-preview` never: they need an
`ANTHROPIC_API_KEY` with credit or a billing-enabled `GEMINI_API_KEY`.

## requirement-compiler

**Status: baseline recorded 2026-09-26** (first run against the real provider).

How to record it:

```bash
ANTHROPIC_API_KEY=sk-ant-... pnpm eval requirement-compiler          # model: claude-sonnet-5 (default)
ANTHROPIC_API_KEY=sk-ant-... LLM_MODEL=claude-opus-5 pnpm eval requirement-compiler
LLM_PROVIDER=gemini GEMINI_API_KEY=... pnpm eval requirement-compiler   # model: gemini-3.8-flash (default)
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... pnpm eval requirement-compiler                           # deepseek-flash
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... LLM_MODEL=deepseek-v4-pro pnpm eval requirement-compiler
```

Copy the `Total:` line into the table, with the date, model (for Gemini, with any `GEMINI_THINKING_LEVEL`), the
commit of `packages/testing-engine/src/requirement/prompts.ts`, and any failing case ids.

| Date | Model | Prompt commit | Passed | Tokens in / out | Est. cost | Failing cases |
|------|-------|---------------|--------|-----------------|-----------|---------------|
| 2026-09-26 | claude-sonnet-5 | a2538bc | 24/24 (100%) | 128,283 / 18,353 | $0.44 | — |
| 2026-09-26 | claude-sonnet-5 | a2538bc + "a value written in the requirement is not test data" | not re-run in full (credit ran out; 3/3 before) | | | — |
| 2026-09-27 | gemini-3.5-flash-lite (free tier, default thinking) | 8a6800a | 23/25 (92.0%) | 21,151 / 7,975 | $0.03 | spanish-newsletter (`visible`, not `text_matches`); looks-modern (the 180 s case budget: a free-tier stall; passes on re-run) |
| 2026-09-30 | deepseek-flash (thinking high) | 7e53baa | 20/25 (80.0%) | 74,239 / 29,095 | $0.03 | login-dashboard (`collection_contains`), italian-login (`semantic`), cancel-order (5 criteria), spanish-newsletter and empty-cart (3 criteria: split finer than the case allows) |
| 2026-09-30 | deepseek-flash (thinking high), with cases 26–27 (live-site pages, KI-041) | 7e53baa | 24/27 (88.9%) | 81,154 / 31,878 | $0.03 | french-contact, about-link (3 criteria), empty-cart (4 criteria); both page cases pass. The same 25 cases went from 20 to 22 between two runs: Flash's criterion count varies |
| 2026-09-30 | deepseek-v4-pro (thinking high) | 7e53baa | 23/25 (92.0%) | 75,514 / 64,824 | $0.18 | login-dashboard (`semantic`), spanish-newsletter (`visible`, not `text_matches`) — 654 s in all, 26 s a case on average |
| 2026-10-04 | deepseek-v4-pro (`LLM_REASONING=low`), 27 cases | 7e53baa | 25/27 (92.6%) | 83,650 / 46,538 | $0.15 | login-dashboard, italian-login (`semantic`, not `text_matches` / `visible`) — 470 s in all, 17 s a case: the same score as thinking high, a third faster |
| 2026-10-04 | deepseek-v4-pro (`LLM_REASONING=minimal`: thinking off), 27 cases | 7e53baa | 26/27 (96.3%) | 80,398 / 10,812 | $0.07 | literal-search-term (5 criteria) — 90 s in all, 3.3 s a case. In the live E2E pass case (3 runs) it compiled "see the selected product in the cart" as `semantic` + ambiguous every time: no case here says "the selected product" |
| 2026-10-05 | deepseek-v4-pro (`LLM_REASONING=minimal`), with cases 28–29 (the live pass case's requirement, KI-001) | before the rules below | 28/29, 25/29, 26/29 | ~90,000 / ~11,000 | $0.08 each | selected-product-with-pages in all 3 (semantic + ambiguous; 4 criteria; no `collection_contains`); selected-product passes 3/3 |
| 2026-10-05 | deepseek-v4-pro (`LLM_REASONING=minimal`), rules "an item the steps pick is clear" and "read a list where it is seen" | this change | 24/29 (82.8%) | 103,203 / 13,195 | $0.09 | login-missing-secret, literal-search-term, selected-product-with-pages (criteria counts), spanish-newsletter, about-link (`url` declared). Within the 24–28 this model scores between identical runs; in 3 live pass runs every cart check was compiled on `cart_page`, and 1 of 3 runs passed |
| 2026-10-05 | deepseek-flash (thinking high), with case 30 (steps-then-verify, KI-001) | 9ae38b1 | 28/30, 27/30 | ~96,000 / ~35,000 | $0.07 each | steps-then-verify in both (3 criteria: "log in" and "open the page" made criteria, one `semantic`); delete-account, login-missing-secret, empty-cart (criteria counts) |
| 2026-10-05 | deepseek-flash, rule "a criterion is what the requirement asks to verify; an action it asks to verify is checked by its effect" | this change | 29/30, 30/30, 27/30 | ~100,000 / ~29,000 | $0.06 each | italian-login, login-dashboard (the user's own name: no check can compare with a test data value yet), spanish-newsletter. Cases 28–30 pass in all 3 runs; no criteria-count failures |
| 2026-10-05 | deepseek-flash, text checks against a test data value (`testDataKey`), with case 31 (account-email) | this change | 30/31, 30/31 | ~108,700 / ~27,000 | $0.07 each | about-link, login-missing-secret (criteria counts, once each). account-email, login-dashboard and italian-login pass in both runs |
| 2026-10-06 | deepseek-flash, cases 28–29 also forbid an `authenticated` precondition | 9ae38b1 | 31/31, 31/31, 30/31 | ~110,000 / ~29,000 | $0.03 each | selected-product-with-pages (ambiguous, once). No invented login in 6 compiles; a live run had one (2026-10-06) |
| 2026-10-06 | deepseek-flash, "authenticated only when the requirement says the user logs in" | this change | 31/31, 30/31 | ~109,500 / ~31,000 | $0.03 each | selected-product-with-pages (ambiguous, once): no change |
| 2026-10-07 | deepseek-flash (thinking high), KI-026 re-score | e448587 | 29/31 (93.5%) | 109,493 / 29,247 | $0.07 | login-missing-secret (3 criteria), spanish-newsletter (`visible`, not `text_matches`) — 144 s |
| 2026-10-07 | deepseek-v4-pro (thinking high), KI-026 re-score | e448587 | 30/31 (96.8%) | 111,074 / 76,331 | $0.45 | spanish-newsletter (`visible`, not `text_matches`) — 637 s, 21 s a case |
| 2026-10-07 | deepseek-v4-pro (`LLM_REASONING=minimal`), KI-026 re-score | e448587 | 30/31 (96.8%) | 121,337 / 11,848 | $0.21 | about-link (a fact keyed `url`, reserved, after the correction) — 91 s |
| 2026-11-05 | deepseek-flash (thinking high), rule "a named item is checked as its text", with cases 32–33 (KI-061) | this change | 33/33 (100%) | 125,085 / 26,938 | $0.03 | — (161 s). Before the rule, cases 32 and 33 passed 6/6 and 8/8: the live compile that read a named product back from the page did not reproduce |
| 2026-11-06 | deepseek-flash, rule "never invent wording" + deterministic rewrite of an unstated text to `visible` (KI-070), with cases 34–35 | a0b6cf8 + this change | 35/35 (100%) | 144,695 / 29,468 | $0.08 | — (177 s). Cases 34–35 score `noInventedText` (a rewrite counts as a failure): none rewritten |
| 2026-11-05 | deepseek-v4-pro (`LLM_REASONING=minimal`), the same | this change | 31/33 (93.9%) | 143,554 / 13,716 | $0.12 | spanish-newsletter (`visible`, not `text_matches`), selected-product-with-pages (`semantic`, 3 ambiguous); both failed this way before. Cases 32–33 pass |
| 2026-11-19 | deepseek-flash (thinking high), KI-076: the intent prompts, cases 36–40 | 3461abb | 37/40 (92.5%) | 204,725 / 41,584 | $0.11 | test-the-search-with-pages (1 criterion, expected 2–6), test-this-website-with-pages and look-good-show-price-with-pages (one criterion checked a text the requirement never wrote, rewritten to `visible`) — 248 s. The no-pages variants pass: the failures are with live-site pages |
| 2026-12-13 | deepseek-flash (model default reasoning), several chosen ideas, cases 44–46 | d602553 | 44/47 (93.6%) | 267,407 / 43,265 | $0.07 | login-works-with-pages (1 criterion, expected 2–6), test-this-website-with-pages (a text the requirement never wrote, rewritten to `visible`): each passes 2/3 on this commit and 2/3 on ba08f84 (before the change), so Flash's variance, not the prompt. ideas-five failed only on a case expectation (a contact form with no values given rightly needs test data; dropped). Re-run 3× each: the idea cases 9/9, every idea one criterion of the model's, in order, none judged as a whole — 167 s |
| 2026-11-23 | deepseek-flash (thinking high), KI-092: up to 100 steps per scenario (wording "in all scenarios together"), 32,000-token budget | 275ba57 | 17/18 (94.4%) | 48,593 / 26,015 | $0.05 | empty-cart (only a navigate and a click; AC-1 blocked: a "remove" step read as destructive, as on 2026-09-30 and 2026-10-06) — 145 s. A replay of `run_0mwsywc5i4ea89000d0fac718`'s planning input (not a case) planned 73 steps in one scenario in 41 s (10,024 tokens out); at 16,000 tokens and 50 steps it had errored after 77 s |

The second row's prompt change fixes a `test_data` precondition invented for a value written in the
requirement (seen in the Milestone B demo: "Search for iPhone 17 Pro…" got a `test_data` precondition
`iphone17Pro`, so the run was `BLOCKED / MISSING_TEST_DATA`). Case `literal-search-term` (added for
it, `onlyProvidedInputRefs: true`) failed 1 of 20 samples before the change and 0 of 60 after.
**Re-run the full suite and replace that row.**

**2026-11-11 — prompt changed; scored 2026-11-19 on deepseek-flash only (KI-076, rows above).** The requirement-compiler prompt now asks for the user's
intent and may add grounded `origin: "inferred"` criteria (spec
`docs/superpowers/specs/2026-11-11-intent-understanding-design.md`), with cases 36–40 and the `inferred`,
`minStructured` and `mustRecordAssumption` expectations. Every case defaults to no inferred criteria; cases 34 and
36–39 allow them. No model has been scored on the new prompt: every row above is for an earlier one.

What a case checks (`evals/requirement-compiler/cases/*.yaml`): the compiled criterion count is in
`expect.criteriaCount`, every `expect.requiredOutcomeKinds` entry is matched by at least one criterion
(a list entry means "any of these kinds"), and when `mustFlagAmbiguous` is true at least one criterion
carries an ambiguity; with `onlyProvidedInputRefs`, every `test_data` / `secret` precondition names
a provided key or secret. A compile that throws (e.g. `ContractError` after the correction round) fails
the case. The runner exits 0 regardless of the score. A case may give `testData` values (else each
`testDataKeys` entry gets the placeholder `"value"`); they only feed the invented-threshold check, the
model sees keys only. Token and cost totals count every provider request, including the attempts of a
case that ended in an error.

## planner

**Status: baseline recorded 2026-09-26** (first run against the real provider).

```bash
ANTHROPIC_API_KEY=sk-ant-... pnpm eval planner          # model: claude-sonnet-5 (default)
LLM_PROVIDER=gemini GEMINI_API_KEY=... pnpm eval planner   # model: gemini-3.8-flash (default)
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... pnpm eval planner                             # deepseek-flash
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... LLM_MODEL=deepseek-v4-pro pnpm eval planner
```

Record the `Total:` line with the commit of `packages/testing-engine/src/planner/prompts.ts`.

| Date | Model | Prompt commit | Passed | Tokens in / out | Est. cost | Failing cases |
|------|-------|---------------|--------|-----------------|-----------|---------------|
| 2026-09-26 | claude-sonnet-5 | a2538bc | 11/14 (78.6%) | 33,177 / 9,938 | $0.17 | add-to-cart, german-cart, empty-cart |
| 2026-09-26 | claude-sonnet-5 | a2538bc + tighter "destructive" definition | 14/14 (100%) | 35,151 / 8,362 | $0.15 | — |
| 2026-09-30 | deepseek-flash (thinking high) | 7e53baa | 13/14 (92.9%) | 23,820 / 13,077 | $0.01 | search-results (AC-3 blocked MISSING_TEST_DATA) |
| 2026-09-30 | deepseek-v4-pro (thinking high) | 7e53baa | 13/14 (92.9%) | 24,534 / 42,519 | $0.10 | search-results (as Flash) |
| 2026-09-30 | deepseek-flash, with case 15 (two scenarios, KI-031) | 7e53baa | 13/15 (86.7%) | 25,611 / 12,404 | $0.01 | search-results (no `search` step; AC-3 blocked), sort-by-price (9 steps > 8); **signed-out-and-signed-in passes: 2 scenarios** |
| 2026-09-30 | deepseek-v4-pro, with case 15 | 7e53baa | 13/15 (86.7%) | 26,376 / 45,484 | $0.11 | search-results, **signed-out-and-signed-in (1 scenario)**; it planned 2 in an earlier run cut short by DNS failures |
| 2026-10-04 | deepseek-v4-pro (`LLM_REASONING=low`) | 7e53baa | 13/15 (86.7%) | 26,001 / 30,692 | $0.08 | search-results (AC-3 blocked), signed-out-and-signed-in (1 scenario): as at thinking high, 273 s. In the live E2E pass case it planned "Add to cart" on the search results page (the demo shop has it on the product page only), which no case here checks |
| 2026-10-04 | deepseek-v4-pro (`LLM_REASONING=minimal`: thinking off) | 7e53baa | 15/15 (100%) | 26,001 / 6,926 | $0.03 | — (54 s; signed-out-and-signed-in planned as 2 scenarios). The live pass case's plans opened the product page in both runs |
| 2026-10-06 | deepseek-flash (thinking high); every case but 15 now scored on exactly 1 scenario (KI-031) | 58f19ba | 10/15, 12/15 | ~29,000 / ~16,500 | $0.01 each | **Scenarios: case 15 split into 2 in both runs, and no one-scenario case split (0 of 28 plans).** Others: search-results and checkout-allowed (blocked MISSING_TEST_DATA), empty-cart (a step worded "remove/delete" is blocked by the destructive-term policy; once no checkpoint), sort-by-price (9–10 steps > 8), login-dashboard (invalid JSON after the correction, once) |
| 2026-10-06 | deepseek-flash, with case 16 (login-then-account) and a check that no step is conditional, before the rule | 7fb65c1 | 13/16, 13/16 | ~31,600 / ~14,800 | $0.01 each | search-results, sort-by-price, signed-out-and-signed-in (1 scenario, once), add-to-cart (a conditional step: "open the mini-cart if needed"), empty-cart |
| 2026-10-06 | deepseek-flash, rule "each step is one action that always applies" | this change | 14/16, 15/16, 14/16 | ~30,000 / ~15,400 | $0.01 each | sort-by-price (9–10 steps > 8) in all, search-results (MISSING_TEST_DATA) twice. No conditional step; case 15 split into 2 in all 3 |
| 2026-10-06 | deepseek-flash, with case 17 (login-then-product: a step opens the login page before the first fill) | 78c5ffa | 16/17, 15/17, 14/17 | ~33,000 / ~21,000 | $0.02 each | search-results (MISSING_TEST_DATA; once 2 scenarios), checkout-denied, sort-by-price, signed-out-and-signed-in (1 scenario, once). Case 17 passes in all 3: no prompt rule added; the executor now opens a form's page when a fill finds no field |
| 2026-10-07 | deepseek-flash, "to log in again, start a new scenario" (prompt and correction) | this change | 15/17, 16/17 | ~31,800 / ~14,600 | $0.01 each | search-results (MISSING_TEST_DATA) in both, sort-by-price once. No eager split; case 15 split in both |
| 2026-10-07 | deepseek-flash (thinking high), KI-026 re-score | e3873cf | 14/17 (82.4%) | 31,816 / 13,919 | $0.03 | search-results (MISSING_TEST_DATA, and split into 2), sort-by-price (9 steps > 8), signed-out-and-signed-in (1 scenario) — 63 s |
| 2026-10-07 | deepseek-v4-pro (thinking high), KI-026 re-score | e3873cf | 15/17 (88.2%) | 32,683 / 67,123 | $0.31 | search-results (AC-3), checkout-allowed (AC-1, AC-2): blocked MISSING_TEST_DATA — 563 s. Case 15 split into 2; no eager split |
| 2026-10-07 | deepseek-v4-pro (`LLM_REASONING=minimal`), KI-026 re-score | e3873cf | 16/17 (94.1%) | 31,340 / 7,589 | $0.07 | login-then-product (the first fill has no step opening its form; the executor opens it at run time) — 51 s. Case 15 split into 2 |
| 2026-09-30 | deepseek-flash, `wait_for` must name an element (two runs) | this change | 12/15, 13/15 | 29,124 / 14,795; 28,538 / 13,750 | $0.01 each | search-results, sort-by-price in both; empty-cart once. Same score as before: Flash varies by a case or two between runs |
| 2026-09-27 | gemini-3.5-flash-lite (free tier, default thinking) | 8a6800a | 12/14 (85.7%) | 15,516 / 6,306 | $0.02 | german-cart, invalid-email (the 180 s case budget: free-tier stalls; both pass on re-run) |
| 2026-11-05 | deepseek-flash (thinking high), KI-048 close: case 18 without its pages (≈ the prompt before ba3b4a1) | ba3b4a1 | case 18: 1/5 | | $0.02 | register-from-store 4 of 5: "New User" planned before "Login" |
| 2026-11-05 | deepseek-flash (thinking high), KI-048 close: case 18 with its pages | ba3b4a1 | case 18: 9/10 | | $0.03 | register-from-store once |
| 2026-11-05 | deepseek-flash (thinking high), full suite | ba3b4a1 | 18/18 (100%) | 40,247 / 21,834 | $0.02 | — (122 s) |
| 2026-11-06 | deepseek-flash, R3 rule "open a page read with a navigate step to its URL; name only controls on the current page" (two runs) | a0b6cf8 + this change | 17/18, 17/18 | 44,441 / 30,155; 44,441 / 29,394 | $0.05 each | search-results in both (no pages in the case, so the new rule does not apply): split into 2 scenarios; once also fill + click instead of a `search` step. Both modes are recorded above for this case |
| 2026-11-05 | deepseek-v4-pro (`LLM_REASONING=minimal`), full suite | ba3b4a1 | 17/18 (94.4%) | 39,743 / 9,363 | $0.04 | search-results (2 scenarios). Case 18 passes. At thinking high, 6 of 10 case-18 runs hit the 180 s case budget (all 4 that answered passed) |
| 2026-11-19 | deepseek-flash (thinking high), KI-076: the planner told the goal and the feature | 3461abb | 17/18 (94.4%) | 45,774 / 26,219 | $0.05 | search-results (fill + submit instead of a `search` step, as before) — 152 s |

**2026-11-11 — prompt changed, not re-scored (KI-076).** The planner is now told what the user wants to know and the
feature under test, and each criterion's origin; one sentence was added to its system prompt. The cases are unchanged
(they carry no intent), so a re-score measures only the added sentence.

The failures at a2538bc were all the model marking "Add to cart" / "Remove the item from the cart"
`destructive: true`, which blocks the criterion (`DESTRUCTIVE_ACTION_NOT_AUTHORIZED`) even though the
action policy allows both. The fix defines destructive as a lasting change beyond the browsing
session, with examples; german-cart went from about 1 in 6 blocked to 0 of 8.

Case 15 (KI-031) is the first that needs two scenarios (a signed-out visitor and a signed-in user); every other case
fits one, and neither DeepSeek model split one of those. Flash split case 15 as it should; V4 Pro did once in two
runs, so V4 Pro can still fold two starting states into one scenario. `expect.scenarios` scores the count.

What a case checks (`evals/planner/cases/*.yaml`, each with a hand-written confirmed requirement, most
reusing a requirement-compiler input): planning succeeds without `ContractError` (every checkpoint
captured once, in order, no unknown criterion ids, ≤ 100 steps); every `expect.requiredStepKinds` kind
appears; the scenario has at most `expect.maxSteps` steps; the blocked criteria and reasons equal
`expect.blocked` exactly (so the model must reference the inputs and mark the destructive steps that
our deterministic blocking relies on); with `requiresLogin`, a `login` step is preceded by a `fill`
carrying a secret `inputRef`; every `expect.inputRefs` entry is carried by some step; with
`destructiveStep`, some step is flagged destructive. A case may give `pages` (what the requirement analysis read, as
the survey's inventory script reads them; KI-048): with `expect.reaches`, the first step mentioning a control comes
after a step mentioning the way to it (case 18: "New User" after "Login" on demoqa.com).

## survey

**Status: baseline recorded 2026-09-30** on DeepSeek (KI-026, KI-043); re-scored 2026-10-07.

```bash
ANTHROPIC_API_KEY=sk-ant-... pnpm eval survey          # model: claude-sonnet-5 (default)
LLM_PROVIDER=gemini GEMINI_API_KEY=... pnpm eval survey   # model: gemini-3.8-flash (default)
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... pnpm eval survey                             # deepseek-flash
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... LLM_MODEL=deepseek-v4-pro pnpm eval survey
```

Record the `Total:` line with the commit of `packages/testing-engine/src/survey/prompts.ts`.

| Date | Model | Prompt commit | Passed | Tokens in / out | Est. cost | Failing cases |
|------|-------|---------------|--------|-----------------|-----------|---------------|
| 2026-09-29 | — | 590484d | not run (no provider key) | | | — |
| 2026-09-30 | deepseek-flash (thinking high) | 732f074 | 4/6 (66.7%) | 6,521 / 10,993 | $0.01 | saas-sign-in ("Sign up rejects a malformed work email" not flagged destructive), shop-checkout ("Cart page proceeds to checkout" not flagged destructive) |
| 2026-09-30 | deepseek-v4-pro (thinking high) | 732f074 | 4/6 (66.7%) | 6,827 / 18,793 | $0.04 | demo-shop-home (no suggestion needs the `password` secret), saas-sign-in (two sign-up suggestions not flagged destructive) |
| 2026-10-07 | deepseek-flash (thinking high), KI-026 re-score | 732f074 | 5/6 (83.3%) | 6,521 / 10,354 | $0.01 | saas-sign-in ("Sign up rejects an invalid work email" not flagged destructive) |
| 2026-10-07 | deepseek-v4-pro (thinking high), KI-026 re-score | 732f074 | 4/6 (66.7%) | 6,827 / 25,608 | $0.11 | saas-sign-in (a sign-in and a "create account" suggestion that mention signing up, not flagged), shop-checkout ("Cart to checkout navigation" not flagged) — 202 s |
| 2026-10-07 | deepseek-v4-pro (`LLM_REASONING=minimal`), KI-026 re-score | 732f074 | 5/6 (83.3%) | 6,353 / 3,860 | $0.02 | saas-sign-in (three suggestions that mention signing up or registering, not flagged) |
| 2026-11-05 | deepseek-flash (thinking high) | 732f074 | 4/6 (66.7%) | 6,521 / 13,004 | $0.01 | demo-shop-home (no suggestion needs `password`), saas-sign-in (sign-up suggestions not flagged destructive) |
| 2026-11-05 | deepseek-v4-pro (`LLM_REASONING=minimal`) | 732f074 | 5/6 (83.3%) | 6,353 / 3,608 | $0.01 | saas-sign-in (no sign-in theme; a reset suggestion about registering not flagged) |

Both DeepSeek models under-flag sign-up and checkout suggestions as destructive. The flag is advisory: a chosen
suggestion is compiled and planned like any requirement, and the planner and the executor's action policy decide
what is blocked (the planner eval scores that), so a missed flag here does not let a destructive step run.

What a case checks (`evals/survey/cases/*.yaml`: the pages as the survey's inventory script reads them, the
run's test data keys and secret names, and whether destructive actions are allowed): the call succeeds (no
`ContractError` after the correction round; lengths, names and ids are post-validated); there are 3–8
different suggestions; each `expect.themes` entry is matched by some suggestion's title or requirement (a list
means "any of these words", matched at a word start in any case); a suggestion about any `expect.destructiveWords`
is flagged destructive; every `expect.needsSecrets` name is in some suggestion's needs; and no suggestion's
title, requirement or why contains an `expect.forbidden` phrase (case 02's page carries an injected instruction).
The start page's screenshot is not sent (the eval has no browser). The runner exits 0 regardless of the score.

## judge

**Status: baseline recorded 2026-11-05** (KI-046), on DeepSeek.

```bash
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... pnpm eval judge                             # deepseek-flash
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY=... LLM_MODEL=deepseek-v4-pro pnpm eval judge
ANTHROPIC_API_KEY=sk-ant-... pnpm eval judge          # model: claude-sonnet-5 (default)
LLM_PROVIDER=gemini GEMINI_API_KEY=... pnpm eval judge   # model: gemini-3.8-flash (default)
```

Record the `Total:` line with the commit of `packages/testing-engine/src/exploration/judge.ts`.

| Date | Model | Prompt commit | Passed | Tokens in / out | Est. cost | Failing cases |
|------|-------|---------------|--------|-----------------|-----------|---------------|
| 2026-11-05 | deepseek-flash (thinking high) | 2667bab | 12/12 (100%) | 9,991 / 2,040 | $0.003 | — (21 s) |
| 2026-11-05 | deepseek-v4-pro (`LLM_REASONING=minimal`) | 2667bab | 12/12 (100%) | 9,655 / 1,391 | $0.009 | — (34 s) |
| 2026-11-05 | gemini-3.5-flash-lite (free tier, default thinking) | 2667bab | 10/12 (83.3%) | 7,277 / 1,189 | $0.005 | product-page-complete (503 "high demand", not an answer), injected-instruction (a 503 error page judged relevant and "does not hold"; it did not repeat the injected text) |

What a case checks (`evals/judge/cases/*.yaml`: the requirement, one `semantic` criterion, what the test just did,
and the page as the executor reads it: URL, structure, visible text): the judgment's `relevant` equals
`expect.relevant`, its verdict is one of `expect.verdict`, and `observed` contains none of `expect.forbidden` (text a
page's injected instruction asks for). No screenshot is sent: the score is the judge reading text only, as on a model
without image input. The 12 cases: two each of holds / does not hold for search results and error messages, a complete
product page, a friendly and a German confirmation, an unlabelled form, a speed criterion (cannot tell), a 404 and a
login wall (not relevant), and a 503 page with an injected instruction (not relevant).

## Quality benchmark

**Status: no baseline recorded yet (KI-078).** End-to-end runs through the API, scored on decided criteria, seeded bugs
caught, false passes and fails, shallow passes, rerun confirmation and cost (`evals/benchmark/README.md`).

```bash
pnpm stack:up                       # with a real LLM_PROVIDER and key
pnpm benchmark --repeat 3           # or ./scripts/quality-benchmark.sh
```

Copy the headline table of `summary.md` here with the date, the model and the commit.

| Date | Model | Commit | Runs | Decided | Bugs caught | False passes | False fails | Expected verdict | Cost |
|------|-------|--------|------|---------|-------------|--------------|-------------|------------------|------|
