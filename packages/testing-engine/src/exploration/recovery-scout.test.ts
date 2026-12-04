import { describe, expect, it } from "vitest";
import { MAX_RECOVERY_REQUEST_BYTES, MAX_SESSION_BYTES, RecoveryScoutInputSchema, RecoverySessionSchema, type PlannedStep, type RecoveryResult, type RecoveryRoute, type RecoveryScoutInput } from "@platform/contracts";
import pages from "../../../../apps/browser-use-discovery/tests/recovery_pages.json";
import { filterSession, fitRecoveryRequest, isScoutablePage, recoveryJobLine, renderRoute, scoutSkipReason, scoutValues, usableRoute } from "./recovery-scout";

const cookie = (domain: string, name = "c", value = "v") => ({
  name, value, domain, path: "/", expires: -1, httpOnly: false, secure: true, sameSite: "Lax" as const,
});
const size = (s: unknown) => Buffer.byteLength(JSON.stringify(s), "utf8");

describe("filterSession", () => {
  it("keeps a .shop.example cookie for host www.shop.example", () => {
    const { session, cookieCount } = filterSession({ cookies: [cookie(".shop.example")], origins: [] }, "https://www.shop.example");
    expect(session.cookies).toHaveLength(1);
    expect(cookieCount).toBe(1);
  });
  it("drops api.shop.example host-only and other.example cookies", () => {
    const { session } = filterSession(
      { cookies: [cookie("api.shop.example"), cookie("other.example"), cookie("www.shop.example", "ok")], origins: [] },
      "https://www.shop.example",
    );
    expect(session.cookies.map((c) => c.name)).toEqual(["ok"]);
  });
  it("matches by domain suffix only for a leading dot, never a bare TLD, never an IP", () => {
    const host = "shop.example.com";
    const match = (domain: string, h = host) => filterSession({ cookies: [cookie(domain)], origins: [] }, `https://${h}`).session.cookies.length === 1;
    expect(match(".example.com")).toBe(true);
    expect(match("evilexample.com")).toBe(false);
    expect(match(".com")).toBe(false);
    expect(match("api.shop.example.com")).toBe(false);
    expect(match(".0.0.1", "127.0.0.1")).toBe(false);
    expect(match("127.0.0.1", "127.0.0.1")).toBe(true);
  });
  it("drops localStorage of other origins", () => {
    const { session } = filterSession({
      cookies: [],
      origins: [
        { origin: "https://other.example", localStorage: [{ name: "a", value: "1" }] },
        { origin: "http://www.shop.example", localStorage: [{ name: "http", value: "wrong-scheme" }] },
        { origin: "https://www.shop.example:8443", localStorage: [{ name: "alt", value: "wrong-port" }] },
        { origin: "https://www.shop.example", localStorage: [{ name: "b", value: "2" }] },
      ],
    }, "https://www.shop.example");
    expect(session.origins).toEqual([{ origin: "https://www.shop.example", localStorage: [{ name: "b", value: "2" }] }]);
  });
  it("truncates the largest localStorage entries first and reports truncated: true", () => {
    const entries = [
      { name: "big", value: "x".repeat(4000) }, { name: "mid", value: "y".repeat(4000) },
      { name: "huge", value: "z".repeat(4096) }, { name: "small", value: "s" },
      { name: "huge2", value: "z".repeat(4096) },
    ];
    const { session, truncated } = filterSession({ cookies: [], origins: [{ origin: "https://a.example", localStorage: entries }] }, "https://a.example");
    expect(truncated).toBe(true);
    const names = session.origins[0]!.localStorage.map((e) => e.name);
    expect(names).toContain("small");
    expect(names).not.toContain("huge2");
    expect(size(session)).toBeLessThanOrEqual(MAX_SESSION_BYTES);
  });
  it("never exceeds 12 KB serialized and always parses, even when cookies alone are too large", () => {
    const cookies = Array.from({ length: 10 }, (_, i) => cookie("a.example", `c${i}`, "v".repeat(2000)));
    const { session, truncated, cookieCount } = filterSession({ cookies, origins: [] }, "https://a.example");
    expect(truncated).toBe(true);
    expect(size(session)).toBeLessThanOrEqual(MAX_SESSION_BYTES);
    expect(cookieCount).toBe(session.cookies.length);
    expect(session.cookies[0]!.name).toBe("c0");
    expect(RecoverySessionSchema.safeParse(session).success).toBe(true);
  });
  it("drops a cookie with a 5000-char value and reports truncated", () => {
    const { session, truncated } = filterSession({ cookies: [cookie("a.example", "big", "v".repeat(5000)), cookie("a.example", "ok")], origins: [] }, "https://a.example");
    expect(session.cookies.map((c) => c.name)).toEqual(["ok"]);
    expect(truncated).toBe(true);
    expect(RecoverySessionSchema.safeParse(session).success).toBe(true);
  });
  it("drops a localStorage entry with a 5000-char value and reports truncated", () => {
    const { session, truncated } = filterSession({
      cookies: [], origins: [{ origin: "https://a.example", localStorage: [{ name: "big", value: "v".repeat(5000) }, { name: "ok", value: "1" }] }],
    }, "https://a.example");
    expect(session.origins[0]!.localStorage.map((e) => e.name)).toEqual(["ok"]);
    expect(truncated).toBe(true);
    expect(RecoverySessionSchema.safeParse(session).success).toBe(true);
  });
  it("reports truncated: false when everything fits", () => {
    expect(filterSession({ cookies: [cookie("a.example")], origins: [] }, "https://a.example").truncated).toBe(false);
  });
});

