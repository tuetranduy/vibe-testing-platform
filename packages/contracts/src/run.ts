import { z } from "zod";
import { DiscoverySecondsSchema, DiscoveryStepsSchema, MAX_DISCOVERY_AGENTS } from "./discovery";
import { DataKeySchema, HostnameSchema, HttpUrlSchema, IsoDateTime, SecretNameSchema } from "./common";
import { LlmOverrideSchema, LlmProviderSchema, ReasoningLevelSchema, type LlmChoice } from "./llm";
import { RunOwnerSchema } from "./users";
import type { SelectedIdea } from "./suggestions";

export const RunLifecycleSchema = z.enum([
  "QUEUED",
  // A blank requirement: the run surveys the website, then waits for the user to choose a suggested
  // test (spec 2026-09-28-suggest-tests). Placed before ANALYZING_REQUIREMENT: the web orders stages by it.
  "SURVEYING",
  "AWAITING_SELECTION",
  "ANALYZING_REQUIREMENT",
  "AWAITING_CONFIRMATION",
  "PLANNING",
  "EXPLORING",
  "VERIFYING",
  "GENERATING_TEST",
  "RUNNING_PLAYWRIGHT",
  "GENERATING_REPORT",
  "COMPLETED",
  "ERRORED",
  "CANCELLED",
]);
export type RunLifecycle = z.infer<typeof RunLifecycleSchema>;

export const TERMINAL_LIFECYCLES = ["COMPLETED", "ERRORED", "CANCELLED"] as const;
export type TerminalLifecycle = (typeof TERMINAL_LIFECYCLES)[number];
export const isTerminalLifecycle = (l: RunLifecycle): l is TerminalLifecycle =>
  (TERMINAL_LIFECYCLES as readonly string[]).includes(l);

export const RunVerdictSchema = z.enum(["PASSED", "FAILED", "BLOCKED", "INCONCLUSIVE"]);
export type RunVerdict = z.infer<typeof RunVerdictSchema>;

export const CriterionStatusSchema = z.enum(["PASS", "FAIL", "BLOCKED", "INCONCLUSIVE"]);
export type CriterionStatus = z.infer<typeof CriterionStatusSchema>;

export const ErrorCategorySchema = z.enum([
  "MODEL_PROVIDER",
  "BROWSER_PROVIDER",
  "TIMEOUT",
  "STORAGE",
  "CONTRACT",
  "WORKER_LOST",
  "INTERNAL",
]);
export type ErrorCategory = z.infer<typeof ErrorCategorySchema>;

export const CancelReasonSchema = z.enum(["USER_REQUESTED", "CONFIRMATION_EXPIRED", "SELECTION_EXPIRED"]);
export type CancelReason = z.infer<typeof CancelReasonSchema>;

export const BlockReasonSchema = z.enum([
  "MISSING_SECRET",
  "MISSING_TEST_DATA",
  "DESTRUCTIVE_ACTION_NOT_AUTHORIZED",
  "TARGET_BLOCKED_BY_POLICY",
  "OFF_DOMAIN_NAVIGATION",
  "LOGIN_FAILED",
  "PRECONDITION_NOT_MET",
  // A click opened the site's sign-in prompt, nothing got past it, and the check did not pass without it (KI-073, KI-080).
  "SIGN_IN_REQUIRED",
]);
export type BlockReason = z.infer<typeof BlockReasonSchema>;

export const InconclusiveReasonSchema = z.enum([
  "RECOVERY_SCOUT_MAY_HAVE_CHANGED_SITE",
  "STEP_LIMIT_REACHED",
  "EXPLORATION_BUDGET_EXHAUSTED",
  "FACT_NOT_OBSERVED",
  "UNVERIFIED_EVIDENCE",
  "DISCOVERY_RERUN_DISAGREE",
  "AI_JUDGED_ONLY",
  "AMBIGUOUS_CRITERION",
  // A rerun-only run (V1.1 F5): the saved test did not reach the criterion's assertion, or does not have one.
  "RERUN_NOT_REACHED",
  "NOT_IN_GENERATED_TEST",
  // The check's page was a server error page (KI-074).
  "SITE_ERROR",
  // The generated test passed on one rerun and failed on another (2026-11-19).
  "RERUN_FLAKY",
]);
export type InconclusiveReason = z.infer<typeof InconclusiveReasonSchema>;

