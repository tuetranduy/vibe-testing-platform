import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecoveryScoutInputSchema, type RecoveryScoutInput } from "@platform/contracts";
import { DiscoveryPortError } from "@platform/testing-engine";
import { createBrowserUseDiscoveryClient, createDiscoveryServiceClient, discoverySignature } from "./discovery-client";

const input = { schemaVersion: "discovery.v1", runId: "run_fixture", targetUrl: "http://localhost:4178/" } as const;
const response = {
  schemaVersion: input.schemaVersion,
  runId: input.runId,
  status: "COMPLETED",
  candidates: [{
    title: "Browse a category",
    goal: "Open the category and read the listed products.",
    rationale: "The catalog links to categories.",
    relevantPaths: ["/catalog"],
    expectedBehavior: ["The listing displays products in the selected category."],
    negativeCases: [],
  }],
};
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "browser-use-launcher-test-"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

function launcher(code: string) {
  const file = path.join(dir, "launcher");
  writeFileSync(file, `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
  return createBrowserUseDiscoveryClient(file);
}

describe("Browser Use launcher protocol", () => {
  it("sends only the typed request to a credentialless process and accepts its typed result", async () => {
    const discover = launcher(`
      let input = "";
      process.stdin.setEncoding("utf8").on("data", (data) => input += data);
      process.stdin.on("end", () => {
        if (Object.keys(process.env).some((key) => !["PATH", "__CF_USER_TEXT_ENCODING"].includes(key))) process.exit(1);
        if (input !== ${JSON.stringify(JSON.stringify(input) + "\n")}) process.exit(2);
        process.stdout.write(${JSON.stringify(JSON.stringify(response))});
      });
    `);
    await expect(discover.discover(input, { signal: AbortSignal.timeout(5000) })).resolves.toEqual(response);
  });

  it.each([
    ["unexpected run", { ...response, runId: "run_other" }],
    ["unexpected schema", { ...response, schemaVersion: "discovery.v2" }],
    ["nonlocal paths", { ...response, candidates: [{ ...response.candidates[0], relevantPaths: ["//offsite.example/path"] }] }],
    ["query values", { ...response, candidates: [{ ...response.candidates[0], relevantPaths: ["/catalog?secret=private"] }] }],
    ["a partial result", { ...response, status: "PARTIAL" }],
  ])("rejects %s before the result can reach the survey", async (_label, invalid) => {
    const discover = launcher(`process.stdout.write(${JSON.stringify(JSON.stringify(invalid))});`);
    await expect(discover.discover(input, { signal: AbortSignal.timeout(5000) })).rejects.toThrow();
  });

  it("bounds the child output and does not return raw errors", async () => {
    const discover = launcher('process.stdout.write("sensitive".repeat(40000));');
    await expect(discover.discover(input, { signal: AbortSignal.timeout(5000) })).rejects.toThrow("Browser Use discovery launcher failed");
  });

  it("aborts a launcher that does not finish within the stage budget", async () => {
    const discover = launcher("setInterval(() => {}, 1000);");
    await expect(discover.discover(input, { signal: AbortSignal.timeout(150) })).rejects.toThrow("Browser Use discovery launcher failed");
  });
});

it("cancels a remote job with a fresh signed request after the survey signal fires", async () => {
  const calls: RequestInit[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => {
    calls.push(init);
    return init.method === "POST"
      ? Response.json({ jobId: input.runId, agentSteps: 1 }, { status: 202 })
      : Response.json({ jobId: input.runId, agentSteps: 1 });
  }));
  const remote = createDiscoveryServiceClient("http://127.0.0.1:4600", "local-test-token-for-remote-cancellation");
  const controller = new AbortController();
  await expect(remote.discover(input, {
    signal: controller.signal,
    onProgress: async () => controller.abort(),
  })).rejects.toThrow();
  expect(calls.map((call) => call.method)).toEqual(["POST", "DELETE"]);
  expect(calls[1]?.signal?.aborted).toBe(false);
  const [post, cancel] = calls.map((call) => new Headers(call.headers).get("authorization"));
  expect(cancel).toMatch(/^Bearer \d{10}\.[a-f\d]{32}\.[a-f\d]{64}$/);
  // Every request carries its own single-use nonce.
  expect(post?.split(".")[1]).not.toBe(cancel?.split(".")[1]);
});

it("signs the body, idempotency key and nonce exactly as the job service verifies them", () => {
  // The same golden vector is asserted in apps/browser-use-discovery/tests/test_service.py.
  expect(discoverySignature(
    "golden-vector-token-of-32-characters!!", "POST", "/internal/v1/discoveries", "1764000000",
    "0123456789abcdef0123456789abcdef", "run_fixture:discovery.v1", '{"runId":"run_fixture"}',
  )).toBe("428bee0cd490a7181fa39d355cd20400df9d0d9064d22a3d44f23f3ec1fcdbba");
});

it("accepts progress and results above the former 20-call and 120-second limits", async () => {
  const statistics = { agentSteps: 140, modelRequests: 141, durationMs: 345_000, inputTokens: 10, outputTokens: 5, modelCostUsd: null };
  const result = { ...response, statistics };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jobId: input.runId, agentSteps: 140, result }, { status: 202 })));
  const remote = createDiscoveryServiceClient("http://127.0.0.1:4600", "local-test-token-for-remote-progress");
  const onProgress = vi.fn(async () => {});
  await expect(remote.discover({ ...input, timeoutSeconds: 355 }, {
    signal: AbortSignal.timeout(5000), onProgress,
  })).resolves.toEqual(result);
  expect(onProgress).toHaveBeenCalledWith(140);
});

it("reports a failed cancellation of an accepted job, but not of a job the broker never accepted", async () => {
  const onCleanupError = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (_url: URL, init: RequestInit) => init.method === "POST"
    ? Response.json({ jobId: input.runId, agentSteps: 0 }, { status: 202 })
    : new Response(null, { status: 500 })));
  const remote = createDiscoveryServiceClient("http://127.0.0.1:4600", "local-test-token-for-cleanup-failures", { onCleanupError });
  // The status poll fails, so the worker abandons the accepted job and its cancellation is refused.
  await expect(remote.discover(input, { signal: AbortSignal.timeout(5000) })).rejects.toMatchObject({ failure: "unavailable" });
  await vi.waitFor(() => expect(onCleanupError).toHaveBeenCalledTimes(1));

  onCleanupError.mockClear();
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("connection refused"); }));
  const down = createDiscoveryServiceClient("http://127.0.0.1:4600", "local-test-token-for-cleanup-failures", { onCleanupError });
  await expect(down.discover(input, { signal: AbortSignal.timeout(5000) })).rejects.toThrow();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(onCleanupError).not.toHaveBeenCalled();
});

it("backs off after broker errors while treating backpressure as an ordinary fallback", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 429 }));
  vi.stubGlobal("fetch", fetch);
  const remote = createDiscoveryServiceClient("http://127.0.0.1:4600", "local-test-broker-cooldown-token");
  const context = { signal: AbortSignal.timeout(5000) };
  for (let index = 0; index < 3; index++) {
    await expect(remote.discover(input, context)).rejects.toMatchObject({ failure: "busy" });
  }
  expect(fetch).toHaveBeenCalledTimes(3);

  fetch.mockImplementation(async () => new Response(null, { status: 401 }));
  await expect(remote.discover(input, context)).rejects.toThrow("job was unavailable");
  await expect(remote.discover(input, context)).rejects.toThrow("job was unavailable");
  await expect(remote.discover(input, context)).rejects.toThrow("broker is cooling down");
  await expect(remote.discover(input, context)).rejects.toBeInstanceOf(DiscoveryPortError);
  expect(fetch).toHaveBeenCalledTimes(5);
});

describe("Browser Use launcher diagnostics (admin run logs)", () => {
  it("forwards each valid diagnostics line of this run, and nothing else", async () => {
    const lines = [
      { event: "discovery.progress", runId: input.runId, agentSteps: 1 },
      { event: "container.exited", runId: input.runId, exitCode: 0, oom: false },
      { event: "container.exited", runId: "run_other" },
      "not json",
      { event: "huge", runId: input.runId, pad: "x".repeat(600) },
    ].map((l) => (typeof l === "string" ? l : JSON.stringify(l)));
    const file = path.join(dir, "launcher");
    writeFileSync(
      file,
      `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on("end",()=>{for (const l of ${JSON.stringify(lines)}) process.stderr.write(l+"\\n");process.stdout.write(${JSON.stringify(JSON.stringify(response))});});\n`,
      { mode: 0o700 },
    );
    const got: Record<string, unknown>[] = [];
    const discover = createBrowserUseDiscoveryClient(file, { onDiagnostic: (line) => void got.push(line) });
    await expect(discover.discover(input, { signal: AbortSignal.timeout(5000) })).resolves.toEqual(response);
    expect(got.map((l) => l.event)).toEqual(["discovery.progress", "container.exited"]);
  });
});

describe("Browser Use recovery scout", () => {
  const scoutInput: RecoveryScoutInput = {
    schemaVersion: "recovery.v1", runId: "run_fixture-r1", startUrl: "http://localhost:4178/checkout?step=private-step",
    session: { cookies: [], origins: [] }, goal: "Buy a grill from the shop.", done: ["Open the shop"],
    failed: { description: "Click 'Continue'", error: "Not found" }, remaining: [], values: [{ key: "city", field: "City", value: "private-value" }],
  };
  const scoutResult = {
    schemaVersion: "recovery.v1", runId: scoutInput.runId, status: "COMPLETED", reason: "ok",
    route: { outcome: "found", steps: [{ action: "click", control: "button 'Continue to payment'", path: "/checkout" }] },
  };
  const token = "local-test-token-for-the-recovery-scout";
  const remote = () => createDiscoveryServiceClient("http://127.0.0.1:4600", token);
  const context = () => ({ signal: AbortSignal.timeout(5000) });
  const job = (result?: unknown) => Response.json({ jobId: scoutInput.runId, agentSteps: 1, ...(result ? { result } : {}) }, { status: 202 });

  it("scout posts a signed request to /internal/v1/recoveries and parses RecoveryResultSchema", async () => {
    const calls: [URL, RequestInit][] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: URL, init: RequestInit) => {
      calls.push([url, init]);
      return init.method === "POST" ? job() : Response.json({ jobId: scoutInput.runId, agentSteps: 2, result: scoutResult });
    }));
    await expect(remote().scout(scoutInput, context())).resolves.toEqual(scoutResult);
    expect(calls.map(([url, init]) => `${init.method} ${url.pathname}`)).toEqual([
      "POST /internal/v1/recoveries", `GET /internal/v1/recoveries/${scoutInput.runId}`,
    ]);
    const post = calls[0]![1];
    const headers = new Headers(post.headers);
    expect(headers.get("idempotency-key")).toBe("run_fixture-r1:recovery.v1");
    const [timestamp, nonce, signature] = headers.get("authorization")!.replace("Bearer ", "").split(".");
    expect(signature).toBe(discoverySignature(token, "POST", "/internal/v1/recoveries", timestamp!, nonce!, "run_fixture-r1:recovery.v1", post.body as string));
    expect(RecoveryScoutInputSchema.parse(JSON.parse(post.body as string))).toEqual(scoutInput);
  });

  it("scout throws invalid_result on a reply that breaks the schema", async () => {
    for (const invalid of [{ ...scoutResult, route: undefined }, { ...scoutResult, runId: "run_other" }, response]) {
      vi.stubGlobal("fetch", vi.fn(async () => job(invalid)));
      await expect(remote().scout(scoutInput, context())).rejects.toMatchObject({ name: "DiscoveryPortError", failure: "invalid_result" });
    }
  });

  it("a discovery reply that breaks the schema names the failing paths and codes, not their values", async () => {
    // run_0mxlbjgki5e9eef2a8e33ec82: only "invalid_result" was recorded. An emoji is two UTF-16 units for Zod.
    const title = "Đặt hàng 🛍️ " + "👕".repeat(40);
    const reply = { ...response, candidates: [{ ...response.candidates[0], title }] };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jobId: input.runId, agentSteps: 79, result: reply }, { status: 202 })));
    const error = await remote().discover(input, context()).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "DiscoveryPortError", failure: "invalid_result", detail: ["result.candidates.0.title: too_big (max 80)"] });
    expect(JSON.stringify(error)).not.toContain("👕");
    expect(String((error as Error).message)).not.toContain("👕");
  });

  it("scout reports a busy broker as busy, and its failures do not cool discovery down", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 429 })));
    const client = remote();
    await expect(client.scout(scoutInput, context())).rejects.toMatchObject({ failure: "busy" });
    // An older job service without the recoveries route answers 404.
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    await expect(client.scout(scoutInput, context())).rejects.toMatchObject({ failure: "unavailable" });
    await expect(client.scout(scoutInput, context())).rejects.toMatchObject({ failure: "unavailable" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ jobId: input.runId, agentSteps: 1, result: response }, { status: 202 })));
    await expect(client.scout(scoutInput, context())).rejects.toThrow("cooling down");
    await expect(client.discover(input, context())).resolves.toEqual(response);
  });

  it("launcher scout writes kind:\"recovery\" on stdin", async () => {
    const expected = JSON.stringify({ kind: "recovery", ...scoutInput }) + "\n";
    const client = launcher(`
      let input = "";
      process.stdin.setEncoding("utf8").on("data", (data) => input += data);
      process.stdin.on("end", () => {
        if (input !== ${JSON.stringify(expected)}) process.exit(2);
        process.stdout.write(${JSON.stringify(JSON.stringify(scoutResult))});
      });
    `);
    await expect(client.scout(scoutInput, context())).resolves.toEqual(scoutResult);
  });

  it("launcher scout throws invalid_result on a broken reply and never repeats the request in an error", async () => {
    const broken = launcher('process.stdout.write("{}");');
    await expect(broken.scout(scoutInput, context())).rejects.toMatchObject({ failure: "invalid_result" });
    const failing = launcher("process.stdin.pipe(process.stderr); process.stdin.on('end', () => process.exit(1));");
    const error = await failing.scout(scoutInput, context()).catch((e: Error) => e);
    expect(error).toMatchObject({ failure: "unavailable" });
    expect(String((error as Error).stack)).not.toMatch(/private-/);
  });

  it("a request over the 16 KB transport limit is refused without being sent", async () => {
    const fetch = vi.fn(async () => job(scoutResult));
    vi.stubGlobal("fetch", fetch);
    const large = { ...scoutInput, done: Array.from({ length: 30 }, () => "é".repeat(300)) };
    const client = remote();
    for (let i = 0; i < 3; i++) await expect(client.scout(large, context())).rejects.toThrow("16 KB");
    await expect(launcher(`process.stdout.write(${JSON.stringify(JSON.stringify(scoutResult))});`).scout(large, context())).rejects.toMatchObject({ failure: "unavailable" });
    expect(fetch).not.toHaveBeenCalled();
    // The broker is not at fault: the next request goes through.
    await expect(client.scout(scoutInput, context())).resolves.toEqual(scoutResult);
  });
});
