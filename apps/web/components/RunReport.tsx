"use client";

import { Button } from "@/components/ui/button";
import { discoveryOutcomeText } from "../lib/discovery";
import { CoveragePanel } from "./CoveragePanel";
import { FindingsPanel } from "./FindingsPanel";
import { Card } from "@/components/ui/card";
import type { CancelReason, TestReport, TestRunSummary } from "@platform/contracts";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { getReport, reportMarkdownPath } from "../lib/api";
import type { ArtifactInfo, StepInfo } from "../lib/progress-reducer";
import { ArtifactList } from "./ArtifactList";
import { Assumptions } from "./Assumptions";
import { CriteriaResults } from "./CriteriaResults";
import { Disclosure } from "./Disclosure";
import { FailureDiagnostics } from "./FailureDiagnostics";
import { GeneratedTestViewer } from "./GeneratedTestViewer";
import { Icon } from "./Icon";
import { AddToSuitePanel } from "./AddToSuitePanel";
import { RerunPanel } from "./RerunPanel";
import { ReportSummary } from "./ReportSummary";

interface Props {
  runId: string;
  /**
   * The run's artifacts and steps, from its event stream (`artifact.created`, `step.recorded`): the
   * report carries only ids, and there is no endpoint that lists a run's artifacts.
   */
  artifacts: readonly ArtifactInfo[];
  steps: readonly StepInfo[];
  cancelReason?: CancelReason | null;
  /** The run's model and reasoning, from its summary (null: a run created before model choice). */
  llm?: TestRunSummary["llm"];
  /** Shown with the error when the report can't be loaded (the outcome from the run summary / events). */
  fallback?: ReactNode;
  /** The run's secret names (from its summary): a rerun asks for them again. Absent: no rerun offered. */
  secretNames?: readonly string[];
  /** The run allowed destructive actions (from its summary): a rerun must confirm repeating them. */
  destructive?: boolean;
}

type State = { status: "loading" } | { status: "ready"; report: TestReport } | { status: "error"; message: string };

/**
 * The final report of a terminal run: full for COMPLETED, partial (`partial: true`) for ERRORED /
 * CANCELLED. Criterion-centric: summary → criteria (expandable) → diagnostics → generated test → all evidence.
 */