export const TestDataValueSchema = z.union([z.string().max(2000), z.number(), z.boolean(), z.null()]);
export type TestDataValue = z.infer<typeof TestDataValueSchema>;

/** At most this many test data entries per run (the run's own plus a saved set's, merged). */
export const MAX_TEST_DATA_ENTRIES = 50;

/** A run's test data, or a saved set's (V1.1 F3): same keys, values and limit. */
export const TestDataRecordSchema = z
  .record(DataKeySchema, TestDataValueSchema)
  .refine((o) => Object.keys(o).length <= MAX_TEST_DATA_ENTRIES, `At most ${MAX_TEST_DATA_ENTRIES} test data entries`);

/** A saved resource a run was created from, as its stored request records it (V1.1 F3, F4). */
export const SavedRefSchema = z.object({ id: z.string(), name: z.string() });
export type SavedRef = z.infer<typeof SavedRefSchema>;

export const SavedIdSchema = z.string().trim().min(1).max(100);

/** At most this many secrets per run (the run's own plus a saved profile's, merged). */
export const MAX_SECRETS = 10;
/** A secret's value: 4–4096 characters. No message quotes it. */
export const SecretValueSchema = z.string().min(4, "Enter at least 4 characters").max(4096);
/** Secrets by name: a run's, or a saved profile's (V1.1 F4). */
export const SecretRecordSchema = z
  .record(SecretNameSchema, SecretValueSchema)
  .refine((o) => Object.keys(o).length <= MAX_SECRETS, `At most ${MAX_SECRETS} secrets`);

export const EnvironmentSchema = z.enum(["staging", "production"]);
export type Environment = z.infer<typeof EnvironmentSchema>;

export const DEFAULT_RUN_SECONDS = 1800;
export const MAX_RUN_SECONDS = 3600;
export const DEFAULT_EXPLORATION_STEPS = 100;
export const MAX_EXPLORATION_STEPS = 200;

export const RunOptionsSchema = z
  .object({
    /** Planned steps exploration may start, of every scenario together (not the steps each one records). */
    maxExplorationSteps: z.number().int().min(1).max(MAX_EXPLORATION_STEPS).default(DEFAULT_EXPLORATION_STEPS),
    /** Execution wall-clock budget. Exploration gets 60% and the generated test replay gets up to 25%. */
    maxRunSeconds: z.number().int().min(60).max(MAX_RUN_SECONDS).default(DEFAULT_RUN_SECONDS),
    generatePlaywright: z.boolean().default(true),
    /** Omitted: off when destructive actions are allowed (the rerun repeats every action), on otherwise. */
    rerunGeneratedTest: z.boolean().optional(),
    autoConfirmCriteria: z.boolean().default(false),
    autonomousDiscovery: z.boolean().optional(),
    verifiedSiteDiscovery: z.boolean().optional(),
    /** Live sites: let Browser Use interact with the real site and submit forms with test data. */
    discoveryLiveInteraction: z.boolean().optional(),
    discoveryMaxSeconds: DiscoverySecondsSchema.optional(),
    /** Retained for older clients and saved runs. Browser Use is governed by its time budget. */
    discoveryMaxSteps: DiscoveryStepsSchema.optional(),
    /** Phase C: Browser Use agents exploring in parallel, each in its own container and broker slot (1–3; absent: 1). */
    discoveryAgents: z.number().int().min(1).max(MAX_DISCOVERY_AGENTS).optional(),
    allowDestructiveActions: z.boolean().default(false),
    /** Production only: the target URL's host, typed as the confirmation that destructive actions may run there. */
    confirmProductionHost: z.string().trim().min(1).max(255).optional(),
    additionalAllowedHosts: z.array(HostnameSchema).max(10).default([]),
    /**
     * Reuse element lookups verified on earlier runs of the same page (V1.1 F8): a lookup that still matches
     * exactly the element it found before skips the model. Absent (the default, and every run created before
     * V1.1): on — read it with `explorationCacheOn`.
     */
    useExplorationCache: z.boolean().optional(),
    /**
     * Record a video of the exploration and of the Playwright rerun (V1.3). Absent (the default, and every run
     * created before V1.3): on — read it with `videoRecordingOn`. Off: the rerun keeps its video on failure only.
     */
    recordVideo: z.boolean().optional(),
    /**
     * Record a Playwright trace of the exploration and of the rerun (V1.3), scrubbed of every secret value
     * before upload. Absent: on — read it with `traceRecordingOn`. Off: the rerun keeps its trace on failure only.
     */
    recordTrace: z.boolean().optional(),
    /**
     * Read the live website while analyzing the requirement (V1.3): the start page and a few pages it links to,
     * read-only, so the criteria and the suggested test data are checked against what the site shows. Absent:
     * on — read it with `liveSiteAnalysisOn`.
     */
    analyzeLiveSite: z.boolean().optional(),
  })
  .transform(({ rerunGeneratedTest, ...options }) => ({
    ...options,
    ...(options.verifiedSiteDiscovery && { analyzeLiveSite: false }),
    rerunGeneratedTest: rerunGeneratedTest ?? !options.allowDestructiveActions,
  }));
