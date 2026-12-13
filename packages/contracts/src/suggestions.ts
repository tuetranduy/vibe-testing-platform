import { z } from "zod";
import { DataKeySchema, HttpUrlSchema, SecretNameSchema } from "./common";
import { DiscoveryFixturePathSchema } from "./discovery";

/**
 * Suggested tests (spec 2026-09-28-suggest-tests): with a blank requirement the run surveys the
 * website and proposes 3–8 tests; the user picks one, which becomes the run's requirement. Since 2026-12-13 the
 * user may pick several: they are tested together in one run, each as its own acceptance criterion.
 */

export const SuggestionIdSchema = z.string().regex(/^S-[1-8]$/);
export type SuggestionId = z.infer<typeof SuggestionIdSchema>;

export const SuggestionSchema = z.object({
  /** Assigned by the platform (S-1…), never by the model. */
  id: SuggestionIdSchema,
  title: z.string().min(3).max(80),
  /** The test as a requirement: what the run analyses when it is chosen. */
  requirement: z.string().min(10).max(1000),
  why: z.string().max(300),
  /** Names only: the secrets and test data keys the test needs. */
  needs: z.object({
    secrets: z.array(SecretNameSchema).max(5),
    testData: z.array(DataKeySchema).max(10),
  }),
  /** It creates, changes or deletes data (or pays, orders, …): blocked unless the run allows it. */
  destructive: z.boolean(),
  discovery: z.object({
    engine: z.literal("browser_use"),
    relevantPaths: z.array(DiscoveryFixturePathSchema).min(1).max(8),
  }).optional(),
});
export type Suggestion = z.infer<typeof SuggestionSchema>;

export const SurveyedPageSchema = z.object({
  /** origin + path: never the query string (it can carry personal data). */
  url: HttpUrlSchema,
  title: z.string().max(200),
  status: z.enum(["READ", "SKIPPED"]),
});
export type SurveyedPage = z.infer<typeof SurveyedPageSchema>;

/** At most this many suggested tests are chosen together: one run, one criterion each. */
export const MAX_SELECTED_SUGGESTIONS = 8;

const SelectedSchema = z.object({
  /** The (first) chosen suggestion: every selection has one, so readers that predate multi-select still work. */
  suggestionId: SuggestionIdSchema,
  /**
   * Several suggestions chosen together (2026-12-13), in order, starting with `suggestionId`. Absent: only
   * `suggestionId` was chosen (every selection stored before multi-select).
   */
  suggestionIds: z.array(SuggestionIdSchema).min(2).max(MAX_SELECTED_SUGGESTIONS).optional(),
  edited: z.boolean(),
});
export type SuggestionSelection = z.infer<typeof SelectedSchema>;

/** The ids a selection chose, in order: `suggestionIds` when several were chosen, else `suggestionId` alone. */
export function selectedSuggestionIds(selected: Pick<SuggestionSelection, "suggestionId" | "suggestionIds"> | null | undefined): string[] {
  if (!selected) return [];
  return selected.suggestionIds ?? [selected.suggestionId];
}

const setFields = {
  suggestions: z.array(SuggestionSchema).min(1).max(8),
  /** The start page and the (at most 5) linked pages the survey tried, in order. */
  pages: z.array(SurveyedPageSchema).max(6),
};

/** Unique ids; a selection names the set's suggestions, each once, `suggestionId` first. */
function setIssues(set: { suggestions: { id: string }[]; selected?: Pick<SuggestionSelection, "suggestionId" | "suggestionIds"> | null }) {
  const issues: { path: (string | number)[]; message: string }[] = [];
  const ids = new Set<string>();
  set.suggestions.forEach((s, i) => {
    if (ids.has(s.id)) issues.push({ path: ["suggestions", i, "id"], message: `Duplicate suggestion id ${s.id}` });
    ids.add(s.id);
  });
  if (set.selected && !ids.has(set.selected.suggestionId)) {
    issues.push({ path: ["selected", "suggestionId"], message: `${set.selected.suggestionId} is not one of the suggestions` });
  }
  const several = set.selected?.suggestionIds;
  if (several) {
    if (several[0] !== set.selected!.suggestionId) {
      issues.push({ path: ["selected", "suggestionIds", 0], message: "The first chosen suggestion is suggestionId" });
    }
    const chosen = new Set<string>();
    several.forEach((id, i) => {
      if (!ids.has(id)) issues.push({ path: ["selected", "suggestionIds", i], message: `${id} is not one of the suggestions` });
      if (chosen.has(id)) issues.push({ path: ["selected", "suggestionIds", i], message: `${id} is chosen twice` });
      chosen.add(id);
    });
  }
  return issues;
}

/** What the survey stage returns (nothing is selected yet). */
export const SuggestionSetDraftSchema = z.object(setFields).superRefine((set, ctx) => {
  for (const issue of setIssues(set)) ctx.addIssue({ code: "custom", ...issue });
});
export type SuggestionSetDraft = z.infer<typeof SuggestionSetDraftSchema>;