export function RunReport({ runId, artifacts, steps, cancelReason = null, llm = null, fallback, secretNames, destructive = false }: Props) {
  const [state, setState] = useState<State>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const artifactMap = useMemo(() => new Map(artifacts.map((a) => [a.artifactId, a])), [artifacts]);
  const stepMap = useMemo(() => new Map(steps.map((s) => [s.stepId, s])), [steps]);

  useEffect(() => {
    let live = true;
    setState({ status: "loading" });
    getReport(runId).then(
      (report) => live && setState({ status: "ready", report }),
      (err: unknown) => live && setState({ status: "error", message: err instanceof Error ? err.message : "Something went wrong." }),
    );
    return () => {
      live = false;
    };
  }, [runId, attempt]);

  if (state.status === "loading") {
    return (
      <p className="text-muted-foreground" role="status">
        Loading report…
      </p>
    );
  }
  if (state.status === "error") {
    return (
      <>
        <div role="alert" className="banner banner-error">
          <Icon name="warning" />
          <div>
            <p className="banner-title">The report couldn&apos;t be loaded</p>
            <p>{state.message}</p>
            <div className="actions flex flex-wrap items-center gap-2">
              <Button variant="outline" type="button" onClick={() => setAttempt((n) => n + 1)}>
                Try again
              </Button>
            </div>
          </div>
        </div>
        {fallback}
      </>
    );
  }

  const { report } = state;
  const general = report.diagnostics.filter((d) => d.criterionId === null);
  /** "Find test ideas" (2026-12-13): the suggested tests chosen for this run. */
  const chosen = report.selectedSuggestions ?? [];
  return (
    <>
      <ReportSummary report={report} cancelReason={cancelReason} llm={llm} />
      {chosen.length > 0 && (
        <Card as="section" aria-labelledby="selected-ideas-title">
          <h2 id="selected-ideas-title" className="text-sm font-semibold">
            {chosen.length === 1 ? "Selected idea" : `Selected ideas (${chosen.length})`}
          </h2>
          <ul className="grid list-disc gap-1 pl-5 text-sm text-muted-foreground">
            {chosen.map((idea) => (
              <li key={idea.id}>{idea.title}{idea.edited && " (edited)"}</li>
            ))}
          </ul>
          {chosen.length > 1 && <p className="text-sm text-muted-foreground">Each idea was tested as its own criterion.</p>}
        </Card>
      )}
      {report.discovery && (
        <Card as="section" aria-labelledby="discovery-report-title">
          <h2 id="discovery-report-title" className="text-sm font-semibold">Browser Use discovery</h2>
          <p className="text-sm text-muted-foreground">{discoveryOutcomeText(report.discovery, report.discovery.context)}</p>
          {report.discovery.selectedSuggestion && chosen.length === 0 && <p className="text-sm text-muted-foreground">
            Selected idea · {report.discovery.selectedSuggestion.title}{report.discovery.selectedSuggestion.edited && " (edited)"}.
            The results below reflect the reviewed criteria.
          </p>}
          {report.discovery.statistics && <p className="text-sm text-muted-foreground">
            {report.discovery.statistics.modelRequests} model calls · {(report.discovery.statistics.durationMs / 1000).toFixed(1)} s · {
              report.discovery.statistics.modelCostUsd === null ? "Model cost unavailable" : `$${report.discovery.statistics.modelCostUsd.toFixed(4)} model cost`
            }
          </p>}
        </Card>
      )}
      {report.discovery && <FindingsPanel runId={runId} />}
      {report.discovery && <CoveragePanel targetUrl={report.targetUrl} />}
      <Assumptions requirement={report.requirement} />
      <div className="actions flex flex-wrap items-center gap-2">
        <Button asChild variant="outline">
          <a href={reportMarkdownPath(runId)} download>
            <Icon name="download" />
            Download Markdown
          </a>
        </Button>
        <Button asChild variant="outline">
          <a href={`/runs/${encodeURIComponent(runId)}/print`} target="_blank" rel="noopener">
            <Icon name="print" />
            Print or save as PDF
          </a>
        </Button>
      </div>
      <CriteriaResults
        runId={runId}
        criteria={report.criteria}
        requirement={report.requirement}
        diagnostics={report.diagnostics}
        artifacts={artifactMap}
        steps={stepMap}
        partial={report.partial}
        onReview={report.lifecycle === "COMPLETED" ? (report) => setState({ status: "ready", report }) : undefined}
      />
      <Disclosure title={`All evidence (${artifacts.length})`} hint="Every screenshot, trace and video the run stored.">
        <ArtifactList runId={runId} artifactIds={artifacts.map((a) => a.artifactId)} artifacts={artifactMap} />
      </Disclosure>
      {general.length > 0 && (
        <Card as="section" aria-labelledby="diagnostics-title">
          <h2 id="diagnostics-title" className="card-title mb-3.5 text-sm font-semibold text-muted-foreground">
            Diagnostics
          </h2>
          <FailureDiagnostics findings={general} />
        </Card>
      )}
      {report.generatedTest && <Disclosure title="Saved test code" hint="View the reusable Playwright test and verification details."><GeneratedTestViewer test={report.generatedTest} playwright={report.playwright} requirement={report.requirement} /></Disclosure>}
      {secretNames && report.generatedTest && report.generatedTest.compiledCriteria.length > 0 && (
        <Disclosure title="Reuse this test" hint="Replay the saved test or add it to a suite.">
          <div className="flex min-w-0 flex-col gap-5">
            <RerunPanel
              runId={runId}
              secretNames={secretNames}
              compiledCount={report.generatedTest.compiledCriteria.length}
              destructive={destructive}
            />
            {secretNames.length === 0 && <AddToSuitePanel runId={runId} destructive={destructive} />}
          </div>
        </Disclosure>
      )}

    </>
  );
}
