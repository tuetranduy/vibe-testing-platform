/// <reference lib="es2024.string" />
import { isIP } from "node:net";
import {
  MAX_RECOVERY_REQUEST_BYTES,
  MAX_SCOUTS_PER_RUN,
  MAX_SESSION_BYTES,
  RecoverySessionSchema,
  type PlannedStep,
  type RecoveryResult,
  type RecoveryRoute,
  type RecoveryScoutInput,
  type RecoverySession,
  type RecoverySkipReason,
} from "@platform/contracts";
import { getsPastSignIn } from "../shared/sign-in-steps";

/**
 * The Browser Use recovery scout: when an exploration step is stuck, a scout looks for a way past it on the live page.
 * Throws `DiscoveryPortError` like discovery. The input's `startUrl`, `session` and `values` are sensitive.
 */
export interface RecoveryScoutPort {
  scout(input: RecoveryScoutInput, context: { signal: AbortSignal; onProgress?: (steps: number) => Promise<void> }): Promise<RecoveryResult>;
}

type Cookie = RecoverySession["cookies"][number];
export interface StorageStateLike {
  cookies: Cookie[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
}

const MAX_COOKIES = 200;
const MAX_VALUES = 30;
const MAX_GUIDANCE_CHARS = 2000;
const NO_BUDGET_MARGIN_MS = 60_000;

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

function cookieMatches(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.toLowerCase();
  const bare = domain.startsWith(".") ? domain.slice(1) : domain;
  if (domain === host) return true;
  return domain.startsWith(".") && isIP(host.replace(/^\[|\]$/g, "")) === 0 && bare.includes(".") && (bare === host || host.endsWith(`.${bare}`));
}

const fitsContract = (session: RecoverySession): boolean => RecoverySessionSchema.safeParse(session).success;

/** The session for the target host only, within `maxBytes`: all cookies first, then localStorage smallest first. Anything the contract rejects is dropped. */
export function filterSession(
  state: StorageStateLike, targetUrl: string, maxBytes = MAX_SESSION_BYTES, carriesCredential: (text: string) => boolean = () => false,
): { session: RecoverySession; truncated: boolean; cookieCount: number } {
  const target = new URL(targetUrl);
  const matched = state.cookies.filter((c) => cookieMatches(c.domain, target.hostname));
  const origin = state.origins.find((o) => o.origin.toLowerCase() === target.origin);
  const entries = origin ? [...origin.localStorage].sort((a, b) => bytes(a) - bytes(b)) : [];

  let truncated = false;
  const cookies: Cookie[] = [];
  let cookieCapacityReached = false;
  for (const cookie of matched) {
    if (Object.values(cookie).some((field) => typeof field === "string" && (!field.isWellFormed() || carriesCredential(field))) ||
        !fitsContract({ cookies: [cookie], origins: [] })) { truncated = true; continue; }
    if (cookies.length >= MAX_COOKIES || bytes({ cookies: [...cookies, cookie], origins: [] }) > maxBytes) {
      truncated = true;
      cookieCapacityReached = true;
      break;
    }
    cookies.push(cookie);
  }

  const kept: { name: string; value: string }[] = [];
  if (origin && !cookieCapacityReached) {
    for (const entry of entries) {
      const candidate: RecoverySession = { cookies, origins: [{ origin: origin.origin, localStorage: [...kept, entry] }] };
      const permitted = [entry.name, entry.value].every((text) => text.isWellFormed() && !carriesCredential(text));
      if (!permitted || !fitsContract({ cookies: [], origins: [{ origin: origin.origin, localStorage: [entry] }] })) { truncated = true; continue; }
      if (bytes(candidate) > maxBytes) { truncated = true; break; }
      kept.push(entry);
    }
  }
  const session: RecoverySession = { cookies, origins: origin && kept.length > 0 ? [{ origin: origin.origin, localStorage: kept }] : [] };
  return { session, truncated, cookieCount: cookies.length };
}

/** The request as the launcher reads it. The job service gets the same JSON without `kind` and the newline. */
export const recoveryJobLine = (input: RecoveryScoutInput): string => `${JSON.stringify({ kind: "recovery", ...input })}\n`;

/**
 * The request with the target host's session, within `MAX_RECOVERY_REQUEST_BYTES`. What does not fit goes in this order: the
 * oldest done steps, the furthest remaining steps (never a destructive one: the scout must know what not to do), and the
 * session's localStorage. Cookies go last, after the last of the values.
 */
export function fitRecoveryRequest(
  request: Omit<RecoveryScoutInput, "session">, state: StorageStateLike, carriesCredential?: (text: string) => boolean,
): { input: RecoveryScoutInput; sessionTruncated: boolean } {
  const done = [...request.done];
  const remaining = [...request.remaining];
  const values = [...request.values];
  const withSession = (session: RecoverySession): RecoveryScoutInput => ({ ...request, session, done, remaining, values });
  const left = (session: RecoverySession): number => MAX_RECOVERY_REQUEST_BYTES - Buffer.byteLength(recoveryJobLine(withSession(session)), "utf8");

  const full = filterSession(state, request.startUrl, MAX_SESSION_BYTES, carriesCredential);
  while (left(full.session) < 0 && done.length > 0) done.shift();
  while (left(full.session) < 0) {
    const furthest = remaining.findLastIndex((step) => !step.destructive);
    if (furthest < 0) break;
    remaining.splice(furthest, 1);
  }
  if (left(full.session) >= 0) return { input: withSession(full.session), sessionTruncated: full.truncated };

  while (left({ ...full.session, origins: [] }) < 0 && values.length > 0) values.pop();
  const none: RecoverySession = { cookies: [], origins: [] };
  const cut = filterSession(state, request.startUrl, Math.min(MAX_SESSION_BYTES, left(none) + bytes(none)), carriesCredential);
  return { input: withSession(cut.session), sessionTruncated: cut.truncated };
}

const PASSWORD_LIKE = /pass(?:word|code|phrase)?|\bpin\b|\botp\b|one[- ]time|security code|cvv|cvc/i;
export const isPasswordLike = (text: string): boolean => PASSWORD_LIKE.test(text.replaceAll("_", " "));
const norm = (text: string): string => text.trim().toLowerCase();

/** The non-secret fills on the golden path that may cross to the scout; at most 30. A key any secret fill used never crosses. */
export function scoutValues(
  fills: { source: "testData" | "secret" | "literal"; key: string; field: string; value: string }[],
  secretNames: string[],
): RecoveryScoutInput["values"] {
  const secrets = new Set([...secretNames.map(norm), ...fills.filter((f) => f.source === "secret").map((f) => norm(f.key))]);
  const seen = new Set<string>();
  const values: RecoveryScoutInput["values"] = [];
  for (const fill of fills) {
    if (fill.source === "secret" || secrets.has(norm(fill.key))) continue;
    if (isPasswordLike(fill.field) || isPasswordLike(fill.key)) continue;
    if (!fill.key.isWellFormed() || !fill.value.isWellFormed()) continue;
    if (fill.key.length > 80 || fill.field.length > 160 || fill.value.length > 500) continue;
    if (seen.has(fill.key)) continue;
    seen.add(fill.key);
    values.push({ key: fill.key, field: fill.field.toWellFormed(), value: fill.value });
    if (values.length === MAX_VALUES) break;
  }
  return values;
}

/** The route, only when the scout completed and found steps. */
export function usableRoute(result: RecoveryResult): RecoveryRoute | null {
  const route = result.route;
  if (result.status !== "COMPLETED" || !route || route.outcome !== "found" || route.steps.length === 0) return null;
  return route;
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Replaces every occurrence of a value with a pointer to its key (whole words for values under 4 characters). */
function maskValues(text: string, values: RecoveryScoutInput["values"]): string {
  let out = text;
  for (const { key, value } of [...values].sort((a, b) => b.value.length - a.value.length)) {
    if (value.length === 0) continue;
    const body = escapeRegExp(value);
    const pattern = value.length < 4 ? new RegExp(`(?<![\\w])${body}(?![\\w])`, "g") : new RegExp(body, "g");
    out = out.replace(pattern, () => `the value for ${key}`);
  }
  return out;
}

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1)).trimEnd()}\u2026`);

/** Guidance for the replan, at most 2000 characters. Values in the route's text are replaced by their keys. Whole steps survive. */
export function renderRoute(route: RecoveryRoute, values: RecoveryScoutInput["values"] = []): string {
  const controls = route.steps.map((step) => {
    let text = `${step.action} ${maskValues(step.control, values)}`;
    if (step.action === "fill" && step.valueKey) text += ` with the value for ${step.valueKey}`;
    else if (step.option) text += ` option '${maskValues(step.option, values)}'`;
    return text;
  });
  let reached = route.reached ? maskValues(route.reached, values) : "";
  const build = (): string => {
    const lines = ["Another tester found this way past the failed step, on this page:", ...controls.map((t, i) => `${i + 1}. ${t}`)];
    if (reached) lines.push(`It reached: ${reached}`);
    return lines.join("\n");
  };
  for (let guard = 0; guard < 1000; guard++) {
    const over = build().length - MAX_GUIDANCE_CHARS;
    if (over <= 0) break;
    if (reached) {
      reached = reached.length - over > 20 ? cut(reached, reached.length - over) : "";
      continue;
    }
    let longest = 0;
    controls.forEach((t, i) => { if (t.length > controls[longest]!.length) longest = i; });
    const target = controls[longest]!;
    if (target.length <= 20) break;
    controls[longest] = cut(target, Math.max(20, target.length - over));
  }
  return build();
}

/**
 * Whether the job service accepts a stuck page (without its fragment) as the scout's start: on the target's own origin, with
 * a path and query it allows. The launcher's `recovery_target` has the same rules; recovery_pages.json tests both.
 */
export function isScoutablePage(page: string, targetUrl: string): boolean {
  const { origin, protocol } = new URL(targetUrl);
  if (!page.startsWith(origin)) return false;
  const [, path] = /^(\/[\w.~/-]*)(?:\?[\w.~%!$&'()*+,;=:@/?-]*)?$/.exec(page.slice(origin.length)) ?? [];
  if (path === undefined || page.length > 2048) return false;
  return !path.includes("..") && !path.includes("//") && (protocol !== "https:" || path.length <= 180);
}

/** Why no scout runs for this failed step, or null. The first matching reason wins. */
export function scoutSkipReason(state: {
  scouted: Set<string>; runScouts: number; scenarioId: string; failed: PlannedStep; msLeft: number; allowanceMs: number;
  reachable: boolean; currentHost: string; targetHost: string; quotaOk: boolean;
}): RecoverySkipReason | null {
  if (!state.reachable || state.currentHost.toLowerCase() !== state.targetHost.toLowerCase()) return "unsupported_target";
  if (state.failed.inputRef?.source === "secret") return "secret_step";
  if (state.failed.kind === "login" || getsPastSignIn(state.failed.description)) return "sign_in_step";
  if (state.scouted.has(state.scenarioId)) return "scenario_limit";
  if (state.runScouts >= MAX_SCOUTS_PER_RUN) return "run_limit";
  if (state.msLeft < state.allowanceMs + NO_BUDGET_MARGIN_MS) return "no_budget";
  if (!state.quotaOk) return "quota";
  return null;
}
