import { z } from "zod";
import { CheckpointSchema, CriterionIdSchema, FactKeySchema, IsoDateTime } from "./common";
import { ArtifactSensitivitySchema, ArtifactTypeSchema, RerunOutcomeSchema, StatusReasonSchema } from "./results";
import {
  BlockReasonSchema,
  CancelReasonSchema,
  CriterionStatusSchema,
  ErrorCategorySchema,
  RunLifecycleSchema,
  RunVerdictSchema,
} from "./run";
import { ExplorationStepSchema } from "./exploration";
import { SuggestionIdSchema } from "./suggestions";
import { DiscoveryOutcomeReasonSchema, DiscoveryProgressSchema, DiscoverySummarySchema, DiscoveryStatisticsSchema } from "./discovery";
import { RecoveryRouteSchema, RecoverySkipReasonSchema } from "./recovery";

const envelope = {
  id: z.string(),
  runId: z.string(),
  sequence: z.number().int().positive(),
  timestamp: IsoDateTime,
  stage: RunLifecycleSchema, // lifecycle at publish time
  message: z.string().max(300), // template-built, shown in the UI timeline
};

const ev = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.object({ ...envelope, type: z.literal(type), payload });

const recoveryScenarioId = z.string().regex(/^SC-[1-5]$/);

const StagePayload = z.object({ stage: RunLifecycleSchema });

/** Bounded recovery diagnostics distinguish policy, validation and execution limits (KI-086, 2026-11-22). */
export const ReplanReasonSchema = z.enum([
  "no_replanner", "may_have_run", "budget_aborted", "page_closed", "no_room",
  "empty_steps", "too_many_steps", "destructive_ran", "destructive_not_planned",
  "model_failed", "validation_failed", "action_blocked", "arrival_unusable",
]);
export type ReplanReason = z.infer<typeof ReplanReasonSchema>;

