import { z } from "zod";
import {
  DiscoveryFixturePathSchema, DiscoveryJobSecondsSchema, DiscoveryModelSchema,
  DiscoveryResultReasonSchema, DiscoveryStatisticsSchema, DiscoveryStatusSchema, candidateText,
} from "./discovery";
import { HttpUrlSchema } from "./common";

/** The Browser Use recovery scout: an attempt that runs when an exploration step is stuck. */
const version = z.literal("recovery.v1");
const runId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);

/** The whole job request, as sent, must fit the transport limit (protocol.py MAX_STDIN_BYTES); the session gets at most 12 KB of it. */
export const MAX_RECOVERY_REQUEST_BYTES = 16 * 1024;
export const MAX_SESSION_BYTES = 12 * 1024;
export const MAX_SCOUTS_PER_RUN = 2;
export const DEFAULT_RECOVERY_SECONDS = 180;

/** Playwright's `storageState` cookie. */
const RecoveryCookieSchema = z.strictObject({
  name: z.string().max(256), value: z.string().max(4096), domain: z.string().max(255), path: z.string().max(1024),
  expires: z.number(), httpOnly: z.boolean(), secure: z.boolean(), sameSite: z.enum(["Strict", "Lax", "None"]),
});
/** Filtered to the run's target host before it is sent. Sensitive: never persisted, published or logged. */
export const RecoverySessionSchema = z.strictObject({
  cookies: z.array(RecoveryCookieSchema).max(200),
  origins: z.array(z.strictObject({
    origin: z.string().max(2048),
    localStorage: z.array(z.strictObject({ name: z.string().max(256), value: z.string().max(4096) })),
  })).max(1),
});
export type RecoverySession = z.infer<typeof RecoverySessionSchema>;

export const RecoveryScoutInputSchema = z.strictObject({
  schemaVersion: version, runId,
  /** The live page's URL. A query string is allowed (checkout steps often have one); a fragment is not. Never logged. */
  startUrl: HttpUrlSchema.refine((value) => value.length <= 2048 && !value.includes("#"), "Use a page URL without a fragment"),
  live: z.literal(true).optional(),
  session: RecoverySessionSchema,
  /** The scenario's purpose plus the requirement text, redacted. Untrusted text to the agent. */
  goal: candidateText(10, 1000),
  done: z.array(z.string().max(300)).max(30),
  failed: z.strictObject({ description: z.string().max(300), error: z.string().max(500) }),
  remaining: z.array(z.strictObject({ description: z.string().max(300), destructive: z.boolean() })).max(15),
  /** Non-secret fills recorded on this scenario's golden path. Sensitive: never persisted, published or logged. */
  values: z.array(z.strictObject({ key: z.string().max(80), field: z.string().max(160), value: z.string().max(500) })).max(30),
  model: DiscoveryModelSchema.optional(),
  timeoutSeconds: DiscoveryJobSecondsSchema.optional(),
}).superRefine((input, ctx) => {
  if (Boolean(input.live) !== input.startUrl.startsWith("https://")) {
    ctx.addIssue({ code: "custom", path: ["live"], message: "A live request names an HTTPS page; a fixture request the fixture" });
  }
  if (Buffer.byteLength(JSON.stringify(input.session), "utf8") > MAX_SESSION_BYTES) {
    ctx.addIssue({ code: "custom", path: ["session"], message: "The session exceeds 12 KB" });
  }
});
export type RecoveryScoutInput = z.infer<typeof RecoveryScoutInputSchema>;

export const RecoveryRouteSchema = z.strictObject({
  outcome: z.enum(["found", "not_found", "blocked"]),
  /** In order; only the actions that moved the test forward. Empty unless `found`. */
  steps: z.array(z.strictObject({
    action: z.enum(["click", "fill", "select", "check", "navigate", "press"]),
    /** The control as the page names it: visible label and role ("button 'Continue to payment'"). */
    control: candidateText(1, 160),
    /** For fill/select: the key from `values` used, never a literal secret; or a short literal for options. */
    valueKey: z.string().max(80).optional(),
    option: candidateText(1, 80).optional(),
    path: DiscoveryFixturePathSchema,
  })).max(8),
  /** What the page showed after the last step: heading, section, visible confirmation. */
  reached: candidateText(3, 300).optional(),
  /** For not_found/blocked: what stopped it. */
  reason: z.enum(["no_route", "sign_in", "captcha", "destructive_needed", "out_of_scope", "timeout", "agent_error"]).optional(),
  note: candidateText(3, 300).optional(),
}).superRefine((route, ctx) => {
  if ((route.steps.length > 0) !== (route.outcome === "found")) {
    ctx.addIssue({ code: "custom", path: ["steps"], message: "A found route has steps; any other outcome has none" });
  }
  if (route.outcome !== "found" && !route.reason) ctx.addIssue({ code: "custom", path: ["reason"], message: "A route that was not found needs a reason" });
});
export type RecoveryRoute = z.infer<typeof RecoveryRouteSchema>;

export const RecoveryResultSchema = z.strictObject({
  schemaVersion: version, runId,
  status: DiscoveryStatusSchema,
  /** Non-read requests counted by the trusted proxy. Absent when the count could not be verified. */
  siteWrites: z.number().int().nonnegative().optional(),
  reason: DiscoveryResultReasonSchema.optional(),
  statistics: DiscoveryStatisticsSchema.optional(),
  route: RecoveryRouteSchema.optional(),
}).superRefine((result, ctx) => {
  if ((result.route !== undefined) !== (result.status === "COMPLETED")) {
    ctx.addIssue({ code: "custom", path: ["route"], message: "A route is present exactly when the job COMPLETED" });
  }
});
export type RecoveryResult = z.infer<typeof RecoveryResultSchema>;

export const RecoverySkipReasonSchema = z.enum([
  "no_budget", "quota", "scenario_limit", "run_limit", "secret_step", "sign_in_step", "unsupported_target",
]);
export type RecoverySkipReason = z.infer<typeof RecoverySkipReasonSchema>;
