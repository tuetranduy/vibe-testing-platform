import { isIP } from "node:net";
import {
  MAX_SCOUTS_PER_RUN,
  MAX_SESSION_BYTES,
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

function hostOf(origin: string): string | null {
  try { return new URL(origin).hostname.toLowerCase(); } catch { return null; }
}

function cookieMatches(cookieDomain: string, host: string): boolean {
  const domain = cookieDomain.toLowerCase();
  const bare = domain.startsWith(".") ? domain.slice(1) : domain;
  if (bare === host) return true;
  return domain.startsWith(".") && isIP(host.replace(/^\[|\]$/g, "")) === 0 && bare.includes(".") && host.endsWith(`.${bare}`);
}

/** The session for the target host only, within `MAX_SESSION_BYTES`: all cookies first, then localStorage smallest first. */
export function filterSession(state: StorageStateLike, targetHost: string): { session: RecoverySession; truncated: boolean; cookieCount: number } {
  const host = targetHost.toLowerCase();
  const matched = state.cookies.filter((c) => cookieMatches(c.domain, host));
  const origin = state.origins.find((o) => hostOf(o.origin) === host);
  const entries = origin ? [...origin.localStorage].sort((a, b) => bytes(a) - bytes(b)) : [];

  const cookies: Cookie[] = [];
  for (const cookie of matched) {
    if (cookies.length >= MAX_COOKIES || bytes({ cookies: [...cookies, cookie], origins: [] }) > MAX_SESSION_BYTES) break;
    cookies.push(cookie);
  }
  let truncated = cookies.length < matched.length;

  const kept: { name: string; value: string }[] = [];
  if (!truncated && origin) {
    for (const entry of entries) {
      const candidate = { cookies, origins: [{ origin: origin.origin, localStorage: [...kept, entry] }] };
      if (bytes(candidate) > MAX_SESSION_BYTES) break;
      kept.push(entry);
    }
    truncated = kept.length < entries.length;
  } else if (origin && entries.length > 0) {
    truncated = true;
  }
  const session: RecoverySession = { cookies, origins: origin && kept.length > 0 ? [{ origin: origin.origin, localStorage: kept }] : [] };
  return { session, truncated, cookieCount: cookies.length };
}

const PASSWORD_LIKE = /pass(?:word|code|phrase)?|\bpin\b|\botp\b|one[- ]time|security code|cvv|cvc/i;

/** The non-secret fills on the golden path that may cross to the scout; at most 30. */
export function scoutValues(
  fills: { source: "testData" | "secret" | "literal"; key: string; field: string; value: string }[],
  secretNames: string[],
): RecoveryScoutInput["values"] {
  const secrets = new Set(secretNames.map((n) => n.toLowerCase()));
  const seen = new Set<string>();
  const values: RecoveryScoutInput["values"] = [];
  for (const fill of fills) {
    if (fill.source === "secret" || secrets.has(fill.key.toLowerCase())) continue;
    if (PASSWORD_LIKE.test(fill.field) || PASSWORD_LIKE.test(fill.key)) continue;
    if (seen.has(fill.key)) continue;
    seen.add(fill.key);
    values.push({ key: fill.key, field: fill.field, value: fill.value });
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

/** Guidance for the replan. Names value keys, never values. */
export function renderRoute(route: RecoveryRoute): string {
  const steps = route.steps.map((step, i) => {
    let text = `${step.action} ${step.control}`;
    if (step.action === "fill" && step.valueKey) text += ` with the value for ${step.valueKey}`;
    else if (step.option) text += ` option '${step.option}'`;
    return `${i + 1}. ${text}`;
  });
  const lines = ["Another tester found this way past the failed step, on this page:", ...steps];
  if (route.reached) lines.push(`It reached: ${route.reached}`);
  return lines.join("\n").slice(0, MAX_GUIDANCE_CHARS);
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