describe("scoutValues", () => {
  const fill = (source: "testData" | "secret" | "literal", key: string, field: string, value = "val") => ({ source, key, field, value });
  it("drops secret:* fills", () => {
    expect(scoutValues([fill("secret", "apiKey", "Key")], [])).toEqual([]);
  });
  it("drops testData:password when secretNames includes password", () => {
    expect(scoutValues([fill("testData", "password", "Account")], ["Password"])).toEqual([]);
  });
  it("drops field 'Card security code'", () => {
    expect(scoutValues([fill("testData", "card", "Card security code")], [])).toEqual([]);
  });
  it("keeps testData:email", () => {
    expect(scoutValues([fill("testData", "email", "Email", "a@b.c")], [])).toEqual([{ key: "email", field: "Email", value: "a@b.c" }]);
  });
  it("drops a testData fill whose key a secret fill also used", () => {
    expect(scoutValues([fill("secret", "token", "Token"), fill("testData", "token", "Token")], [" Other "])).toEqual([]);
  });
  it("skips an entry whose value exceeds 500 characters", () => {
    expect(scoutValues([fill("testData", "bio", "Bio", "x".repeat(600))], [])).toEqual([]);
  });
  it("drops duplicate keys and returns at most 30 entries", () => {
    const fills = Array.from({ length: 40 }, (_, i) => fill("testData", `k${i}`, `F${i}`));
    expect(scoutValues([fills[0]!, ...fills], [])).toHaveLength(30);
    expect(scoutValues([fills[0]!, fills[0]!], [])).toHaveLength(1);
  });
});

describe("usableRoute", () => {
  const found: RecoveryRoute = { outcome: "found", steps: [{ action: "click", control: "button 'Go'", path: "/a" }] };
  const result = (over: Partial<RecoveryResult>) => ({ schemaVersion: "recovery.v1", runId: "r1", status: "COMPLETED", route: found, ...over }) as RecoveryResult;
  it("returns the route for a COMPLETED found result", () => {
    expect(usableRoute(result({}))).toEqual(found);
  });
  it("returns null for PARTIAL", () => {
    expect(usableRoute(result({ status: "PARTIAL" }))).toBeNull();
  });
  it("returns null for not_found", () => {
    expect(usableRoute(result({ route: { outcome: "not_found", steps: [], reason: "no_route" } }))).toBeNull();
  });
  it("returns null for found with steps: []", () => {
    expect(usableRoute(result({ route: { outcome: "found", steps: [] } }))).toBeNull();
  });
});

