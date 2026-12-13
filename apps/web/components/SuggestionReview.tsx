"use client";

import { Field } from "@/components/ui/field";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import type { Suggestion, SuggestionSetResponse, TestRunSummary } from "@platform/contracts";
import { useEffect, useState } from "react";
import { ApiRequestError, getSuggestions, selectSuggestion } from "../lib/api";
import { Disclosure } from "./Disclosure";
import { Icon } from "./Icon";
import { displayUrl } from "./report-format";

interface Props {
  runId: string;
  /** The discovery outcome when the standard survey supplied the ideas (fallback), from the run timeline. */
  discoveryNotice?: string | null;
  /** The server accepted the choice: the run now analyses that test (its new summary). */
  onSelected: (summary: TestRunSummary) => void;
  /** "None of these — cancel run": the page's own cancel confirmation takes over. */
  onCancel: () => void;
}

const MIN_TEXT = 10;
const MAX_TEXT = 20_000;
const TOO_SHORT = "Describe the test in at least 10 characters.";
const TOO_LONG = "Keep the test under 20,000 characters.";

const messageOf = (err: unknown) => (err instanceof ApiRequestError ? err.message : "Something went wrong. Please try again.");

/**
 * "Choose what to test" (AWAITING_SELECTION, spec 2026-09-28-suggest-tests section 6): one card per
 * suggested test. Tick any number of them and "Test N selected" runs them together, each as its own
 * criterion (2026-12-13). "Edit and test this" opens one card's text for editing, "Continue with this test"
 * chooses it alone with the edit; any other can start as a separate test with the form pre-filled.
 */
