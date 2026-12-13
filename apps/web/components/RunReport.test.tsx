import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ArtifactInfo } from "../lib/progress-reducer";
import { json, reportFixture, resultFixture } from "../test/fixtures";
import { RunReport } from "./RunReport";

const REPORT = "/api/v1/test-runs/run_1/report";

function reportFetch(handler: () => Response) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === REPORT) return handler();
    if (String(input).includes("/artifacts/")) return json(200, { url: "https://s3.test/x.png", expiresAt: "2099-01-01T00:00:00.000Z" });
    throw new Error(`unexpected request ${String(input)}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const renderReport = (artifacts: ArtifactInfo[] = []) =>
  render(<RunReport runId="run_1" artifacts={artifacts} steps={[]} fallback={<p>Fallback outcome</p>} />);

const card = (name: RegExp) => screen.getByRole("group", { name });

describe("RunReport", () => {
  it("summarizes a completed run: verdict, counts, rerun confirmations, duration and cost", async () => {
    reportFetch(() => json(200, reportFixture()));
    renderReport();
    const verdict = await screen.findByRole("heading", { name: /verdict: failed/i });
    expect(verdict).toBeInTheDocument();
    expect(screen.queryByText(/partial report/i)).not.toBeInTheDocument();

    const counts = card(/criteria/i);
    expect(counts).toHaveTextContent("5");
    expect(within(counts).getByText(/1 passed/i)).toBeInTheDocument();
    expect(within(counts).getByText(/1 failed/i)).toBeInTheDocument();
    expect(within(counts).getByText(/1 blocked/i)).toBeInTheDocument();
    expect(within(counts).getByText(/2 inconclusive/i)).toBeInTheDocument();
    expect(card(/confirmed by rerun/i)).toHaveTextContent(/1 of 2/); // of the PASS / FAIL results
    expect(card(/duration/i)).toHaveTextContent("1m 35s");
    const cost = card(/estimated model cost/i);
    expect(cost).toHaveTextContent("$0.042");
    expect(cost).toHaveTextContent(/12 model calls/);

    expect(screen.getByRole("heading", { name: /^results by criterion$/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^AC-1\b/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /generated playwright test/i })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Saved test code" }));
    expect(screen.getByRole("heading", { name: /generated playwright test/i })).toBeInTheDocument();
    // Report-level diagnostics (not tied to a criterion).
    expect(screen.getByText("The site loaded slowly on the first visit.")).toBeInTheDocument();
  });

  it("lists the ideas chosen for the run, and tags each result with its idea (2026-12-13)", async () => {
    const base = reportFixture();
    const requirement = {
      ...base.requirement!,
      criteria: base.requirement!.criteria.map((c, i) => ({ ...c, suggestion: { id: `S-${i + 1}`, title: `Idea number ${i + 1}` } })),
    };
    reportFetch(() => json(200, {
      ...base,
      requirement,
      selectedSuggestions: [{ id: "S-1", title: "Idea number 1", edited: false }, { id: "S-2", title: "Idea number 2", edited: false }],
    }));
    renderReport();
    const section = await screen.findByRole("region", { name: "Selected ideas (2)" });
    expect(within(section).getAllByRole("listitem").map((li) => li.textContent)).toEqual(["Idea number 1", "Idea number 2"]);
    expect(within(section).getByText("Each idea was tested as its own criterion.")).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /^AC-1\b/ }).closest("li")!;
    expect(within(row).getByText("Idea · Idea number 1")).toBeInTheDocument();
  });

  it("tags non-critical results and says the verdict ignores the ones that did not pass (V1.1)", async () => {
    const base = reportFixture();
    const criteria = base.criteria.map((c) => (c.criterionId === "AC-2" ? { ...c, critical: false } : c));
    reportFetch(() => json(200, { ...base, criteria, summary: { ...base.summary, nonCritical: { total: 1, notPassed: 1 } } }));
    renderReport();
    expect(await screen.findByText("1 non-critical criterion did not pass; the verdict ignores it.")).toBeInTheDocument();
    const row = screen.getByRole("button", { name: /^AC-2\b/ }).closest("li")!;
    expect(within(row).getByText("Non-critical")).toBeInTheDocument();
    expect(screen.getAllByText("Non-critical")).toHaveLength(1);
  });

  it("links the Markdown download and the printable report (V1.1)", async () => {
    reportFetch(() => json(200, reportFixture()));
    renderReport();
    const md = await screen.findByRole("link", { name: "Download Markdown" });
    expect(md).toHaveAttribute("href", "/api/v1/test-runs/run_1/report.md");
    expect(md).toHaveAttribute("download");
    expect(screen.getByRole("link", { name: "Print or save as PDF" })).toHaveAttribute("href", "/runs/run_1/print");
  });

  it("offers a rerun of the saved test only when told the run's secrets and the test checks something (V1.1)", async () => {
    reportFetch(() => json(200, reportFixture()));
    const { unmount } = render(<RunReport runId="run_1" artifacts={[]} steps={[]} secretNames={["password"]} />);
    await userEvent.click(await screen.findByRole("button", { name: "Reuse this test" }));
    expect(screen.getByRole("heading", { name: "Run this test again" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create a fresh test" })).toBeInTheDocument();
    unmount();
    reportFetch(() => json(200, reportFixture()));
    renderReport();
    await screen.findByRole("heading", { name: /verdict/i });
    expect(screen.queryByRole("heading", { name: "Run this test again" })).not.toBeInTheDocument();
  });

  it("shows a partial report for an errored run: lifecycle, error category and message, and what exists", async () => {
    reportFetch(() =>
      json(
        200,
        reportFixture({
          lifecycle: "ERRORED",
          verdict: null,
          partial: true,
          error: { category: "BROWSER_PROVIDER", message: "chromium: No usable sandbox!" },
          summary: { totalCriteria: 1, passed: 0, failed: 0, blocked: 0, inconclusive: 1, confirmedByRerun: 0, nonCritical: { total: 0, notPassed: 0 } },
          criteria: [resultFixture({ criterionId: "AC-1", status: "INCONCLUSIVE", reason: "FACT_NOT_OBSERVED" })],
          generatedTest: null,
          playwright: null,
          diagnostics: [],
          finishedAt: "2026-09-26T10:01:00.000Z",
          durationMs: 30000,
        }),
      ),
    );
    renderReport();
    expect(await screen.findByRole("heading", { name: /run errored/i })).toBeInTheDocument();
    expect(screen.getByText(/partial report/i)).toBeInTheDocument();
    expect(screen.getByText("Browser error")).toBeInTheDocument();
    expect(screen.getByText(/infrastructure errors never count as a failed criterion/i)).toBeInTheDocument();
    // The technical message is available, but secondary: inside a collapsed disclosure.
    const details = screen.getByRole("button", { name: /technical details/i });
    expect(details).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("chromium: No usable sandbox!")).not.toBeInTheDocument();
    await userEvent.click(details);
    expect(details).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("chromium: No usable sandbox!")).toBeVisible();
    expect(screen.queryByRole("heading", { name: /verdict/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^AC-1\b/ })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /generated playwright test/i })).not.toBeInTheDocument();
    expect(card(/duration/i)).toHaveTextContent("30s");
  });

  it("shows a partial report for a cancelled run with no results yet", async () => {
    reportFetch(() =>
      json(
        200,
        reportFixture({
          lifecycle: "CANCELLED",
          verdict: null,
          partial: true,
          error: null,
          requirement: null,
          summary: { totalCriteria: 0, passed: 0, failed: 0, blocked: 0, inconclusive: 0, confirmedByRerun: 0, nonCritical: { total: 0, notPassed: 0 } },
          criteria: [],
          generatedTest: null,
          playwright: null,
          diagnostics: [],
          usage: { llmCalls: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
          startedAt: null,
          durationMs: null,
        }),
      ),
    );
    renderReport();
    expect(await screen.findByRole("heading", { name: /run cancelled/i })).toBeInTheDocument();
    expect(screen.getByText(/partial report/i)).toBeInTheDocument();
    expect(screen.getByText(/no criterion results/i)).toBeInTheDocument();
    expect(card(/duration/i)).toHaveTextContent("—");
    expect(card(/estimated model cost/i)).toHaveTextContent("$0.00");
  });

  it("lists every artifact of the run on request", async () => {
    const user = userEvent.setup();
    reportFetch(() => json(200, reportFixture()));
    renderReport([
      { artifactId: "art_1", type: "SCREENSHOT", sensitivity: "STANDARD", message: "Screenshot saved at checkpoint after_add", timestamp: "2026-09-26T10:01:00.000Z" },
      { artifactId: "art_9", type: "TRACE", sensitivity: "SECRET_BEARING", message: "Rerun trace stored", timestamp: "2026-09-26T10:01:30.000Z" },
    ]);
    const toggle = await screen.findByRole("button", { name: /all evidence \(2\)/i });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("img", { name: /after_add/ })).toBeInTheDocument();
    expect(await screen.findByRole("link", { name: /download trace/i })).toBeInTheDocument();
  });

  it("falls back to the outcome and offers a retry when the report can't be loaded", async () => {
    const user = userEvent.setup();
    let fail = true;
    reportFetch(() => (fail ? json(500, { code: "INTERNAL", message: "Boom" }) : json(200, reportFixture())));
    renderReport();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/report couldn.t be loaded/i);
    expect(screen.getByText("Fallback outcome")).toBeInTheDocument();
    fail = false;
    await user.click(within(alert).getByRole("button", { name: /try again/i }));
    expect(await screen.findByRole("heading", { name: /verdict: failed/i })).toBeInTheDocument();
  });

  describe("what the platform understood and assumed (2026-11-11)", () => {
    /** Every critical criterion was added by the platform when `allAdded`; otherwise only AC-2. */
    const understood = (verdict: "PASSED" | "FAILED", allAdded: boolean) => {
      const report = reportFixture();
      return {
        ...report,
        verdict,
        requirement: {
          ...report.requirement!,
          intent: { clarity: "feature" as const, goal: "A visitor can buy a product", feature: "Cart", notes: ["Left out: Pay (it would change or delete data)"] },
          criteria: report.requirement!.criteria.map((c) =>
            allAdded || c.id === "AC-2"
              ? { ...c, origin: "inferred" as const, rationale: `<b>Why</b> ${c.id}` }
              : c.id === "AC-1"
                ? { ...c, assumption: "Checked as the cart listing the product" }
                : c,
          ),
        },
      };
    };

    it("lists what was added (with why), what was assumed, and the notes", async () => {
      reportFetch(() => json(200, understood("FAILED", false)));
      renderReport();
      const section = await screen.findByRole("region", { name: "Assumptions" });
      expect(within(section).getByText("A visitor can buy a product")).toBeInTheDocument();
      const items = within(section).getAllByRole("listitem").map((li) => li.textContent);
      expect(items).toEqual([
        "AC-2 · Added by the platform<b>Why</b> AC-2",
        "AC-1 · AssumedChecked as the cart listing the product",
        "Left out: Pay (it would change or delete data)",
      ]);
    });

    it("says a pass rests on assumed checks when the platform added every deciding check", async () => {
      reportFetch(() => json(200, understood("PASSED", true)));
      renderReport();
      expect(await screen.findByRole("heading", { name: /verdict: passed \(on assumed checks\)/i })).toBeInTheDocument();
    });

    it("says a pass of a site-wide requirement rests on one broad check (2026-11-19)", async () => {
      const report = reportFixture();
      const [first] = report.requirement!.criteria;
      reportFetch(() => json(200, {
        ...report,
        verdict: "PASSED",
        requirement: { ...report.requirement!, intent: { clarity: "site_wide" as const, goal: "The website works", feature: null, notes: [] }, criteria: [{ ...first!, critical: true }] },
      }));
      renderReport();
      expect(await screen.findByRole("heading", { name: /verdict: passed \(one broad check only\)/i })).toBeInTheDocument();
    });

    it("never softens a failure, and a pass on the user's own checks reads as a plain pass", async () => {
      reportFetch(() => json(200, understood("FAILED", true)));
      const { unmount } = renderReport();
      expect(await screen.findByRole("heading", { name: /^verdict: failed$/i })).toBeInTheDocument();
      unmount();
      reportFetch(() => json(200, understood("PASSED", false)));
      renderReport();
      expect(await screen.findByRole("heading", { name: /^verdict: passed$/i })).toBeInTheDocument();
    });

    it("has no Assumptions section for a report with none", async () => {
      reportFetch(() => json(200, reportFixture()));
      renderReport();
      await screen.findByRole("heading", { name: /verdict: failed/i });
      expect(screen.queryByRole("region", { name: "Assumptions" })).not.toBeInTheDocument();
    });
  });
});
