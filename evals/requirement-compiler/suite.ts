/**
 * Requirement-compiler eval: compiles each case with the real provider and scores the structure of
 * the result (criterion count, outcome kinds, ambiguity flagging). Scores are for tracking prompt /
 * model changes against evals/BASELINE.md — they never fail CI.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TestDataValueSchema, composeSelectedRequirement } from "@platform/contracts";
import type { LlmClient } from "@platform/llm";
import { PageInventorySchema, TEXT_NOT_STATED, compileRequirement } from "@platform/testing-engine";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { describeError, report, type CaseResult, type UsageMeter } from "../usage";

const OUTCOME_KINDS = ["visible", "text_matches", "numeric_compare", "numeric_delta", "collection_contains", "semantic"] as const;
const Kind = z.enum(OUTCOME_KINDS);

export const EvalCaseSchema = z.object({
  id: z.string().min(1),
  tags: z.array(z.string()).default([]),
  /** The requirement as typed. A case with `ideas` gives none: its requirement is the ideas, composed as the API does. */
  input: z.string().min(10).optional(),
  /**
   * Several "Find test ideas" suggestions chosen together (2026-12-13): the requirement is
   * composeSelectedRequirement(ideas) and the compile gets them as `ideas` (suggestion ids S-1, S-2, …), as a run does.
   */
  ideas: z.array(z.object({ title: z.string().min(1).max(80), requirement: z.string().min(10) })).min(2).max(8).optional(),
  testDataKeys: z.array(z.string()).default([]),
  /**
   * Test data values, for cases whose expected numbers come from test data (post-validation accepts a
   * number only if the requirement or a testData value states it). Keys listed only in `testDataKeys`
   * get the placeholder "value". Values never reach the model, only their keys.
   */
  testData: z.record(z.string(), TestDataValueSchema).default({}),
  secretNames: z.array(z.string()).default([]),
  /**
   * Pages of the live site as the analysis reads them (V1.3, KI-041), e.g. recorded from the demo shop: the compile
   * then sees them like a real run does. The criteria must be the same as without them — pages never add, drop or
   * weaken one.
   */
  pages: z.array(z.object({ url: z.string().url(), inventory: PageInventorySchema })).default([]),
  expect: z.object({
    criteriaCount: z.object({ min: z.number().int().min(1), max: z.number().int().min(1) }),
    /** Each entry must be matched by at least one criterion; a list entry means "any of these kinds". */
    requiredOutcomeKinds: z.array(z.union([Kind, z.array(Kind).min(1)])).default([]),
    mustFlagAmbiguous: z.boolean(),
    /** No criterion may be flagged ambiguous (a requirement that is clear as written). */
    mustNotFlagAmbiguous: z.boolean().default(false),
    /** Outcome kinds no criterion may have, e.g. `semantic` for a requirement every part of which the page shows. */
    forbiddenOutcomeKinds: z.array(Kind).default([]),
    /** Precondition kinds no criterion may have, e.g. `authenticated` for a requirement that never logs in (KI-001). */
    forbiddenPreconditions: z.array(z.enum(["authenticated", "test_data", "secret"])).default([]),
    /** KI-090 (2026-11-23): distinguish completed outcomes and keep explicit sign-in. */
    statementPattern: z.string().optional(),
    requiredPreconditions: z.array(z.enum(["authenticated", "test_data", "secret"])).default([]),
    /** Test data keys some text check must compare with (`match.testDataKey`, KI-001). */
    textChecksAgainstTestData: z.array(z.string()).default([]),
    /**
     * Every test_data / secret precondition names a provided key or secret. Off by default: a case whose
     * requirement needs an input that was not provided expects the precondition with the name it needs.
     */
    onlyProvidedInputRefs: z.boolean().default(false),
    /**
     * Every collection_contains checks for written text, never for a fact: the requirement names the item, so reading it
     * back from the page (where it may only be in a passing popup) adds nothing and can fail (KI-061).
     */
    literalCollectionItems: z.boolean().default(false),
    /**
     * No criterion checks wording the requirement does not write (KI-070). The compiler rewrites such a check to
     * `visible` (TEXT_NOT_STATED), so this counts those rewrites: each is the model guessing a text.
     */
    noInventedText: z.boolean().default(false),
    /**
     * How many criteria the analysis may add on its own (`origin: "inferred"`, 2026-11-11). By default none: a
     * requirement that says what to check gets exactly that. A short or vague one with pages sets `min`.
     */
    inferred: z.object({ min: z.number().int().min(0).default(0), max: z.number().int().min(0).default(0) }).default({ min: 0, max: 0 }),
    /** At least this many criteria have a structured (not `semantic`) outcome. */
    minStructured: z.number().int().min(0).default(0),
    /** Some criterion records what a vague phrase was taken to mean (`assumption`). */
    mustRecordAssumption: z.boolean().default(false),
    /**
     * With `ideas`: criterion i checks idea i (`suggestion.id` S-<i>), and the model made each one itself: no idea was
     * left to the whole-idea fallback and no criterion of the model's was dropped for naming no idea or a taken one.
     */
    onePerIdea: z.boolean().default(false),
  }),
}).refine((c) => (c.input === undefined) !== (c.ideas === undefined), { message: "give exactly one of input and ideas" });
export type EvalCase = z.infer<typeof EvalCaseSchema>;

