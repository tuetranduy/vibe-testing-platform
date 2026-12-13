/**
 * "Find test ideas" with several ideas chosen together (2026-12-13): the run's requirement is their texts, a numbered
 * test each (composeSelectedRequirement), and the analysis turns each test into exactly one criterion that names it.
 * Deterministic like intent.ts: the model says which test a criterion checks (`idea`), and nothing here trusts it
 * further than that. A test the model could not turn into a check is judged as a whole, as a requirement is.
 */
import { factRefsOf, isInferred, splitSelectedRequirement, type StoredTestRunRequest } from "@platform/contracts";
import { LEFT_OUT, wholeRequirementFallback, type Reduced } from "./intent";
import type { CompilerOutput } from "./model-output";

/** A chosen suggestion as the analysis sees it: its id and title, and its text as the requirement quotes it. */
export interface ChosenIdea {
  suggestionId: string;
  title: string;
  /** A verbatim substring of the run's requirement. */
  text: string;
}

type Criterion = CompilerOutput["criteria"][number];

/** The tests a run's requirement holds, in order; null unless several were chosen and the text still has their shape. */
export function chosenIdeasOf(request: Pick<StoredTestRunRequest, "requirement" | "selectedIdeas">): ChosenIdea[] | null {
  const selected = request.selectedIdeas ?? [];
  if (selected.length < 2) return null;
  const texts = splitSelectedRequirement(request.requirement, selected.length);
  if (!texts) return null;
  return selected.map((idea, i) => ({ suggestionId: idea.suggestionId, title: idea.title, text: texts[i]! }));
}

/** The test a criterion names (1-based), or undefined when it names none the prompt listed. */
const ideaOf = (c: Criterion, count: number): number | undefined =>
  typeof c.idea === "number" && Number.isInteger(c.idea) && c.idea >= 1 && c.idea <= count ? c.idea : undefined;

/**
 * The correction round's issues: every criterion names one test and quotes that test's own text, and every test has
 * exactly one criterion. Issues on a criterion are `criteria.<i>.…`; a test with none is `ideas.<n>`.
 */
export function ideaIssues(output: CompilerOutput, ideas: readonly ChosenIdea[]): string[] {
  const issues: string[] = [];
  const seen = new Set<number>();
  output.criteria.forEach((c, i) => {
    const idea = ideaOf(c, ideas.length);
    if (idea === undefined) {
      issues.push(`criteria.${i}.idea: name the test this criterion checks, a number from 1 to ${ideas.length}`);
    } else if (seen.has(idea)) {
      issues.push(`criteria.${i}.idea: test ${idea} already has a criterion; return exactly one criterion per test`);
    } else {
      seen.add(idea);
      if (!ideas[idea - 1]!.text.includes(c.sourceText)) {
        issues.push(`criteria.${i}.sourceText: copy it from test ${idea}'s own text, not from another test or its heading`);
      }
    }
  });
  ideas.forEach((_idea, k) => {
    if (!seen.has(k + 1)) issues.push(`ideas.${k + 1}: test ${k + 1} has no criterion; return exactly one for it`);
  });
  return issues;
}

/** One test judged as a whole from what the pages show, when no check could be made of it. */
export function ideaFallback(idea: ChosenIdea, number: number): Criterion {
  return { ...wholeRequirementFallback(idea.text).criteria[0]!, idea: number };
}

/** Several tests were chosen: each is one check, so what the analysis adds on its own is left out. */
export function statedOnly(output: CompilerOutput): Reduced {
  const inferred = output.criteria.filter(isInferred);
  if (inferred.length === 0) return { output, notes: [] };
  return {
    output: rebuild(output, output.criteria.filter((c) => !isInferred(c)), output.criteria.map((c, i) => (isInferred(c) ? -1 : i))),
    notes: inferred.map((c) => LEFT_OUT(c.statement, "several tests were chosen: each is one check")),
  };
}

/**
 * Exactly one criterion per test, in the tests' order: the first that names each test is kept, any other is left
 * out, and a test none names is judged as a whole (ideaFallback). On an answer without issues this only orders it.
 */
export function onePerIdea(output: CompilerOutput, ideas: readonly ChosenIdea[]): Reduced {
  const picked = new Map<number, number>();
  output.criteria.forEach((c, i) => {
    const idea = ideaOf(c, ideas.length);
    if (idea !== undefined && !picked.has(idea)) picked.set(idea, i);
  });
  const notes: string[] = [];
  output.criteria.forEach((c, i) => {
    const idea = ideaOf(c, ideas.length);
    if (idea === undefined || picked.get(idea) !== i) notes.push(LEFT_OUT(c.statement, "each chosen test is one check"));
  });
  const from = ideas.map((_idea, k) => picked.get(k + 1) ?? -1);
  const criteria = ideas.map((idea, k) => {
    const at = picked.get(k + 1);
    if (at !== undefined) return { ...output.criteria[at]!, idea: k + 1 };
    notes.push(wholeNote(idea, k + 1));
    return ideaFallback(idea, k + 1);
  });
  return { output: rebuild(output, criteria, from), notes };
}

/** The criteria at `positions` (one per test, in order) replaced by their tests judged as a whole. */
export function replaceWithFallback(output: CompilerOutput, ideas: readonly ChosenIdea[], positions: ReadonlySet<number>): Reduced {
  const notes: string[] = [];
  const criteria = output.criteria.map((c, k) => {
    if (!positions.has(k)) return c;
    notes.push(wholeNote(ideas[k]!, k + 1));
    return ideaFallback(ideas[k]!, k + 1);
  });
  return { output: rebuild(output, criteria, output.criteria.map((_c, k) => (positions.has(k) ? -1 : k))), notes };
}

const wholeNote = (idea: ChosenIdea, number: number): string =>
  `Test ${number} (${idea.title}) could not be split into a check; it is judged as a whole from what the pages show`.slice(0, 300);

/**
 * The output with `criteria`, where `from[j]` is the index criterion j had before (-1: new). Site checks follow their
 * criterion; facts only removed criteria read are removed (a fact no outcome reads may anchor a URL check).
 */
function rebuild(output: CompilerOutput, criteria: Criterion[], from: readonly number[]): CompilerOutput {
  const refsOf = (cs: readonly Criterion[]) => new Set(cs.flatMap((c) => factRefsOf(c.expectedOutcome).map(({ ref }) => `${ref.key}@${ref.checkpoint}`)));
  const keptIndexes = new Set(from.filter((i) => i >= 0));
  const removed = refsOf(output.criteria.filter((_c, i) => !keptIndexes.has(i)));
  const used = refsOf(criteria);
  const position = new Map<number, number>();
  from.forEach((i, j) => {
    if (i >= 0) position.set(i + 1, j + 1);
  });
  return {
    ...output,
    criteria,
    facts: output.facts.filter((f) => {
      const k = `${f.key}@${f.checkpoint}`;
      return !removed.has(k) || used.has(k);
    }),
    siteChecks: output.siteChecks.flatMap((s) => {
      const at = position.get(s.criterion);
      return at === undefined ? [] : [{ ...s, criterion: at }];
    }),
  };
}
