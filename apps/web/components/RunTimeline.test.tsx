import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { initialProgress, progressReducer } from "../lib/progress-reducer";
import { ev } from "../test/events";
import { RunTimeline } from "./RunTimeline";

const step = { scenarioId: "SC-1", stepId: "PS-12" } as const;
const show = (event: Parameters<typeof progressReducer>[1]) => render(<RunTimeline items={progressReducer(initialProgress(), event).timeline} />);

describe("RunTimeline: the Browser Use recovery scout", () => {
  it.each([
    ["Browser Use is looking for a way past step PS-12", null, ev(1, "recovery.started", { ...step, engine: "browser_use" })],
    ["Browser Use found a way past step PS-12 (3 steps)", "Success:", ev(1, "recovery.completed", { ...step, outcome: "found", stepCount: 3 })],
    ["Browser Use found no way past step PS-12", "Warning:", ev(1, "recovery.completed", { ...step, outcome: "blocked", stepCount: 0, reason: "sign_in" })],
    ["Browser Use could not help with step PS-12", "Warning:", ev(1, "recovery.failed", { ...step, reason: "broker_busy" })],
    ["Browser Use was not asked about step PS-12", "Warning:", ev(1, "recovery.skipped", { ...step, reason: "no_budget" })],
  ])("%s", (label, tone, event) => {
    show(event);
    const item = within(screen.getByRole("listitem"));
    expect(item.getByText(label)).toBeInTheDocument();
    if (tone) expect(item.getByText(tone)).toBeInTheDocument();
  });

  it("shows why a scout was skipped in the details, not in the label", () => {
    show(ev(1, "recovery.skipped", { ...step, reason: "unsupported_target" }));
    expect(screen.getByText("Browser Use was not asked about step PS-12")).toBeInTheDocument();
    expect(screen.getByText("unsupported target")).toHaveClass("ref");
  });
});