export function SuggestionReview({ runId, discoveryNotice, onSelected, onCancel }: Props) {
  const [set, setSet] = useState<SuggestionSetResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** The card whose text is open for editing, and the text as edited so far. */
  const [draft, setDraft] = useState<{ id: string; text: string } | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  /** The ticked suggestions; sent in the order the list shows them. */
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  /** An error from "Test N selected" (an edit's errors show on its card). */
  const [pickError, setPickError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    getSuggestions(runId).then(
      (s) => live && setSet(s),
      (err: unknown) => live && setLoadError(messageOf(err)),
    );
    return () => {
      live = false;
    };
  }, [runId]);

  function open(s: Suggestion) {
    setDraft({ id: s.id, text: s.requirement });
    setFieldError(null);
    setError(null);
  }

  function toggle(id: string, on: boolean) {
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
    setPickError(null);
  }

  /** "Test N selected": one ticked suggestion is chosen as before, several are tested together, each as a criterion. */
  async function chooseTicked() {
    const ids = (set?.suggestions ?? []).filter((s) => picked.has(s.id)).map((s) => s.id);
    if (ids.length === 0) return;
    setPending(true);
    setPickError(null);
    setError(null);
    try {
      onSelected(await selectSuggestion(runId, ids.length === 1 ? { suggestionId: ids[0] } : { suggestionIds: ids }));
    } catch (err) {
      setPending(false);
      setPickError(messageOf(err));
    }
  }

  async function choose(s: Suggestion, text: string) {
    const trimmed = text.trim();
    if (trimmed.length < MIN_TEXT || trimmed.length > MAX_TEXT) {
      setFieldError(trimmed.length < MIN_TEXT ? TOO_SHORT : TOO_LONG);
      return;
    }
    setPending(true);
    setFieldError(null);
    setError(null);
    try {
      // The text goes along only when it was edited: the server then records the choice as edited.
      const body = trimmed === s.requirement ? { suggestionId: s.id } : { suggestionId: s.id, requirement: trimmed };
      onSelected(await selectSuggestion(runId, body));
    } catch (err) {
      setPending(false);
      const onText = err instanceof ApiRequestError ? (err.issues ?? []).filter((i) => i.path[0] === "requirement") : [];
      if (onText.length > 0) setFieldError(onText.map((i) => i.message).join(" "));
      else setError(messageOf(err));
    }
  }

  if (loadError) {
    return (
      <div role="alert" className="banner banner-error">
        <Icon name="warning" />
        <div>
          <p className="banner-title">The suggested tests couldn&apos;t be loaded</p>
          <p>{loadError}</p>
        </div>
      </div>
    );
  }
  if (!set) {
    return (
      <p className="text-muted-foreground" role="status">
        Loading suggested tests…
      </p>
    );
  }

  return (
    <section className="review" aria-labelledby="choose-title">
      <div className="review-main">
        <div className="review-head">
          <h2 id="choose-title" className="font-heading text-2xl leading-[1.2] font-semibold tracking-[-0.015em]">
            Choose what to test
          </h2>
          <p className="text-muted-foreground">
            The agent read the website and suggests these tests. Select the ones to run now — each becomes its own check in this
            run — or edit one before testing it alone, or start any as a separate test.
          </p>
        </div>

        {discoveryNotice && <p role="status" className="note note-warning">{discoveryNotice}</p>}
        <div className="suggestion-list">
          {set.suggestions.map((s) => {
            const editing = draft?.id === s.id ? draft : null;
            const textId = `${s.id}-text`;
            const ticked = picked.has(s.id);
            return (
              <Card as="article" key={s.id} className="suggestion" aria-labelledby={`${s.id}-title`} data-selected={ticked || undefined}>
                <div className="suggestion-head">
                  <div className="flex items-center gap-3">
                    <Checkbox
                      checked={ticked}
                      disabled={pending}
                      aria-label={`Select ${s.title}`}
                      onCheckedChange={(checked) => toggle(s.id, checked === true)}
                    />
                    <h3 id={`${s.id}-title`} className="suggestion-title">
                      {s.title}
                    </h3>
                  </div>
                  {s.discovery && <Badge variant="outline">Browser Use · Not yet tested</Badge>}
                  {s.destructive && (
                    <Badge variant="outline" className="min-h-6 gap-1.5 border-transparent bg-(--warning-bg) text-(--warning)">
                      <Icon name="warning" /> Changes data
                    </Badge>
                  )}
                </div>
                {editing ? (
                  <Field>
                    <label htmlFor={textId}>The test to run</label>
                    <Textarea
                      id={textId}
                      rows={4}
                      value={editing.text}
                      onChange={(e) => setDraft({ id: s.id, text: e.target.value })}
                      disabled={pending}
                      aria-invalid={fieldError ? true : undefined}
                      aria-describedby={fieldError ? `${textId}-error` : undefined}
                    />
                    {fieldError && (
                      <p id={`${textId}-error`} className="flex items-start gap-1.5 text-sm font-medium text-destructive [&_.icon]:mt-px">
                        <Icon name="error" /> {fieldError}
                      </p>
                    )}
                  </Field>
                ) : (
                  <p className="suggestion-text">{s.requirement}</p>
                )}
                {s.why && <p className="text-muted-foreground">Why: {s.why}</p>}
                {s.discovery && <p className="text-sm text-muted-foreground">Pages for this idea · {s.discovery.relevantPaths.join(", ")}</p>}
                {s.destructive && !set.run.destructiveActionsAllowed && (
                  <p className="hint text-[0.8125rem] text-(--text-subtle) [&_.icon]:mr-0.5">
                    <Icon name="info" /> Will be blocked: this run doesn&apos;t allow destructive actions
                  </p>
                )}
                {editing && error && (
                  <div role="alert" className="banner banner-error">
                    <Icon name="warning" />
                    <div>
                      <p className="banner-title">That didn&apos;t work</p>
                      <p>{error}</p>
                    </div>
                  </div>
                )}
                <div className="actions flex flex-wrap items-center gap-2">
                  {editing ? (
                    <>
                      <Button type="button" onClick={() => void choose(s, editing.text)} disabled={pending}>
                        {pending ? "Starting…" : "Continue with this test"}
                        <Icon name="arrow" />
                      </Button>
                      <Button variant="outline" type="button" onClick={() => setDraft(null)} disabled={pending}>
                        Back
                      </Button>
                    </>
                  ) : (
                    <Button variant="outline" type="button" onClick={() => open(s)} disabled={pending}>
                      Edit and test this<span className="sr-only">: {s.title}</span>
                    </Button>
                  )}
                  <Button asChild variant="outline">
                    <a href={`/runs/new?from=${encodeURIComponent(runId)}&suggestion=${encodeURIComponent(s.id)}`}>
                      Start as a separate test<span className="sr-only">: {s.title}</span>
                    </a>
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>

        <div className="suggestion-pick sticky bottom-0 z-10 grid gap-2 border-t bg-background py-3">
          {pickError && (
            <div role="alert" className="banner banner-error">
              <Icon name="warning" />
              <div>
                <p className="banner-title">That didn&apos;t work</p>
                <p>{pickError}</p>
              </div>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button type="button" onClick={() => void chooseTicked()} disabled={pending || picked.size === 0} aria-describedby="pick-hint">
              {pending && !draft ? "Starting…" : picked.size === 0 ? "Test selected" : `Test ${picked.size} selected`}
              <Icon name="arrow" />
            </Button>
            <p id="pick-hint" className="text-sm text-muted-foreground" aria-live="polite">
              {picked.size === 0
                ? "Select at least one idea to test."
                : picked.size === 1
                  ? "1 idea selected."
                  : `${picked.size} ideas selected: each becomes its own check in this run.`}
            </p>
          </div>
        </div>

        <div className="actions flex flex-wrap items-center gap-2">
          <Button variant="destructive" type="button" onClick={onCancel} disabled={pending}>
            <Icon name="stop" />
            None of these — cancel run
          </Button>
        </div>

        {set.pages.length > 0 && (
          <Disclosure title="Pages explored" hint={`The ${set.pages.length} pages the agent read to suggest these tests.`}>
            <ul className="pages-list">
              {set.pages.map((p) => (
                <li key={p.url}>
                  {displayUrl(p.url)} — {p.status === "READ" ? p.title || "Read" : "Skipped"}
                </li>
              ))}
            </ul>
          </Disclosure>
        )}
      </div>
    </section>
  );
}