const SuggestionSetObject = z.object({ ...setFields, selected: SelectedSchema.nullable() });

/** What `run_suggestions` stores. */
export const SuggestionSetSchema = SuggestionSetObject.superRefine((set, ctx) => {
  for (const issue of setIssues(set)) ctx.addIssue({ code: "custom", ...issue });
});
export type SuggestionSet = z.infer<typeof SuggestionSetSchema>;

/** `GET /v1/test-runs/:runId/suggestions`: the set, plus what the run has so the UI can mark unmet needs. */
export const SuggestionSetResponseSchema = SuggestionSetObject.extend({
  run: z.object({
    secretNames: z.array(z.string()),
    testDataKeys: z.array(z.string()),
    destructiveActionsAllowed: z.boolean(),
  }),
}).superRefine((set, ctx) => {
  for (const issue of setIssues(set)) ctx.addIssue({ code: "custom", ...issue });
});
export type SuggestionSetResponse = z.infer<typeof SuggestionSetResponseSchema>;

/**
 * `POST /v1/test-runs/:runId/suggestions/select`: one suggestion (`suggestionId`, as before) or several
 * (`suggestionIds`, 2026-12-13), never both. `requirement` only when the user edited the text of a single
 * chosen suggestion: several chosen together are tested as the platform wrote them. The parsed form always
 * lists the chosen ids in `suggestionIds`.
 */
export const SelectSuggestionRequestSchema = z
  .object({
    suggestionId: SuggestionIdSchema.optional(),
    suggestionIds: z
      .array(SuggestionIdSchema)
      .min(1, "Choose at least one suggested test")
      .max(MAX_SELECTED_SUGGESTIONS, `Choose at most ${MAX_SELECTED_SUGGESTIONS} suggested tests`)
      .optional(),
    requirement: z
      .string()
      .trim()
      .min(10, "Describe the test in at least 10 characters")
      .max(20_000, "Keep the test under 20,000 characters")
      .optional(),
  })
  .superRefine((r, ctx) => {
    if ((r.suggestionId === undefined) === (r.suggestionIds === undefined)) {
      ctx.addIssue({ code: "custom", path: ["suggestionIds"], message: "Choose a suggested test: send suggestionId or suggestionIds" });
      return;
    }
    const ids = r.suggestionIds ?? [];
    ids.forEach((id, i) => {
      if (ids.indexOf(id) !== i) ctx.addIssue({ code: "custom", path: ["suggestionIds", i], message: `${id} is chosen twice` });
    });
    if (r.requirement !== undefined && ids.length > 1) {
      ctx.addIssue({ code: "custom", path: ["requirement"], message: "Edit the wording of one chosen test at a time" });
    }
  })
  .transform(({ suggestionId, suggestionIds, requirement }) => ({
    suggestionIds: suggestionIds ?? [suggestionId!],
    ...(requirement !== undefined && { requirement }),
  }));
export type SelectSuggestionRequest = z.input<typeof SelectSuggestionRequestSchema>;
export type SelectSuggestion = z.output<typeof SelectSuggestionRequestSchema>;

/** A suggested test chosen with others (2026-12-13): stored on the run's request so the analysis can split them. */
export interface SelectedIdea {
  suggestionId: SuggestionId;
  title: string;
}

const ideaHeader = (n: number, count: number) => `Test ${n} of ${count}: `;

/**
 * Several chosen suggestions → the run's requirement: each test under a numbered heading with its title, in order.
 * `splitSelectedRequirement` reads it back (after the API and worker have masked credentials in it).
 */
export function composeSelectedRequirement(ideas: readonly { title: string; requirement: string }[]): string {
  return ideas
    .map((idea, i) => `${ideaHeader(i + 1, ideas.length)}${idea.title.replace(/\s+/g, " ").trim()}\n${idea.requirement.trim()}`)
    .join("\n\n");
}

/**
 * The text of each of `count` tests in a requirement written by `composeSelectedRequirement`, in order: each a
 * verbatim substring of `text` (the analysis quotes it). Null when the text does not have exactly that shape.
 */
export function splitSelectedRequirement(text: string, count: number): string[] | null {
  if (count < 2) return null;
  const starts: number[] = [];
  let from = 0;
  for (let n = 1; n <= count; n++) {
    const header = ideaHeader(n, count);
    const at = n === 1 ? (text.startsWith(header) ? 0 : -1) : text.indexOf(`\n${header}`, from);
    if (at < 0) return null;
    starts.push(n === 1 ? 0 : at + 1);
    from = at + 1;
  }
  if (text.indexOf(`\n${ideaHeader(count + 1, count)}`, from) >= 0) return null;
  const texts = starts.map((start, i) => {
    const end = i + 1 < starts.length ? starts[i + 1]! : text.length;
    const block = text.slice(start, end);
    const body = block.slice(block.indexOf("\n") + 1);
    return block.includes("\n") ? body.trim() : "";
  });
  return texts.every((t) => t.length > 0) ? texts : null;
}
