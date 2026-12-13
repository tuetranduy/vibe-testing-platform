import {
  MAX_SECRETS,
  MAX_TEST_DATA_ENTRIES,
  SelectSuggestionRequestSchema,
  composeSelectedRequirement,
  destructiveActionsAllowed,
  extractInlineInputs,
  type StoredTestRunRequest,
  type SuggestionSetResponse,
  type TestRunSummary,
} from "@platform/contracts";
import {
  EventRepository,
  RunRepository,
  SecretRepository,
  StaleTransitionError,
  SuggestionRepository,
  UnknownSuggestionError,
  type RunScope,
} from "@platform/db";
import { createRunEventPublisher, type RunEventPublisher } from "@platform/event-bus";
import { encryptSecret, redactByKey, secretFingerprint } from "@platform/security";
import type { ApiDeps } from "../deps";
import { HttpError, zodIssues } from "../errors";
import { NO_VERDICT, observeStage } from "../metrics";
import { summaryOf } from "./test-run-service";

const ENQUEUE_FAILED = "Queue unavailable after selection";


const notAwaiting = (lifecycle: string) =>
  new HttpError(409, "RUN_NOT_AWAITING_SELECTION", `Run is ${lifecycle}; a suggested test can only be chosen while the run awaits a choice`);

/** An id the run's set does not have, at the field the body named it in (`suggestionId`, or its place in `suggestionIds`). */
const unknownSuggestion = (id: string, ids: readonly string[], listed: boolean) =>
  new HttpError(400, "VALIDATION_FAILED", "Request validation failed", [
    { path: listed ? ["suggestionIds", Math.max(0, ids.indexOf(id))] : ["suggestionId"], message: `${id} is not one of this run's suggested tests` },
  ]);

/**
 * A blank-requirement run's suggested tests (spec 2026-09-28-suggest-tests, section 4): read them,
 * and choose one — or several (2026-12-13), each then its own criterion — which becomes the run's requirement and
 * releases the run into analysis. This is the selection gate; D5's confirmation gate follows for the chosen
 * tests' criteria.
 */
export class SuggestionService {
  private readonly runs: RunRepository;
  private readonly suggestions: SuggestionRepository;

  constructor(private readonly deps: ApiDeps) {
    this.runs = new RunRepository(deps.db);
    this.suggestions = new SuggestionRepository(deps.db);
  }

  /** Secret plaintext never reaches the API (D7): events are redacted by key only, as for criteria. */
  private publisher(): RunEventPublisher {
    return createRunEventPublisher({ events: new EventRepository(this.deps.db), redis: this.deps.redis, redact: redactByKey });
  }

  async get(scope: RunScope, runId: string): Promise<SuggestionSetResponse> {
    const run = await this.runs.getRequired(scope, runId);
    const set = await this.suggestions.get(runId);
    if (!set) {
      if (run.request.requirement === "" && (run.lifecycle === "QUEUED" || run.lifecycle === "SURVEYING")) {
        throw new HttpError(409, "SUGGESTIONS_NOT_READY", "The website is still being explored for test ideas");
      }
      throw new HttpError(404, "NO_SUGGESTIONS", "This run has no suggested tests");
    }
    return {
      ...set,
      run: {
        secretNames: run.request.secretNames,
        testDataKeys: Object.keys(run.request.testData),
        destructiveActionsAllowed: destructiveActionsAllowed(run.request),
      },
    };
  }

  /**
   * Chooses a suggested test (its text, or the user's edit of it) or several, tested as their texts are: section 3's
   * transaction, then `suggestion.selected`, then the analyze-run job. Several become one requirement, a numbered
   * test each (composeSelectedRequirement), that the analysis turns into one criterion per test. A queue failure
   * after the transition errors the run, as confirm does.
   */
  async select(scope: RunScope, runId: string, body: unknown): Promise<TestRunSummary> {
    const run = await this.runs.getRequired(scope, runId);
    const parsed = SelectSuggestionRequestSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, "VALIDATION_FAILED", "Request validation failed", zodIssues(parsed.error));
    if (run.lifecycle !== "AWAITING_SELECTION") throw notAwaiting(run.lifecycle);

