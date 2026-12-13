import {
  STATUS_REASON_TEXT,
  assumptionsOf,
  isInferred,
  qualifiedPassLabel,
  type CriterionResult,
  type RunVerdict,
  type TestReport,
} from "@platform/contracts";

/**
 * The report as a Markdown document (V1.1 F6, `GET /v1/test-runs/:runId/report.md`). Pure. Everything the
 * report holds that a reader needs: the verdict, the summary, every criterion (status, weight, how it was
 * confirmed, expected / actual, reason), diagnostics, the generated test's source and the model usage.
 *
 * Text from the run (requirement, statements, page values, diagnostics) is escaped so it cannot become
 * Markdown structure — no headings, links, images or HTML — and the source sits in a fence longer than any
 * backtick run inside it.
 */

const VERDICT: Record<RunVerdict, string> = { PASSED: "Passed", FAILED: "Failed", BLOCKED: "Blocked", INCONCLUSIVE: "Inconclusive" };
const STATUS: Record<CriterionResult["status"], string> = { PASS: "PASS", FAIL: "FAIL", BLOCKED: "BLOCKED", INCONCLUSIVE: "INCONCLUSIVE" };

/**
 * One line of plain text that cannot become Markdown structure: inline markers (emphasis, code, links,
 * images, HTML, tables, strikethrough) are escaped everywhere; block markers (a heading, list item, quote or
 * numbered item) only at the start, where they act.
 */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/\r?\n|\r/g, " ")
    .trim()
    .replace(/[\\`*_{}[\]<>|~]/g, (c) => `\\${c}`)
    .replace(/^([#+\-=>])/, "\\$1")
    .replace(/^(\d+)([.)])/, "$1\\$2");
}

/** A fenced block that no content can close early. */
export function fenced(content: string, info = ""): string {
  const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${content.replace(/\n$/, "")}\n${fence}`;
}

const when = (iso: string | null) =>
  iso
    ? iso
        .replace("T", " ")
        .replace(/\.\d+Z$/, " UTC")
        .replace(/Z$/, " UTC")
    : "—";

function duration(ms: number | null): string {
  if (ms === null) return "—";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function confirmation(c: CriterionResult): string {
  if (c.verdictSource === "USER_REVIEW") return `Reviewed by user on ${c.review?.reviewedAt ?? "an unknown date"}; automated result: INCONCLUSIVE (${c.review?.originalReason ?? "no reason recorded"})`;
  if (c.verdictSource === "PLAYWRIGHT_RERUN") return "Confirmed by the Playwright rerun";
  if (c.verdictSource === "EXPLORATION_ONLY") return "Not confirmed by a rerun: read from the page while exploring";
  if (c.verdictSource === "AI_JUDGMENT") return "Judged by AI from what the page showed while exploring: the criterion is unclear, so the actual result was judged against it";
  return c.reason ? STATUS_REASON_TEXT[c.reason] : "No reason was recorded";
}

export function renderReportMarkdown(report: TestReport): string {
  const out: string[] = [];
  const statementOf = new Map((report.requirement?.criteria ?? []).map((c) => [c.id, c.statement]));
  const addedIds = new Set((report.requirement?.criteria ?? []).filter(isInferred).map((c) => c.id));
  const ideaOf = new Map((report.requirement?.criteria ?? []).flatMap((c) => (c.suggestion ? [[c.id, c.suggestion] as const] : [])));
  const chosen = report.selectedSuggestions ?? [];
  const push = (...lines: string[]) => out.push(...lines);

  push("# Test report", "");
  push(`- **Website:** ${escapeMarkdown(report.targetUrl)}`);
  push(`- **Run:** ${escapeMarkdown(report.runId)}${report.rerunOf ? ` (rerun of ${escapeMarkdown(report.rerunOf)})` : ""}`);
  const verdict = report.verdict ? (qualifiedPassLabel(report) ?? VERDICT[report.verdict]) : null;
  push(`- **Result:** ${verdict ?? `${escapeMarkdown(report.lifecycle)} (no verdict)`}`);
  push(
    `- **Started:** ${when(report.startedAt)} · **Finished:** ${when(report.finishedAt)} · **Duration:** ${duration(report.durationMs)}`,
  );
  if (report.partial) push("- **Partial report:** the run stopped before it finished; results are what was recorded.");
  if (report.error) push(`- **Error:** ${escapeMarkdown(report.error.category)} — ${escapeMarkdown(report.error.message)}`);
  push("");

  if (report.discovery) {
    const { acceptedCount, candidateCount, fallbackUsed, status, reason } = report.discovery;
    push("## Browser Use discovery", "");
    const outcome = `Browser Use outcome: ${escapeMarkdown(status)}${reason ? `, ${escapeMarkdown(reason)}` : ""}`;
    push(report.discovery.context === "requirement"
      ? fallbackUsed
        ? `The requirement was analyzed without Browser Use (${outcome}).`
        : `${acceptedCount} of ${candidateCount} observed routes were used for this requirement. Checks they suggested were reviewed and start non-critical.`
      : fallbackUsed
        ? `The standard survey supplied the test ideas (${outcome}).`
        : `${acceptedCount} of ${candidateCount} candidate ideas were offered for review. They are hypotheses until the selected test runs.`, "");
    const selected = report.discovery.selectedSuggestion;
    // The chosen ideas have their own section when the report lists them.
    if (selected && chosen.length === 0) push(`Selected idea · ${escapeMarkdown(selected.title)}${selected.edited ? " (edited)" : ""}`, "");
  }

  // "Find test ideas" (2026-12-13): which suggested tests the user chose for this run.
  if (chosen.length > 0) {
    push(chosen.length === 1 ? "## Selected idea" : `## Selected ideas (${chosen.length})`, "");
    for (const idea of chosen) push(`- ${escapeMarkdown(idea.title)}${idea.edited ? " (edited)" : ""}`);
    push("");
  }

  if (report.requirement) {
    push("## Requirement", "");
    for (const line of report.requirement.originalText.split(/\r?\n/).filter((l) => l.trim())) push(`> ${escapeMarkdown(line)}`);
    push("");
    if (report.requirement.intent) push(`**What was understood:** ${escapeMarkdown(report.requirement.intent.goal)}`, "");
  }

  // What the analysis added or assumed on its own (2026-11-11): the reader must know which checks are not their words.
  const assumptions = assumptionsOf(report.requirement);
  if (assumptions.length > 0) {
    const label = { added: " (added by the platform)", assumed: " (assumed)", note: "" } as const;
    push("## Assumptions", "");
    for (const a of assumptions) {
      push(`- ${a.criterionId ? `${escapeMarkdown(a.criterionId)}${label[a.kind]}: ` : ""}${escapeMarkdown(a.text)}`);
    }
    push("");
  }

  const s = report.summary;
  push("## Summary", "");
  push("| Criteria | Passed | Failed | Blocked | Inconclusive | Confirmed by rerun |", "|---|---|---|---|---|---|");
  push(`| ${s.totalCriteria} | ${s.passed} | ${s.failed} | ${s.blocked} | ${s.inconclusive} | ${s.confirmedByRerun} |`, "");
  if (s.nonCritical.total > 0) {
    push(
      `${s.nonCritical.total} non-critical ${s.nonCritical.total === 1 ? "criterion" : "criteria"} (${s.nonCritical.notPassed} did not pass): reported, but the verdict ignores them.`,
      "",
    );
  }

  push("## Criteria", "");
  if (report.criteria.length === 0) push("No criterion results were recorded.", "");
  for (const c of report.criteria) {
    const statement = statementOf.get(c.criterionId) ?? `Criterion ${c.criterionId}`;
    push(`### ${escapeMarkdown(c.criterionId)} — ${STATUS[c.status]}${c.critical ? "" : " (non-critical)"}${addedIds.has(c.criterionId) ? " (added by the platform)" : ""}`, "");
    push(escapeMarkdown(statement), "");
    const idea = ideaOf.get(c.criterionId);
    if (idea) push(`- **Idea:** ${escapeMarkdown(idea.title)}`);
    push(`- **How it was decided:** ${escapeMarkdown(confirmation(c))}`);
    push(`- **Expected:** ${escapeMarkdown(c.expected)}`);
    push(`- **Actual:** ${c.actual ? escapeMarkdown(c.actual) : "—"}`);
    if (c.aiNote) push(`- **${c.verdictSource === "AI_JUDGMENT" ? "AI reasoning" : "AI note (never a status)"}:** ${escapeMarkdown(c.aiNote)}`);
    if (c.evidenceArtifactIds.length > 0) push(`- **Evidence:** ${c.evidenceArtifactIds.map(escapeMarkdown).join(", ")}`);
    push("");
  }

  if (report.diagnostics.length > 0) {
    push("## Diagnostics", "");
    for (const d of report.diagnostics)
      push(`- ${d.criterionId ? `**${escapeMarkdown(d.criterionId)}:** ` : ""}${escapeMarkdown(d.summary)}`);
    push("");
  }

  if (report.generatedTest) {
    const t = report.generatedTest;
    push("## Generated Playwright test", "");
    if (report.playwright) push(`Rerun: ${escapeMarkdown(report.playwright.status)} in ${duration(report.playwright.durationMs)}.`, "");
    for (const n of t.notCompiled) push(`- Not compiled: ${escapeMarkdown(n.criterionId)} — ${escapeMarkdown(n.reason)}`);
    if (t.notCompiled.length > 0) push("");
    push(fenced(t.source, "ts"), "");
  }

  const u = report.usage;
  push("## Model usage", "");
  push(
    `${u.llmCalls} model calls · ${u.inputTokens} input and ${u.outputTokens} output tokens · estimated cost $${u.estimatedCostUsd.toFixed(4)}`,
    "",
  );
  return `${out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}