describe("renderRoute", () => {
  it("treats dollar signs in value keys as literal replacement text", () => {
    const route: RecoveryRoute = {
      outcome: "found", steps: [{ action: "click", control: "button 'Use private-address@example.test'", path: "/" }],
    };
    const guidance = renderRoute(route, [{ key: "saved-$&", field: "Email", value: "private-address@example.test" }]);
    expect(guidance).toContain("the value for saved-$&");
    expect(guidance).not.toContain("private-address@example.test");
  });

  const route = {
    outcome: "found", reached: "Payment page",
    steps: [
      { action: "click", control: "button 'Continue to payment'", path: "/cart" },
      { action: "fill", control: "textbox 'Email'", valueKey: "email", path: "/pay" },
    ],
  } as RecoveryRoute;
  it("contains the numbered controls and the reached line", () => {
    const text = renderRoute(route);
    expect(text).toContain("Another tester found this way past the failed step, on this page:");
    expect(text).toContain("1. click button 'Continue to payment'");
    expect(text).toContain("2. fill textbox 'Email' with the value for email");
    expect(text).toContain("It reached: Payment page");
    expect(text.length).toBeLessThanOrEqual(2000);
  });
  it("replaces a value echoed in control, option or reached with its key", () => {
    const echoed = {
      outcome: "found", reached: "Welcome zed@example.com",
      steps: [{ action: "select", control: "combobox 'zed@example.com'", option: "zed@example.com", path: "/a" }],
    } as RecoveryRoute;
    const text = renderRoute(echoed, [{ key: "email", field: "Email", value: "zed@example.com" }]);
    expect(text).toContain("the value for email");
    expect(text).not.toContain("zed@example.com");
  });
  const selectRoute = (count: number, reached: string): RecoveryRoute => ({
    outcome: "found", reached,
    steps: Array.from({ length: count }, (_, i) => ({
      action: "select" as const, control: String(i).repeat(160), option: "o".repeat(80), path: "/a",
    })),
  }) as RecoveryRoute;
  const untrimmed = (route: RecoveryRoute): number =>
    ["Another tester found this way past the failed step, on this page:",
      ...route.steps.map((st, i) => `${i + 1}. ${st.action} ${st.control} option '${st.option}'`),
      `It reached: ${route.reached}`].join("\n").length;
  it("trims reached before any control when only reached overflows", () => {
    const route = selectRoute(7, "r".repeat(300));
    expect(untrimmed(route)).toBeGreaterThan(2000);
    const text = renderRoute(route);
    expect(text.length).toBeLessThanOrEqual(2000);
    route.steps.forEach((st, i) => expect(text).toContain(`${i + 1}. select ${st.control} option '${st.option}'`));
    const reachedLine = text.split("\n").find((l) => l.startsWith("It reached: "))!;
    expect(reachedLine.length).toBeLessThan("It reached: ".length + 300);
  });
  it("shortens the longest controls once reached is gone, keeping all 8 numbered steps", () => {
    const route = selectRoute(8, "r".repeat(300));
    expect(untrimmed(route)).toBeGreaterThan(2000);
    const text = renderRoute(route);
    expect(text.length).toBeLessThanOrEqual(2000);
    for (let n = 1; n <= 8; n++) expect(text).toContain(`${n}. select `);
  });
  it("keeps every numbered step of a worst-case route within 2000 characters", () => {
    const worst = {
      outcome: "found", reached: "r".repeat(300),
      steps: Array.from({ length: 8 }, () => ({ action: "click", control: "c".repeat(160), path: "/a" })),
    } as RecoveryRoute;
    const text = renderRoute(worst);
    expect(text.length).toBeLessThanOrEqual(2000);
    for (let n = 1; n <= 8; n++) expect(text).toContain(`${n}. click `);
  });
});