export type RunOptions = z.infer<typeof RunOptionsSchema>;

export const CreateTestRunRequestSchema = z
  .object({
    targetUrl: HttpUrlSchema,
    /** Empty: the run explores the website and suggests tests to choose from (spec 2026-09-28-suggest-tests). */
    requirement: z
      .string()
      .trim()
      .max(20_000)
      .default("")
      .refine((r) => r.length === 0 || r.length >= 10, "Describe the requirement in at least 10 characters, or leave it empty for suggestions."),
    environment: EnvironmentSchema.default("staging"),
    browser: z.literal("chromium").default("chromium"),
    testData: TestDataRecordSchema.default({}),
    /** A saved test data set (V1.1 F3): its values are merged under `testData` (the request's own win). */
    testDataSetId: SavedIdSchema.optional(),
    /** Write-only. Never returned, logged, or sent to a model. */
    secrets: SecretRecordSchema.default({}),
    /**
     * Saved credentials (V1.1 F4): the profile's values become this run's secrets at creation (the request's
     * own win on a name), 10 at most together.
     */
    credentialProfileId: SavedIdSchema.optional(),
    // .prefault({}) — Zod 4 .default() short-circuits and would skip nested defaults.
    options: RunOptionsSchema.prefault({}),
    /** This run's model and/or reasoning level; omitted: the defaults (Settings, else the environment). */
    llm: LlmOverrideSchema.optional(),
  })
  .superRefine((r, ctx) => {
    if (r.options.verifiedSiteDiscovery && (!r.options.autonomousDiscovery || r.options.allowDestructiveActions ||
        r.options.additionalAllowedHosts.length || Object.keys(r.secrets).length || Object.keys(r.testData).length ||
        r.credentialProfileId || r.testDataSetId)) {
      ctx.addIssue({ code: "custom", path: ["options", "verifiedSiteDiscovery"],
        message: "Verified site discovery requires Autonomous Discovery, one site, no supplied credentials or test data, and destructive test actions disabled" });
    }
    if (r.options.discoveryLiveInteraction && !r.options.verifiedSiteDiscovery) {
      ctx.addIssue({ code: "custom", path: ["options", "discoveryLiveInteraction"], message: "Live interaction is for live-site discovery" });
    }
    // Phase B: a written requirement may opt in too; what discovery adds is always reviewed by a person first.
    if (r.options.autonomousDiscovery && ((!r.options.verifiedSiteDiscovery && r.environment !== "staging") || r.options.autoConfirmCriteria)) {
      ctx.addIssue({
        code: "custom",
        path: ["options", "autonomousDiscovery"],
        message: "Autonomous Discovery requires manual criteria review. The fixture pilot uses staging.",
      });
    }
    // D9, amended 2026-09-28: production allows destructive actions only with the target host typed as confirmation.
    // Zod 4 runs this even when a field failed its own check (e.g. a string that is not a URL): an unparseable URL
    // is left to its own issue, never parsed here unguarded.
    const path = ["options", "confirmProductionHost"];
    if (r.environment === "production" && r.options.allowDestructiveActions) {
      const host = hostOf(r.targetUrl);
      if (host !== null && !hostConfirmed(r.targetUrl, r.options.confirmProductionHost)) {
        ctx.addIssue({ code: "custom", path, message: `Type the website's host (${host}) to allow destructive actions in production` });
      }
    } else if (r.options.confirmProductionHost !== undefined) {
      ctx.addIssue({ code: "custom", path, message: "Only used when destructive actions are allowed in production" });
    }
  })
  .refine((r) => r.options.generatePlaywright || !r.options.rerunGeneratedTest, {
    message: "rerunGeneratedTest requires generatePlaywright",
    path: ["options", "rerunGeneratedTest"],
  });
