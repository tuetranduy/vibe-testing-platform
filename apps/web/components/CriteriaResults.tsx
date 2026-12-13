"use client";

import { Button } from "@/components/ui/button";
import { ADDED_BY_PLATFORM, isInferred, type AcceptanceCriterion, type CriterionResult, type NormalizedRequirement, type TestReport } from "@platform/contracts";
import { useState } from "react";
import { reviewResult } from "../lib/api";
import type { ArtifactInfo, StepInfo } from "../lib/progress-reducer";
import { CriterionDetail } from "./CriterionDetail";
import { Icon } from "./Icon";
import { AI_JUDGMENT_TEXT, CRITERION_STATUS_UI, VERDICT_SOURCE_TEXT, disagreementText, reasonText, unconfirmedWhy } from "./report-format";
import { CriterionStatusBadge } from "./StatusBadge";

interface Props {
  runId: string;
  criteria: readonly CriterionResult[];
  requirement: NormalizedRequirement | null;
  diagnostics: TestReport["diagnostics"];
  artifacts: ReadonlyMap<string, ArtifactInfo>;
  steps: ReadonlyMap<string, StepInfo>;
  /** A partial report: say the run stopped when there are no results. */
  partial?: boolean;
  onReview?: (report: TestReport) => void;
}

/** The criterion-centric results: one row per criterion, each expandable into its evidence. */
export function CriteriaResults({ runId, criteria, requirement, diagnostics, artifacts, steps, partial = false, onReview }: Props) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const byId = new Map((requirement?.criteria ?? []).map((c) => [c.id, c]));
  const toggle = (id: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <section className="results-section" aria-labelledby="criteria-title">
      <div className="flex flex-col gap-1.5 [&>.text-muted-foreground]:max-w-[68ch]">
        <h2 id="criteria-title" className="font-heading text-2xl leading-[1.2] font-semibold tracking-[-0.015em]">
          Results by criterion
        </h2>
        {criteria.length > 0 && <p className="text-muted-foreground">Open a criterion for its expected and actual values, steps and evidence.</p>}
      </div>
      {criteria.length === 0 ? (
        <p className="card text-muted-foreground">No criterion results were recorded{partial ? " before the run stopped" : ""}.</p>
      ) : (
        <ul className="results">
          {criteria.map((r) => (
            <CriterionRow
              key={r.criterionId}
              runId={runId}
              result={r}
              onReview={onReview}
              criterion={byId.get(r.criterionId) ?? null}
              expanded={open.has(r.criterionId)}
              onToggle={() => toggle(r.criterionId)}
              diagnostics={diagnostics}
              artifacts={artifacts}
              steps={steps}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

interface RowProps {
  runId: string;
  result: CriterionResult;
  criterion: AcceptanceCriterion | null;
  expanded: boolean;
  onToggle(): void;
  onReview?: (report: TestReport) => void;
  diagnostics: TestReport["diagnostics"];
  artifacts: ReadonlyMap<string, ArtifactInfo>;
  steps: ReadonlyMap<string, StepInfo>;
}

function CriterionRow({ runId, result: r, criterion, expanded, onToggle, diagnostics, artifacts, steps, onReview }: RowProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const decide = async (status: "PASS" | "FAIL") => {
    setPending(true);
    setError(null);
    try {
      onReview?.(await reviewResult(runId, r.criterionId, status));
    } catch (err) {
      setError(err instanceof Error ? err.message : "The review could not be saved.");
    } finally {
      setPending(false);
    }
  };
  const toggleId = `criterion-${r.criterionId}-toggle`;
  const detailId = `criterion-${r.criterionId}-detail`;
  const decided = r.status === "PASS" || r.status === "FAIL";

  return (
    <li className={`result result-${CRITERION_STATUS_UI[r.status].tone}${expanded ? " result-open" : ""}`}>
      <div className="result-row">
        <span className="result-status">
          <CriterionStatusBadge status={r.status} />
        </span>
        <div className="result-main">
          <h3 className="result-heading">
            <Button variant="plain"
              type="button"
              id={toggleId}
              className="result-toggle"
              aria-expanded={expanded}
              aria-controls={expanded ? detailId : undefined}
              onClick={onToggle}
            >
              <span className="result-id">{r.criterionId}</span>{" "}
              <span className="result-statement">{criterion?.statement ?? `Criterion ${r.criterionId}`}</span>
              <Icon name="chevron" className="result-chevron" />
            </Button>
          </h3>

          <p className="result-meta">
            {!r.critical && (
              <span className="mr-2 inline-flex items-center rounded-full border border-input px-2 py-px text-xs font-[560] text-muted-foreground" title="A non-critical criterion is reported but never changes the verdict">
                Non-critical
              </span>
            )}
            {criterion?.suggestion && (
              <span className="mr-2 inline-flex items-center rounded-full border border-input px-2 py-px text-xs font-[560] text-muted-foreground" title="The suggested test this criterion checks">
                Idea · {criterion.suggestion.title}
              </span>
            )}
            {criterion && isInferred(criterion) && (
              <span className="mr-2 inline-flex items-center rounded-full border border-input px-2 py-px text-xs font-[560] text-muted-foreground ml-[0.35rem]" title={criterion.rationale ?? undefined}>
                {ADDED_BY_PLATFORM}
              </span>
            )}
            {decided && r.verdictSource ? (
              <>
                <span className={`confirmation confirmation-${r.verdictSource === "PLAYWRIGHT_RERUN" ? "yes" : r.verdictSource === "AI_JUDGMENT" ? "ai" : "no"}`}>
                  {r.verdictSource === "PLAYWRIGHT_RERUN" && <Icon name="shield" />}
                  {r.verdictSource === "AI_JUDGMENT" && <Icon name="note" />}
                  {VERDICT_SOURCE_TEXT[r.verdictSource]}
                </span>
                {r.verdictSource === "EXPLORATION_ONLY" && <span className="result-sub">{unconfirmedWhy(r.rerunOutcome)}</span>}
                {r.verdictSource === "AI_JUDGMENT" && <span className="result-sub">{AI_JUDGMENT_TEXT}</span>}
              </>
            ) : (
              <span className="result-reason">{reasonText(r.reason)}</span>
            )}
            {r.reason === "DISCOVERY_RERUN_DISAGREE" && <span className="result-sub">{disagreementText(r.provisional.status, r.rerunOutcome)}</span>}
          </p>
        </div>
      </div>

      {r.review && <p className="hint text-[0.8125rem] text-(--text-subtle) [&_.icon]:mr-0.5">Automated result: Inconclusive — {reasonText(r.review.originalReason)}. Reviewed {new Date(r.review.reviewedAt).toLocaleString()}.</p>}
      {r.status === "INCONCLUSIVE" && onReview && (
        <div className="actions flex flex-wrap items-center gap-2" aria-label={`Review ${r.criterionId}`}>
          <Button variant="outline" type="button" disabled={pending} onClick={() => decide("PASS")}>Mark as pass</Button>
          <Button variant="destructive" type="button" disabled={pending} onClick={() => decide("FAIL")}>Mark as fail</Button>
          {pending && <span role="status">Saving review…</span>}
          {error && <p role="alert">{error}</p>}
        </div>
      )}
      {r.aiNote && (
        <div role="note" aria-label={r.verdictSource === "AI_JUDGMENT" ? "AI reasoning" : "AI note"} className="ai-note">
          <p className="ai-note-title">
            <Icon name="note" /> {r.verdictSource === "AI_JUDGMENT" ? "AI reasoning" : "AI note"}
          </p>
          <p>{r.aiNote}</p>
          <p className="hint text-[0.8125rem] text-(--text-subtle) [&_.icon]:mr-0.5">
            {r.verdictSource === "AI_JUDGMENT"
              ? "Why the AI judged the actual result this way. Check the screenshot it was judged on."
              : "The AI model's opinion. It never sets the status."}
          </p>
        </div>
      )}

      {expanded && (
        <CriterionDetail
          id={detailId}
          labelledBy={toggleId}
          runId={runId}
          result={r}
          criterion={criterion}
          diagnostics={diagnostics}
          artifacts={artifacts}
          steps={steps}
        />
      )}
    </li>
  );
}
