import { NormalizedRequirementSchema, composeSelectedRequirement } from "@platform/contracts";
import { FakeTransport, LlmClient, type FakeReply } from "@platform/llm";
import { describe, expect, it } from "vitest";
import { compileRequirement } from "./compiler";
import { chosenIdeasOf, ideaIssues, onePerIdea } from "./ideas";
import { CompilerOutputSchema, type CompilerOutput } from "./model-output";
import { reviseCriterion } from "./revise";

const SEARCH = { suggestionId: "S-2", title: "Search for a product", requirement: "Searching for iPhone lists iPhone 17 Pro in the results." };
const CART = { suggestionId: "S-5", title: "Add to cart", requirement: "Adding iPhone 17 Pro to the cart shows it in the cart." };
const TEXT = composeSelectedRequirement([SEARCH, CART]);
const IDEAS = chosenIdeasOf({ requirement: TEXT, selectedIdeas: [SEARCH, CART].map(({ suggestionId, title }) => ({ suggestionId, title })) })!;

const searchCriterion = (idea: number | null = 1) => ({
  sourceText: "Searching for iPhone lists iPhone 17 Pro in the results.",
  statement: "The search results list iPhone 17 Pro",
  expectedOutcome: { kind: "collection_contains", collection: { key: "resultNames", checkpoint: "results_page" }, item: "iPhone 17 Pro", match: "contains" },
  preconditions: [],
  ambiguity: null,
  ...(idea === null ? {} : { idea }),
});
const cartCriterion = (idea: number | null = 2) => ({
  sourceText: "Adding iPhone 17 Pro to the cart shows it in the cart.",
  statement: "The cart lists iPhone 17 Pro",
  expectedOutcome: { kind: "collection_contains", collection: { key: "cartItems", checkpoint: "cart_page" }, item: "iPhone 17 Pro", match: "contains" },
  preconditions: [],
  ambiguity: null,
  ...(idea === null ? {} : { idea }),
});
const facts = [
  { key: "resultNames", checkpoint: "results_page", description: "Names of the products in the results", valueType: "string_list" },
  { key: "cartItems", checkpoint: "cart_page", description: "Names of the items in the cart", valueType: "string_list" },
];
const answer = (criteria: object[]) => ({ title: "Search and cart", criteria, facts });

function setup(...replies: FakeReply[]) {
  const transport = new FakeTransport().enqueue(...replies);
  const llm = new LlmClient({ transport, model: "claude-sonnet-5", sleep: async () => {} });
  return { transport, llm };
}

const input = { runId: "run_1", originalText: TEXT, testData: {}, secretNames: [], signal: new AbortController().signal, deadlineAt: null, redact: (v: unknown) => v, ideas: IDEAS };

describe("the tests a run's requirement holds (chosenIdeasOf)", () => {
  it("pairs each chosen suggestion with its own text, a verbatim part of the requirement", () => {
    expect(IDEAS).toEqual([
      { suggestionId: "S-2", title: SEARCH.title, text: SEARCH.requirement },
      { suggestionId: "S-5", title: CART.title, text: CART.requirement },
    ]);
  });

  it("is null for one chosen suggestion, none, or a text that lost its shape", () => {
    expect(chosenIdeasOf({ requirement: SEARCH.requirement })).toBeNull();
    expect(chosenIdeasOf({ requirement: SEARCH.requirement, selectedIdeas: [{ suggestionId: "S-2", title: SEARCH.title }] })).toBeNull();
    expect(chosenIdeasOf({ requirement: "Something else entirely.", selectedIdeas: IDEAS })).toBeNull();
  });
});