export type CreateTestRunRequestInput = z.input<typeof CreateTestRunRequestSchema>;
export type CreateTestRunRequest = z.output<typeof CreateTestRunRequestSchema>;
/**
 * The request as persisted: never contains secret values, only their names. `testData` is the merged map; the
 * saved set it came from is named by `testDataSet` (its later edits never change this run).
 */
export type StoredTestRunRequest = Omit<CreateTestRunRequest, "secrets" | "llm" | "testDataSetId" | "credentialProfileId"> & {
  title?: string;
  secretNames: string[];
  testDataSet?: SavedRef;
  /** The saved credential profile whose values were copied into this run's secrets (V1.1 F4). */
  credentialProfile?: SavedRef;
  /**
   * A manual rerun (V1.1 F5): the run whose saved Playwright test this run reruns, with no exploration and no
   * model call. Its requirement and generated test are copies of that run's.
   */
  rerunOf?: string;
  /** Result restrictions inherited with a saved Playwright test. */
  rerunScoutAffectedCriteria?: string[];
  /** Phase C: the exploratory finding this run independently reproduces (its verdict decides the finding's status). */
  reproducesFinding?: { runId: string; findingId: string };
  /**
   * Credentials and test data taken from the requirement text itself (V1.3.1, extractInlineInputs): the test data
   * keys and secret names they are stored under. Absent: none (or a run created before it).
   */
  inlineInputs?: { kind: "testData" | "secret"; name: string }[];
  /**
   * Several suggested tests chosen together (2026-12-13), in the order their texts appear in `requirement`
   * (composeSelectedRequirement): the analysis turns each into one criterion. Absent: none, or only one, was chosen.
   */
  selectedIdeas?: SelectedIdea[];
  /**
   * The model the run uses, resolved when it was created (request override → Settings → environment).
   * Absent on runs created before model choice existed: they use the environment's (resolveEnvLlmChoice).
   */
  llm?: LlmChoice;
};

/**
 * D9, amended 2026-09-28: destructive actions are allowed only when the run sets `allowDestructiveActions` — and,
 * in production, also confirms the target host. The contract enforces the confirmation on create; the engine and
 * the run summary decide with this, so a stored request without it is still denied.
 */
export function destructiveActionsAllowed(request: Pick<StoredTestRunRequest, "targetUrl" | "environment" | "options">): boolean {
  if (!request.options.allowDestructiveActions) return false;
  return request.environment !== "production" || hostConfirmed(request.targetUrl, request.options.confirmProductionHost);
}

/** Whether a run reuses cached element lookups (V1.1 F8): on unless it says `useExplorationCache: false`. */
export const explorationCacheOn = (request: Pick<StoredTestRunRequest, "options">): boolean =>
  request.options.useExplorationCache !== false;