    const { suggestionIds } = parsed.data;
    const listed = typeof body === "object" && body !== null && "suggestionIds" in body;
    const set = await this.suggestions.get(runId);
    const chosen = suggestionIds.map((id) => {
      const suggestion = set?.suggestions.find((s) => s.id === id);
      if (!suggestion) throw unknownSuggestion(id, suggestionIds, listed);
      return suggestion;
    });
    const [first] = chosen;
    if (!first) throw unknownSuggestion("(none)", suggestionIds, listed); // the contract requires one; for the type checker
    const several = chosen.length > 1;
    const text = several ? composeSelectedRequirement(chosen) : parsed.data.requirement ?? first.requirement;
    const edited = !several && text !== first.requirement;
    const secretRepo = new SecretRepository(this.deps.db);
    // Credentials written into the chosen text are used, not ignored (V1.3.1), as at creation: passwords become
    // the run's secrets (encrypted here) and leave the text, emails and usernames become its test data.
    const inline = await this.takeInlineInputs(runId, run.request, text, await secretRepo.listNames(runId));
    const requirement = redactByKey(inline) as string;

    let selected: Awaited<ReturnType<SuggestionRepository["select"]>>;
    try {
      selected = await this.suggestions.select(runId, { suggestionIds, requirement, edited });
    } catch (err) {
      // Lost a race: another selection, a cancel or the reaper moved the run first.
      if (err instanceof StaleTransitionError) throw notAwaiting(err.actual);
      if (err instanceof UnknownSuggestionError) throw unknownSuggestion(err.suggestionId, suggestionIds, listed);
      throw err;
    }
    observeStage(this.deps.metrics, "AWAITING_SELECTION", run.lifecycleChangedAt, selected.run.lifecycleChangedAt);

    await this.publisher().publish({
      runId,
      stage: "AWAITING_SELECTION", // the lifecycle the choice was made in, as criteria.confirmed does
      type: "suggestion.selected",
      message: several ? `Suggestions ${suggestionIds.join(", ")} selected` : `Suggestion ${first.id} selected${edited ? " (edited)" : ""}`,
      payload: { suggestionId: first.id, ...(several && { suggestionIds }), edited },
    });

    try {
      await this.deps.queue.enqueueAnalyzeAfterSelection(runId);
    } catch {
      await this.failEnqueue(runId, selected.run.lifecycleChangedAt);
      throw new HttpError(503, "QUEUE_UNAVAILABLE", "The run could not be queued; please retry");
    }
    return summaryOf(this.deps.db, selected.run);
  }

  /** Stores the credentials `text` names (extractInlineInputs) on the run; returns the text with passwords replaced. */
  private async takeInlineInputs(runId: string, request: StoredTestRunRequest, text: string, secretNames: string[]): Promise<string> {
    // The API holds no secret plaintext: existing secrets are passed by name only, so theirs are never reused.
    const inline = extractInlineInputs(text, {
      testData: request.testData,
      secrets: Object.fromEntries(secretNames.map((n) => [n, "\u0000"])),
      maxSecrets: MAX_SECRETS,
      maxTestData: MAX_TEST_DATA_ENTRIES,
    });
    if (inline.found.length === 0) return text;
    const key = this.deps.config.secretsKey;
    await new SecretRepository(this.deps.db).insertMany(
      runId,
      Object.entries(inline.secrets).map(([name, value]) => ({
        name,
        ...encryptSecret(value, { runId, name }, key),
        fingerprint: secretFingerprint(value, key).digest,
      })),
    );
    await this.runs.addInlineInputs(runId, { testData: inline.testData, secretNames: Object.keys(inline.secrets), found: inline.found });
    return inline.text;
  }

  private async failEnqueue(runId: string, analyzingAt: Date): Promise<void> {
    try {
      const errored = await this.runs.transition(runId, "ANALYZING_REQUIREMENT", "ERRORED", {
        errorCategory: "INTERNAL",
        errorMessage: ENQUEUE_FAILED,
      });
      observeStage(this.deps.metrics, "ANALYZING_REQUIREMENT", analyzingAt, errored.lifecycleChangedAt);
      this.deps.metrics?.testRuns.inc({ lifecycle: "ERRORED", verdict: NO_VERDICT });
      await new SecretRepository(this.deps.db).purge(runId);
      await this.publisher().publish({
        runId,
        stage: "ERRORED",
        type: "run.errored",
        message: "Run could not be queued",
        payload: { category: "INTERNAL", message: ENQUEUE_FAILED },
      });
    } catch {
      // best effort; mirrors CriteriaService.failEnqueue
    }
  }
}