describe("one criterion per chosen test", () => {
  const out = (criteria: object[]): CompilerOutput => CompilerOutputSchema.parse(answer(criteria));

  it("asks for a correction when a test has none, one has two, or a criterion names no test or quotes another test", () => {
    expect(ideaIssues(out([searchCriterion(1), cartCriterion(2)]), IDEAS)).toEqual([]);
    expect(ideaIssues(out([searchCriterion(1)]), IDEAS)).toEqual(["ideas.2: test 2 has no criterion; return exactly one for it"]);
    expect(ideaIssues(out([searchCriterion(1), searchCriterion(1), cartCriterion(2)]), IDEAS)).toEqual([
      "criteria.1.idea: test 1 already has a criterion; return exactly one criterion per test",
    ]);
    expect(ideaIssues(out([searchCriterion(null), cartCriterion(2)]), IDEAS)[0]).toMatch(/^criteria\.0\.idea: name the test/);
    expect(ideaIssues(out([{ ...searchCriterion(2) }, { ...cartCriterion(1) }]), IDEAS)).toEqual([
      "criteria.0.sourceText: copy it from test 2's own text, not from another test or its heading",
      "criteria.1.sourceText: copy it from test 1's own text, not from another test or its heading",
    ]);
  });

  it("orders them by test; a test with none is judged as a whole, an extra one is left out", () => {
    const { output, notes } = onePerIdea(out([cartCriterion(2), cartCriterion(2)]), IDEAS);
    expect(output.criteria.map((c) => c.idea)).toEqual([1, 2]);
    expect(output.criteria[0]).toMatchObject({ sourceText: SEARCH.requirement, expectedOutcome: { kind: "semantic" } });
    expect(output.facts.map((f) => f.key)).toEqual(["resultNames", "cartItems"]); // only facts a left-out criterion alone read go
    expect(notes).toEqual([
      expect.stringMatching(/^Left out: The cart lists iPhone 17 Pro \(each chosen test is one check\)/),
      expect.stringMatching(/^Test 1 \(Search for a product\) could not be split into a check/),
    ]);
  });
});

describe("compiling several chosen tests", () => {
  it("returns one criterion per test, in order, each naming its suggestion", async () => {
    const { llm, transport } = setup({ json: answer([cartCriterion(2), searchCriterion(1)]) });
    const draft = await compileRequirement(llm, input);

    expect(draft.criteria.map((c) => [c.id, c.suggestion])).toEqual([
      ["AC-1", { id: "S-2", title: SEARCH.title }],
      ["AC-2", { id: "S-5", title: CART.title }],
    ]);
    expect(draft.criteria[0]!.statement).toBe("The search results list iPhone 17 Pro");
    expect(NormalizedRequirementSchema.parse({ ...draft, runId: "run_1", revision: 1, confirmedAt: null }).criteria).toHaveLength(2);
    const prompt = JSON.stringify(transport.requests[0]!.messages);
    expect(prompt).toContain("The requirement is 2 separate tests the user chose");
    expect(prompt).toContain("1. Search for a product");
  });

  it("asks once for the missing test, then uses the corrected answer", async () => {
    const { llm, transport } = setup({ json: answer([searchCriterion(1)]) }, { json: answer([searchCriterion(1), cartCriterion(2)]) });
    const draft = await compileRequirement(llm, input);
    expect(transport.requests).toHaveLength(2);
    expect(JSON.stringify(transport.requests[1]!.messages.at(-1))).toContain("test 2 has no criterion");
    expect(draft.criteria.map((c) => c.suggestion?.id)).toEqual(["S-2", "S-5"]);
  });

  it("leaves out what the analysis adds on its own, and judges a test still missing after the correction as a whole", async () => {
    const inferred = { ...cartCriterion(2), origin: "inferred", rationale: "A tester checks the cart too." };
    const { llm } = setup({ json: answer([searchCriterion(1), inferred]) }, { json: answer([searchCriterion(1), inferred]) });
    const draft = await compileRequirement(llm, input);
    expect(draft.criteria).toHaveLength(2);
    expect(draft.criteria[1]).toMatchObject({
      suggestion: { id: "S-5" },
      sourceText: CART.requirement,
      expectedOutcome: { kind: "semantic", description: CART.requirement },
    });
    expect(draft.criteria.some((c) => c.origin === "inferred")).toBe(false);
    expect(draft.intent?.notes).toEqual(expect.arrayContaining([expect.stringMatching(/several tests were chosen/), expect.stringMatching(/^Test 2 \(Add to cart\)/)]));
  });

  it("a rewrite of one criterion in review keeps the suggestion it checks", async () => {
    const { llm: compileLlm } = setup({ json: answer([searchCriterion(1), cartCriterion(2)]) });
    const draft = await compileRequirement(compileLlm, input);
    const requirement = NormalizedRequirementSchema.parse({ ...draft, runId: "run_1", revision: 1, confirmedAt: null });
    const rewritten = { ...cartCriterion(null), statement: "The cart lists one item", expectedOutcome: { kind: "semantic", description: "The cart lists exactly one item" } };
    const { llm } = setup({ json: { criteria: [rewritten], facts: [] } });
    const revised = await reviseCriterion(llm, {
      requirement, criterionId: "AC-2", instruction: "check the cart has one item", testData: {}, secretNames: [], runId: "run_1",
      signal: new AbortController().signal, redact: (v: unknown) => v,
    });
    expect(revised.criteria[1]!.suggestion).toEqual({ id: "S-5", title: CART.title });
  });
});