/** Whether a run records video of its exploration and rerun (V1.3): on unless it says `recordVideo: false`. */
export const videoRecordingOn = (request: Pick<StoredTestRunRequest, "options">): boolean => request.options.recordVideo !== false;

/** Whether a run records Playwright traces of its exploration and rerun (V1.3): on unless `recordTrace: false`. */
export const traceRecordingOn = (request: Pick<StoredTestRunRequest, "options">): boolean => request.options.recordTrace !== false;

/** Whether the requirement analysis reads the live website first (V1.3): on unless `analyzeLiveSite: false`. */
export const liveSiteAnalysisOn = (request: Pick<StoredTestRunRequest, "options">): boolean =>
  request.options.analyzeLiveSite !== false;

/** The URL's host as the confirmation names it (lowercase, a non-default port included), or null if it doesn't parse. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

/** `typed` names the target URL's host: case-insensitive, the port included when the URL has one. */
function hostConfirmed(targetUrl: string, typed: string | undefined): boolean {
  const host = hostOf(targetUrl);
  return host !== null && typed !== undefined && typed.trim().toLowerCase() === host;
}

export const TestRunSummarySchema = z.object({
  runId: z.string(),
  lifecycle: RunLifecycleSchema,
  verdict: RunVerdictSchema.nullable(),
  errorCategory: ErrorCategorySchema.nullable(),
  cancelReason: CancelReasonSchema.nullable(),
  targetUrl: z.string(),
  environment: EnvironmentSchema,
  /** Effective for this run: `destructiveActionsAllowed(request)`. */
  allowDestructiveActions: z.boolean(),
  requirementPreview: z.string().max(200),
  requirementText: z.string().optional(),
  title: z.string().max(120).nullable().optional(),
  createdAt: IsoDateTime,
  startedAt: IsoDateTime.nullable(),
  finishedAt: IsoDateTime.nullable(),
  /** The run's recorded model choice; `label` from the catalog (the id when not in it). Null: created before model choice. */
  llm: z
    .object({ provider: LlmProviderSchema, model: z.string(), label: z.string(), reasoning: ReasoningLevelSchema })
    .nullable(),
  /** Who created the run (V1.1); null: the service token, or created before users existed. */
  owner: RunOwnerSchema.nullable(),
  /** `rerun`: a manual rerun of `sourceRunId`'s saved test (V1.1 F5); `discovery`: every other run. */
  kind: z.enum(["discovery", "rerun"]),
  sourceRunId: z.string().nullable(),
  /** The secret names the run uses (never values): what a manual rerun must be given again. */
  secretNames: z.array(z.string()),
  /** The suite run this run belongs to (V1.2 F1); null for a run started on its own. */
  suiteRunId: z.string().nullable().default(null),
});
export type TestRunSummary = z.infer<typeof TestRunSummarySchema>;

export const TestRunListResponseSchema = z.object({
  items: z.array(TestRunSummarySchema),
  nextCursor: z.string().nullable(),
});
export type TestRunListResponse = z.infer<typeof TestRunListResponseSchema>;

/**
 * `POST /v1/test-runs/:runId/rerun` (V1.1 F5): every secret the source run had must be given again (its
 * values were purged when it ended), typed here or through saved credentials.
 */
export const RerunRequestSchema = z.object({
  secrets: SecretRecordSchema.default({}),
  credentialProfileId: SavedIdSchema.optional(),
  /**
   * Required (true) when the source run allowed destructive actions: the saved test repeats every action it
   * recorded, deletions and payments included (the reason such runs skip the automatic rerun, D9 amended).
   */
  confirmDestructiveActions: z.boolean().optional(),
});
export type RerunRequestInput = z.input<typeof RerunRequestSchema>;

export const CreateTestRunResponseSchema = z.object({
  runId: z.string(),
  lifecycle: z.literal("QUEUED"),
  eventsUrl: z.string(),
});
export type CreateTestRunResponse = z.infer<typeof CreateTestRunResponseSchema>;

export const ApiErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  issues: z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })).optional(),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