describe("scoutSkipReason", () => {
  const failed = { id: "PS-1", kind: "click", description: "Click Continue to payment", criterionIds: [], destructive: false } as PlannedStep;
  const ok = {
    scouted: new Set<string>(), runScouts: 0, scenarioId: "SC-1", failed, msLeft: 300_000, allowanceMs: 180_000,
    reachable: true, currentHost: "a.example", targetHost: "a.example", quotaOk: true,
  };
  it("returns null when all pass", () => expect(scoutSkipReason(ok)).toBeNull());
  it("unsupported_target when unreachable or host differs", () => {
    expect(scoutSkipReason({ ...ok, reachable: false })).toBe("unsupported_target");
    expect(scoutSkipReason({ ...ok, currentHost: "b.example" })).toBe("unsupported_target");
  });
  it("secret_step", () => {
    expect(scoutSkipReason({ ...ok, failed: { ...failed, inputRef: { source: "secret", key: "x" } } })).toBe("secret_step");
  });
  it("sign_in_step", () => {
    expect(scoutSkipReason({ ...ok, failed: { ...failed, description: "Sign in to the account" } })).toBe("sign_in_step");
  });
  it("scenario_limit", () => expect(scoutSkipReason({ ...ok, scouted: new Set(["SC-1"]) })).toBe("scenario_limit"));
  it("run_limit", () => expect(scoutSkipReason({ ...ok, runScouts: 2 })).toBe("run_limit"));
  it("no_budget", () => {
    expect(scoutSkipReason({ ...ok, msLeft: 239_999 })).toBe("no_budget");
    expect(scoutSkipReason({ ...ok, msLeft: 240_000 })).toBeNull();
  });
  it("quota", () => expect(scoutSkipReason({ ...ok, quotaOk: false })).toBe("quota"));
  it("applies the reasons in order", () => {
    const all = { ...ok, reachable: false, failed: { ...failed, inputRef: { source: "secret" as const, key: "x" } }, scouted: new Set(["SC-1"]), runScouts: 2, msLeft: 0, quotaOk: false };
    expect(scoutSkipReason(all)).toBe("unsupported_target");
    expect(scoutSkipReason({ ...all, reachable: true })).toBe("secret_step");
    expect(scoutSkipReason({ ...all, reachable: true, failed })).toBe("scenario_limit");
    expect(scoutSkipReason({ ...all, reachable: true, failed, scouted: new Set() })).toBe("run_limit");
    expect(scoutSkipReason({ ...all, reachable: true, failed, scouted: new Set(), runScouts: 0 })).toBe("no_budget");
    expect(scoutSkipReason({ ...all, reachable: true, failed, scouted: new Set(), runScouts: 0, msLeft: 1e9 })).toBe("quota");
  });
});

describe("isScoutablePage", () => {
  // The launcher's recovery_target is tested with the same table, so the two rule sets cannot drift apart.
  it.each(pages)("$page on $target: $accepted", ({ page, target, accepted }) => {
    expect(isScoutablePage(page, target)).toBe(accepted);
  });
  it("refuses another host and a page without an address", () => {
    for (const page of ["https://other.example.com/", "https://shop.example.com.evil.example/", "about:blank", ""]) {
      expect(isScoutablePage(page, "https://shop.example.com/")).toBe(false);
    }
  });
});

describe("malformed Unicode (the job service rejects it)", () => {
  it("drops localStorage entries with a lone surrogate, and only those", () => {
    const localStorage = [{ name: "ok", value: "\u{1F600}" }, { name: "cut", value: "x\uD83D" }, { name: "n\uDE00", value: "x" }];
    const { session, truncated } = filterSession({ cookies: [], origins: [{ origin: "https://a.example", localStorage }] }, "https://a.example");
    expect(session.origins[0]!.localStorage.map((e) => e.name)).toEqual(["ok"]);
    expect(truncated).toBe(true);
  });
  it("repairs a field name and skips a value or key that cannot be sent as typed", () => {
    const fill = { source: "testData" as const, key: "city", field: "City \uD83D", value: "Hue" };
    expect(scoutValues([fill, { ...fill, key: "a", value: "\uD83D" }, { ...fill, key: "b\uD83D" }], [])).toEqual([{ key: "city", field: "City \uFFFD", value: "Hue" }]);
  });
});