export const TestEventSchema = z.discriminatedUnion("type", [
  // A durable event rebuilds the open question on reload (2026-11-21); signed image URLs are fetched separately.
  ev("assistance.requested", z.object({
    requestId: z.string(), scenarioId: z.string(), stepId: z.string(), question: z.string(),
    url: z.string(), screenshotArtifactId: z.string(), expiresAt: IsoDateTime,
  })),
  ev("assistance.answered", z.object({
    requestId: z.string(), answer: z.enum(["instruction", "stop", "timeout"]), instruction: z.string().optional(),
  })),
  ev("run.created", z.object({ targetHost: z.string() })),
  // The survey (a blank requirement). Host + path only: a query string can carry personal data.
  ev(
    "page.surveyed",
    z.object({
      path: z.string().max(300).refine((p) => !/[?#]/.test(p), "A surveyed page's path never carries a query string or a fragment"),
      title: z.string().max(200),
      status: z.enum(["READ", "SKIPPED"]),
    }),
  ),
  // Ids and titles only: no suggestion text in events.
  ev(
    "suggestions.proposed",
    z.object({
      count: z.number().int().min(1).max(8),
      suggestions: z.array(z.object({ id: SuggestionIdSchema, title: z.string().max(80) })).max(8),
    }),
  ),
  ev("suggestion.selected", z.object({
    suggestionId: SuggestionIdSchema,
    /** Several chosen together (2026-12-13), in order, starting with `suggestionId`; absent when one was chosen. */
    suggestionIds: z.array(SuggestionIdSchema).max(8).optional(),
    edited: z.boolean(),
  })),
  ev("discovery.started", z.strictObject({ engine: z.literal("browser_use") })),
  ev("discovery.progress", DiscoveryProgressSchema),
  ev("discovery.completed", DiscoverySummarySchema),
  ev("discovery.failed", DiscoverySummarySchema),
  // The Browser Use recovery scout ran, or was skipped, for a stuck exploration step. Never carries the URL, session or values.
  ev("recovery.started", z.strictObject({ scenarioId: recoveryScenarioId, stepId: z.string(), engine: z.literal("browser_use") })),
  ev("recovery.completed", z.strictObject({
    scenarioId: recoveryScenarioId, stepId: z.string(), outcome: RecoveryRouteSchema.shape.outcome,
    stepCount: z.number().int().min(0).max(8), reason: RecoveryRouteSchema.shape.reason,
    statistics: DiscoveryStatisticsSchema.optional(), sessionTruncated: z.literal(true).optional(),
    siteWrites: z.number().int().nonnegative().optional(),
  })),
  ev("recovery.failed", z.strictObject({
    scenarioId: recoveryScenarioId, stepId: z.string(), reason: DiscoveryOutcomeReasonSchema,
    siteWrites: z.number().int().nonnegative().optional(),
  })),
  ev("recovery.skipped", z.strictObject({ scenarioId: recoveryScenarioId, stepId: z.string(), reason: RecoverySkipReasonSchema })),
  ev("stage.started", StagePayload),
  ev("stage.completed", StagePayload),
  ev("stage.skipped", StagePayload),
  ev(
    "criteria.proposed",
    z.object({
      revision: z.number().int().min(1),
      criteria: z.array(z.object({ id: CriterionIdSchema, statement: z.string(), ambiguous: z.boolean() })),
    }),
  ),
  ev("criteria.updated", z.object({ revision: z.number().int().min(1) })),
  ev("criteria.confirmed", z.object({ revision: z.number().int().min(1), allowDestructiveActions: z.literal(true).optional() })),
  ev(
    "plan.created",
    z.object({
      stepCount: z.number().int().min(0),
      blockedCriteria: z.array(z.object({ criterionId: CriterionIdSchema, reason: BlockReasonSchema })),
    }),
  ),
  ev("plan.not_revised", z.object({
    scenarioId: z.string().regex(/^SC-[1-5]$/),
    afterStepId: z.string(),
    reason: ReplanReasonSchema,
    detail: z.string().max(500).optional(),
  })),
  // Exploration planned the rest of a scenario again after one of its steps failed (2026-11-19).
  ev(
    "plan.revised",
    z.object({
      scenarioId: z.string().regex(/^SC-[1-5]$/),
      afterStepId: z.string(),
      stepCount: z.number().int().min(0),
    }),
  ),
  ev(
    "step.recorded",
    z.object({
      stepId: z.string(),
      index: z.number().int().min(0),
      kind: ExplorationStepSchema.shape.kind,
      outcome: ExplorationStepSchema.shape.outcome,
      blockReason: BlockReasonSchema.nullable(),
    }),
  ),
  // Only off-track reviews are announced; observations stay on the redacted step (2026-11-21).
  ev("step.reviewed", z.object({ stepId: z.string(), verdict: z.literal("off_track") })),
  // No value — values can be personal data.
  ev(
    "fact.observed",
    z.object({ key: FactKeySchema, checkpoint: CheckpointSchema, provenance: z.enum(["DOM_VERIFIED", "MODEL_EXTRACTED"]) }),
  ),
  ev(
    "criterion.evaluated",
    z.object({
      criterionId: CriterionIdSchema,
      status: CriterionStatusSchema,
      reason: StatusReasonSchema.nullable(),
      provisional: z.boolean(),
    }),
  ),
  // No URL — signed URLs are fetched on demand.
  ev("artifact.created", z.object({ artifactId: z.string(), type: ArtifactTypeSchema, sensitivity: ArtifactSensitivitySchema })),
  ev("artifact.omitted", z.object({ type: ArtifactTypeSchema, reason: z.string().max(300) })),
  ev(
    "test.generated",
    z.object({
      compiledCriteria: z.array(CriterionIdSchema),
      notCompiled: z.array(z.object({ criterionId: CriterionIdSchema, reason: z.string() })),
    }),
  ),
  ev(
    "playwright.completed",
    z.object({
      status: z.enum(["PASSED", "FAILED", "ERRORED"]),
      durationMs: z.number().int(),
      // Each compiled criterion's rerun outcome (ids + enum only), so a partial report can still
      // reconcile against the rerun (Ruling R43). Defaulted: events persisted before it still parse.
      perCriterion: z.record(CriterionIdSchema, RerunOutcomeSchema).default({}),
    }),
  ),
  ev("egress.blocked", z.object({ host: z.string(), reason: z.string().max(300) })),
  ev("run.completed", z.object({ verdict: RunVerdictSchema })),
  ev("run.cancelled", z.object({ reason: CancelReasonSchema })),
  ev("run.errored", z.object({ category: ErrorCategorySchema, message: z.string().max(1000) })),
]);
export type TestEvent = z.infer<typeof TestEventSchema>;
export type TestEventType = TestEvent["type"];
export type TestEventOf<T extends TestEventType> = Extract<TestEvent, { type: T }>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** What a publisher supplies; id, sequence and timestamp are assigned on persist. */
export type TestEventInput = DistributiveOmit<TestEvent, "id" | "sequence" | "timestamp">;

export const TEST_EVENT_TYPES = TestEventSchema.options.map((o) => o.shape.type.value) as TestEventType[];
export const TERMINAL_EVENT_TYPES = ["run.completed", "run.cancelled", "run.errored"] as const satisfies readonly TestEventType[];
export const isTerminalEvent = (e: { type: string }): boolean =>
  (TERMINAL_EVENT_TYPES as readonly string[]).includes(e.type);