/** The requirement the case compiles: its input, or its ideas composed as the API composes them. */
export const caseText = (c: EvalCase): string => c.input ?? composeSelectedRequirement(c.ideas!);

/** The case's ideas as the analysis gets them, or undefined for a typed requirement. */
export const caseIdeas = (c: EvalCase) =>
  c.ideas?.map((idea, i) => ({ suggestionId: `S-${i + 1}`, title: idea.title, text: idea.requirement.trim() }));

const CASES_DIR = join(fileURLToPath(new URL(".", import.meta.url)), "cases");

export function loadCases(dir = CASES_DIR): EvalCase[] {
  const files = readdirSync(dir).filter((f) => f.endsWith(".yaml")).sort();
  const cases = files.map((f) => {
    const parsed = EvalCaseSchema.safeParse(parseYaml(readFileSync(join(dir, f), "utf8")));
    if (!parsed.success) throw new Error(`${f}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    return parsed.data;
  });
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`duplicate case id ${c.id}`);
    ids.add(c.id);
  }
  return cases;
}

/** Score one compiled requirement against a case's expectations. */
export function scoreCase(
  c: EvalCase,
  criteria: {
    statement?: string;
    expectedOutcome: { kind: string; match?: unknown; item?: unknown };
    ambiguity: unknown;
    preconditions: { kind: string; ref?: string | null }[];
    origin?: string;
    assumption?: string | null;
    suggestion?: { id: string };
  }[],
  notes: readonly string[] = [],
): string[] {
  const failures: string[] = [];
  if (c.expect.onePerIdea && c.ideas) {
    const ids = criteria.map((x) => x.suggestion?.id ?? "none");
    const want = c.ideas.map((_idea, i) => `S-${i + 1}`);
    if (ids.join(",") !== want.join(",")) failures.push(`criteria check ideas [${ids.join(", ")}], expected [${want.join(", ")}]`);
    const fallbacks = notes.filter((n) => n.includes("could not be split into a check"));
    if (fallbacks.length > 0) failures.push(`${fallbacks.length} ideas judged as a whole (no check of the model's was valid): ${fallbacks.join(" | ")}`);
    const dropped = notes.filter((n) => n.includes("each chosen test is one check"));
    if (dropped.length > 0) failures.push(`${dropped.length} criteria of the model's left out (no idea, or a second one for an idea)`);
  }
  if (c.expect.statementPattern && !criteria.some((x) => new RegExp(c.expect.statementPattern!, "i").test(x.statement ?? ""))) failures.push("no statement describes the required result");
  for (const kind of c.expect.requiredPreconditions) {
    if (!criteria.some((x) => x.preconditions.some((p) => p.kind === kind))) failures.push(`missing required ${kind} precondition`);
  }
  const inferred = criteria.filter((x) => x.origin === "inferred").length;
  if (inferred < c.expect.inferred.min || inferred > c.expect.inferred.max) {
    failures.push(`${inferred} criteria added by the analysis, expected ${c.expect.inferred.min} to ${c.expect.inferred.max}`);
  }
  const structured = criteria.filter((x) => x.expectedOutcome.kind !== "semantic").length;
  if (structured < c.expect.minStructured) failures.push(`${structured} structured criteria, expected at least ${c.expect.minStructured}`);
  if (c.expect.mustRecordAssumption && !criteria.some((x) => typeof x.assumption === "string" && x.assumption !== "")) {
    failures.push("no criterion records what the vague wording was taken to mean");
  }
  const { min, max } = c.expect.criteriaCount;
  if (criteria.length < min || criteria.length > max) failures.push(`criteria count ${criteria.length} not in [${min}, ${max}]`);
  const kinds = new Set(criteria.map((x) => x.expectedOutcome.kind));
  for (const required of c.expect.requiredOutcomeKinds) {
    const anyOf = Array.isArray(required) ? required : [required];
    if (!anyOf.some((k) => kinds.has(k))) failures.push(`no criterion with outcome kind ${anyOf.join(" | ")} (got ${[...kinds].join(", ")})`);
  }
  if (c.expect.mustFlagAmbiguous && !criteria.some((x) => x.ambiguity !== null)) failures.push("expected an ambiguous criterion, none flagged");
  const flagged = criteria.filter((x) => x.ambiguity !== null).length;
  if (c.expect.mustNotFlagAmbiguous && flagged > 0) failures.push(`${flagged} criteria flagged ambiguous, expected none`);
  for (const kind of c.expect.forbiddenPreconditions) {
    const n = criteria.filter((x) => x.preconditions.some((p) => p.kind === kind)).length;
    if (n > 0) failures.push(`${n} criteria have a ${kind} precondition, which this case forbids`);
  }
  for (const key of c.expect.textChecksAgainstTestData) {
    const used = criteria.some((x) => x.expectedOutcome.kind === "text_matches" && (x.expectedOutcome.match as { testDataKey?: string }).testDataKey === key);
    if (!used) failures.push(`no text check compares with the test data value "${key}"`);
  }
  for (const kind of c.expect.forbiddenOutcomeKinds) {
    if (kinds.has(kind)) failures.push(`a criterion has outcome kind ${kind}, which this case forbids`);
  }
  if (c.expect.literalCollectionItems) {
    const n = criteria.filter((x) => x.expectedOutcome.kind === "collection_contains" && typeof x.expectedOutcome.item !== "string").length;
    if (n > 0) failures.push(`${n} collection_contains criteria read the item named in the requirement back from the page`);
  }
  if (c.expect.noInventedText) {
    const n = criteria.filter((x) => {
      const reason = (x.ambiguity as { reason?: unknown } | null)?.reason;
      return typeof reason === "string" && reason.startsWith(TEXT_NOT_STATED);
    }).length;
    if (n > 0) failures.push(`${n} criteria checked a text the requirement never wrote (rewritten to visible)`);
  }
  if (c.expect.onlyProvidedInputRefs) {
    const provided = { test_data: new Set(Object.keys(caseTestData(c))), secret: new Set(c.secretNames) };
    for (const p of criteria.flatMap((x) => x.preconditions)) {
      if ((p.kind === "test_data" || p.kind === "secret") && !provided[p.kind].has(p.ref ?? "")) {
        failures.push(`${p.kind} precondition names "${p.ref ?? ""}", which was not provided`);
      }
    }
  }
  return failures;
}

/** The case's testData: its explicit values, plus the placeholder "value" for keys listed without one. */
export function caseTestData(c: EvalCase): Record<string, z.infer<typeof TestDataValueSchema>> {
  return { ...Object.fromEntries(c.testDataKeys.map((k) => [k, "value"])), ...c.testData };
}

export async function runRequirementCompilerSuite(llm: LlmClient, cases: EvalCase[], meter: UsageMeter): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const c of cases) {
    const runId = `eval_${c.id}`;
    let failures: string[];
    try {
      const draft = await compileRequirement(llm, {
        runId,
        originalText: caseText(c),
        testData: caseTestData(c),
        secretNames: c.secretNames,
        signal: AbortSignal.timeout(180_000),
        deadlineAt: null,
        redact: (v) => v,
        ...(c.pages.length > 0 ? { site: { pages: c.pages, screenshot: null } } : {}),
        ...(c.ideas && { ideas: caseIdeas(c) }),
      });
      failures = scoreCase(c, draft.criteria, draft.intent?.notes ?? []);
      if (c.ideas) {
        const notes = draft.intent?.notes ?? [];
        console.log(`      ${c.id}: ${draft.criteria.map((x, i) => `${x.suggestion?.id ?? "-"}=${x.expectedOutcome.kind}${x.ambiguity ? "?" : ""}`).join(" ")}${notes.length ? ` · notes: ${notes.join(" | ")}` : ""}`);
      }
    } catch (err) {
      failures = [`compile failed: ${describeError(err)}`];
    }
    // Every request the client made for this case, including those of a compile that threw.
    const result = { id: c.id, passed: failures.length === 0, failures, ...meter.take(runId) };
    results.push(result);
    report(result);
  }
  return results;
}