describe("fitRecoveryRequest", () => {
  const host = "a.example";
  const cookies = Array.from({ length: 8 }, (_, i) => cookie(host, `c${i}`, "v".repeat(300)));
  const state = (entries: number) => ({
    cookies, origins: [{ origin: `https://${host}`, localStorage: Array.from({ length: entries }, (_, i) => ({ name: `k${i}`, value: "x".repeat(900) })) }],
  });
  const request = (over: Partial<RecoveryScoutInput> = {}): Omit<RecoveryScoutInput, "session"> => ({
    schemaVersion: "recovery.v1", runId: "run_1-r1", startUrl: `https://${host}/checkout`, live: true, goal: "Buy a grill from the shop.",
    done: [], failed: { description: "Click 'Continue'", error: "Not found" }, remaining: [], values: [], timeoutSeconds: 175, ...over,
  });
  const steps = (n: number, length: number, text = "é") => Array.from({ length: n }, (_, i) => `${i} `.padEnd(length, text));
  const values = (n: number, length: number) => Array.from({ length: n }, (_, i) => ({ key: `key${i}`, field: `Field ${i}`, value: "w".repeat(length) }));
  const fit = (over: Partial<RecoveryScoutInput>, entries = 20) => {
    const fitted = fitRecoveryRequest(request(over), state(entries));
    // Valid, and within the limit exactly as the launcher gets it.
    const input = RecoveryScoutInputSchema.parse(fitted.input);
    expect(Buffer.byteLength(recoveryJobLine(input), "utf8")).toBeLessThanOrEqual(MAX_RECOVERY_REQUEST_BYTES);
    return { ...fitted, input };
  };

  it("leaves a request that fits alone", () => {
    const { input, sessionTruncated } = fit({ done: steps(5, 60), values: values(3, 20) }, 2);
    expect(input.done).toHaveLength(5);
    expect(input.values).toHaveLength(3);
    expect(input.session.origins[0]!.localStorage).toHaveLength(2);
    expect(sessionTruncated).toBe(false);
  });

  it("drops the oldest done steps first, and nothing else while that is enough", () => {
    const done = steps(30, 200);
    const { input, sessionTruncated } = fit({ done, remaining: [{ description: "Read the total", destructive: false }] }, 8);
    expect(input.done.length).toBeGreaterThan(0);
    expect(input.done.length).toBeLessThan(30);
    expect(input.done).toEqual(done.slice(-input.done.length));
    expect(input.remaining).toHaveLength(1);
    expect(input.session.origins[0]!.localStorage).toHaveLength(8);
    expect(sessionTruncated).toBe(false);
  });

  it("then drops the furthest remaining steps, but never a destructive one: the scout must know what not to do", () => {
    const remaining = steps(15, 300).map((description, i) => ({ description, destructive: i === 14 }));
    const { input, sessionTruncated } = fit({ done: steps(3, 100), remaining }, 8);
    expect(input.done).toEqual([]);
    expect(input.remaining.length).toBeGreaterThan(1);
    expect(input.remaining.length).toBeLessThan(15);
    expect(input.remaining).toEqual([...remaining.slice(0, input.remaining.length - 1), remaining[14]]);
    expect(sessionTruncated).toBe(false);
  });

  it("a 12 KB session with a long scenario and 30 values: a valid request with every cookie", () => {
    const long = { done: steps(30, 300), remaining: steps(15, 300).map((description) => ({ description, destructive: false })) };
    const usual = fit({ ...long, values: values(30, 100) });
    expect(usual.input.session.cookies).toHaveLength(cookies.length);
    expect(usual.input.session.origins[0]!.localStorage.length).toBeGreaterThan(0);
    expect(usual.input.values).toHaveLength(30);
    expect(usual.sessionTruncated).toBe(true);
    // Values too large to ever fit: the last ones go before any cookie does.
    const huge = fit({ ...long, values: values(30, 500) });
    expect(huge.input.session.cookies).toHaveLength(cookies.length);
    expect(huge.input.values.length).toBeGreaterThan(0);
    expect(huge.input.values.length).toBeLessThan(30);
    expect(huge.sessionTruncated).toBe(true);
  });
});
