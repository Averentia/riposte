import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { clock, upstreamFor } from "../src/index";
import { clearKeyCache, hashKey } from "../src/keys";

const KEY = `rpst_${"0123456789abcdef".repeat(3)}`;
const REVOKED = `rpst_${"fedcba9876543210".repeat(3)}`;
const KEY_ID = "key_aaaaaaaaaaaa";
const UPSTREAM = `${env.UPSTREAM_URL}/v1/chat/completions`;
const enc = new TextEncoder();

const contentEvent = (text: string) =>
  `data: ${JSON.stringify({ model: "gemma-4-31b", choices: [{ delta: { content: text } }] })}\n\n`;
const usageEvent = `data: ${JSON.stringify({
  model: "gemma-4-31b",
  choices: [],
  usage: { prompt_tokens: 1500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 1400 } },
})}\n\n`;
const SSE = [contentEvent("Hel"), contentEvent("lo"), usageEvent, "data: [DONE]\n\n"];
const sseResponse = () =>
  new Response(SSE.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

type Call = { url: string; init: RequestInit };
let calls: Call[];
let respond: (call: Call) => Response | Promise<Response>;

function request(body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return new Request("https://gw.test/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal,
  });
}

async function call(req: Request, limiter?: RateLimit, extraEnv: Partial<Cloudflare.Env> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, { ...env, RATE_LIMITER: limiter ?? allow, ...extraEnv } as Cloudflare.Env, ctx);
  return { res, done: () => waitOnExecutionContext(ctx) };
}

const allow = { limit: async () => ({ success: true }) } as unknown as RateLimit;
const deny = { limit: async () => ({ success: false }) } as unknown as RateLimit;

async function usageRows() {
  return (await env.DB.prepare("SELECT * FROM usage").all<Record<string, unknown>>()).results;
}

beforeEach(async () => {
  calls = [];
  respond = () => sseResponse();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const c = { url: String(input instanceof Request ? input.url : input), init: init ?? {} };
    calls.push(c);
    return respond(c);
  });
  clearKeyCache();
  await env.DB.prepare("DELETE FROM keys").run();
  await env.DB.prepare("DELETE FROM usage").run();
  const insert = env.DB.prepare(
    "INSERT INTO keys (id, name, key_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)",
  );
  await insert.bind(KEY_ID, "acme", await hashKey(KEY), "2026-12-13T00:00:00.000Z", null).run();
  await insert
    .bind("key_bbbbbbbbbbbb", "old", await hashKey(REVOKED), "2026-12-13T00:00:00.000Z", "2026-12-13T01:00:00.000Z")
    .run();
});

afterEach(() => {
  vi.restoreAllMocks();
  clock.now = () => Date.now();
  clock.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  clock.setTimer = (ms, fn) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  };
});

const body = { model: "gemma-4-31b", messages: [{ role: "user", content: "hi" }], stream: true };

describe("routes", () => {
  it("serves /health without auth or upstream", async () => {
    const { res } = await call(new Request("https://gw.test/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(calls).toHaveLength(0);
  });

  it("lists every served model for an authenticated caller without upstream", async () => {
    const { res } = await call(
      new Request("https://gw.test/v1/models", { headers: { Authorization: `Bearer ${KEY}` } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      object: "list",
      data: ["gemma-4-31b", "google/gemma-4-31b-it", "google/gemma-4-31B-it"].map((id) => ({
        id,
        object: "model",
        created: expect.any(Number),
        owned_by: "riposte",
      })),
    });
    expect(calls).toHaveLength(0);
  });

  it("requires auth for /v1/models", async () => {
    const { res } = await call(new Request("https://gw.test/v1/models"));
    expect(res.status).toBe(401);
  });

  it("returns an OpenAI-shaped 404 elsewhere", async () => {
    const { res } = await call(new Request("https://gw.test/v1/embeddings", { method: "POST" }));
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).error.code).toBe("not_found");
  });
});

describe("regional upstreams", () => {
  const AP = "https://riposte-ap-south.test";
  const regionalEnv = (raw: string | undefined) =>
    ({ ...env, REGIONAL_UPSTREAMS: raw }) as Cloudflare.Env;

  it("sends a caller to its continent's deployment", async () => {
    const req = new Request("https://gw.test/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      cf: { continent: "AS" },
    });
    const { res, done } = await call(req, undefined, { REGIONAL_UPSTREAMS: JSON.stringify({ AS: AP }) });
    await res.text();
    await done();
    expect(calls.map((c) => c.url)).toEqual([`${AP}/v1/chat/completions`]);
  });

  it.each([
    ["no map", undefined, "AS"],
    ["no continent", JSON.stringify({ AS: AP }), undefined],
    ["unmapped continent", JSON.stringify({ AS: AP }), "EU"],
    ["invalid JSON", "{AS:", "AS"],
    ["not an object", JSON.stringify([AP]), "AS"],
    ["non-string URL", JSON.stringify({ AS: 42 }), "AS"],
    ["empty URL", JSON.stringify({ AS: "" }), "AS"],
  ])("falls back to UPSTREAM_URL with %s", (_n, raw, continent) => {
    expect(upstreamFor(regionalEnv(raw), continent)).toBe(env.UPSTREAM_URL);
  });

  it("picks up a changed map without a restart", () => {
    expect(upstreamFor(regionalEnv(JSON.stringify({ AS: AP })), "AS")).toBe(AP);
    expect(upstreamFor(regionalEnv(JSON.stringify({ AS: "https://other.test" })), "AS")).toBe(
      "https://other.test",
    );
  });
});

describe("auth", () => {
  it.each([
    ["missing header", undefined],
    ["empty", ""],
    ["scheme only", "Bearer"],
    ["wrong scheme", `Basic ${KEY}`],
    ["short token", "Bearer rpst_xyz"],
    ["foreign key", "Bearer sk-abc"],
    ["unknown key", `Bearer rpst_${"1".repeat(48)}`],
    ["revoked key", `Bearer ${REVOKED}`],
  ])("rejects %s with 401 and no upstream call", async (_n, header) => {
    const req = request(body);
    req.headers.delete("Authorization");
    if (header !== undefined) req.headers.set("Authorization", header);
    const { res } = await call(req);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: { message: expect.any(String), type: "invalid_request_error", code: "invalid_api_key" },
    });
    expect(calls).toHaveLength(0);
  });
});

describe("rate limit and validation", () => {
  it("429s with Retry-After and no upstream call, keyed by key id", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const { res } = await call(request(body), { limit } as unknown as RateLimit);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(((await res.json()) as any).error).toMatchObject({
      type: "rate_limit_error",
      code: "rate_limit_exceeded",
    });
    expect(limit).toHaveBeenCalledWith({ key: KEY_ID });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["not json", "not json"],
    ["no messages", { model: "gemma-4-31b" }],
    ["messages not array", { messages: "hi" }],
    ["json null", "null"],
  ])("400s on %s with no upstream call", async (_n, b) => {
    const { res } = await call(request(b));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error).toMatchObject({
      type: "invalid_request_error",
      code: "invalid_json",
    });
    expect(calls).toHaveLength(0);
  });

  it("does not spend rate limit on unauthenticated requests", async () => {
    const limit = vi.fn(async () => ({ success: true }));
    const req = request(body);
    req.headers.delete("Authorization");
    await call(req, { limit } as unknown as RateLimit);
    expect(limit).not.toHaveBeenCalled();
  });
});

describe("streaming", () => {
  it("injects include_usage, authenticates upstream, strips the usage event, records usage", async () => {
    const { res, done } = await call(request({ ...body, stream_options: { foo: 1 } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(await res.text()).toBe(SSE[0] + SSE[1] + SSE[3]);
    await done();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(UPSTREAM);
    const headers = new Headers(calls[0].init.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("modal-key")).toBe("wk-test");
    expect(headers.get("modal-secret")).toBe("ws-test");
    expect(headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0].init.body as string)).toMatchObject({
      stream: true,
      stream_options: { foo: 1, include_usage: true },
    });

    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      key_id: KEY_ID,
      model: "gemma-4-31b",
      path: "/v1/chat/completions",
      status: 200,
      prompt_tokens: 1500,
      cached_tokens: 1400,
      completion_tokens: 20,
    });
    expect(rows[0].ttft_ms).not.toBeNull();
    expect(rows[0].ts).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });

  it("forwards the usage event when the client asked for it", async () => {
    const { res, done } = await call(request({ ...body, stream_options: { include_usage: true } }));
    expect(await res.text()).toBe(SSE.join(""));
    await done();
    expect(JSON.parse(calls[0].init.body as string).stream_options).toEqual({ include_usage: true });
    expect((await usageRows())[0].completion_tokens).toBe(20);
  });
});

describe("non-streaming", () => {
  it("passes the JSON through unchanged and records usage from it", async () => {
    const upstreamJson = JSON.stringify({
      model: "gemma-4-31b",
      choices: [{ message: { role: "assistant", content: "hi" } }],
      usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } },
    });
    respond = () => new Response(upstreamJson, { headers: { "content-type": "application/json" } });
    const { res, done } = await call(request({ ...body, stream: false }));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(upstreamJson);
    await done();
    expect(JSON.parse(calls[0].init.body as string).stream_options).toBeUndefined();
    expect((await usageRows())[0]).toMatchObject({
      status: 200,
      prompt_tokens: 10,
      cached_tokens: 4,
      completion_tokens: 3,
      ttft_ms: null,
    });
  });
});

describe("failures", () => {
  it("returns an OpenAI-shaped 500 when D1 throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const brokenDb = {
      prepare: () => {
        throw new Error("d1 down");
      },
    } as unknown as D1Database;
    const res = await worker.fetch(
      request(body) as Request<unknown, IncomingRequestCfProperties>,
      { ...env, DB: brokenDb, RATE_LIMITER: allow } as Cloudflare.Env,
      createExecutionContext(),
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: { message: "Internal error", type: "server_error", code: "internal_error" },
    });
  });

  it("records a 502 row when the upstream body cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    respond = () => {
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("reset"));
        },
      });
      return new Response(broken, { headers: { "content-type": "application/json" } });
    };
    const { res, done } = await call(request({ ...body, stream: false }));
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.code).toBe("upstream_error");
    await done();
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key_id: KEY_ID, status: 502 });
  });

  it("records a 499 row when the client left while the body was being read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const ac = new AbortController();
    respond = () => {
      const broken = new ReadableStream<Uint8Array>({
        start(controller) {
          ac.abort();
          controller.error(new Error("aborted"));
        },
      });
      return new Response(broken, { headers: { "content-type": "application/json" } });
    };
    const { done } = await call(request({ ...body, stream: false }, {}, ac.signal));
    await done();
    expect((await usageRows())[0].status).toBe(499);
  });
});

describe("cold start", () => {
  let advance: (ms: number) => void;
  function fakeClock() {
    let t = 1_000_000;
    const sleeps: number[] = [];
    clock.now = () => t;
    clock.sleep = async (ms) => {
      sleeps.push(ms);
      t += ms;
    };
    const timers = new Set<{ due: number; fn: () => void }>();
    clock.setTimer = (ms, fn) => {
      const timer = { due: t + ms, fn };
      timers.add(timer);
      return () => timers.delete(timer);
    };
    advance = (ms) => {
      t += ms;
      for (const timer of [...timers]) if (timer.due <= t) timer.fn();
    };
    return sleeps;
  }

  it("retries 503s every 2000 ms until the upstream answers", async () => {
    const sleeps = fakeClock();
    let n = 0;
    respond = () => (n++ < 2 ? new Response("warming", { status: 503 }) : sseResponse());
    const { res, done } = await call(request(body));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(SSE[0] + SSE[1] + SSE[3]);
    await done();
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([2000, 4000]);
  });

  it.each([524, 522])("retries Cloudflare's %i origin timeout", async (status) => {
    fakeClock();
    let n = 0;
    respond = () =>
      n++ < 1 ? new Response(`error code: ${status}`, { status }) : sseResponse();
    const { res, done } = await call(request(body));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(SSE[0] + SSE[1] + SSE[3]);
    await done();
    expect(calls).toHaveLength(2);
  });

  it("503s when Cloudflare keeps answering 524 until the deadline", async () => {
    fakeClock();
    respond = () => new Response("error code: 524", { status: 524 });
    const { res, done } = await call(request(body));
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error).toMatchObject({ code: "upstream_unavailable" });
    await done();
    expect((await usageRows())[0]).toMatchObject({ status: 503 });
  });

  it("gives up with 503 upstream_unavailable after 300000 ms and records the row", async () => {
    fakeClock();
    respond = () => new Response("warming", { status: 502 });
    const { res, done } = await call(request(body));
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error).toMatchObject({
      type: "server_error",
      code: "upstream_unavailable",
    });
    await done();
    expect(calls.length).toBeLessThan(45);
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 503, completion_tokens: null });
    expect(rows[0].total_ms as number).toBeGreaterThanOrEqual(300000);
  });

  it("does not retry other upstream errors", async () => {
    respond = () => new Response('{"error":"bad"}', { status: 400, headers: { "content-type": "application/json" } });
    const { res, done } = await call(request(body));
    expect(res.status).toBe(400);
    expect(await res.text()).toBe('{"error":"bad"}');
    await done();
    expect(calls).toHaveLength(1);
    expect((await usageRows())[0].status).toBe(400);
  });
  it("503s when an attempt hangs past the deadline", async () => {
    fakeClock();
    respond = (c) =>
      new Promise<Response>((_, reject) => {
        const sig = c.init.signal as AbortSignal;
        sig.addEventListener("abort", () => reject(new Error("aborted")));
      });
    const pending = call(request(body));
    await new Promise((r) => setTimeout(r, 0));
    advance(300_000);
    const { res, done } = await pending;
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe("upstream_unavailable");
    await done();
    expect(calls).toHaveLength(1);
    expect((await usageRows())[0]).toMatchObject({ status: 503 });
  });

  it("503s at once on an error that can never succeed", async () => {
    fakeClock();
    vi.spyOn(console, "error").mockImplementation(() => {});
    respond = () => {
      throw new TypeError("Invalid URL: nope");
    };
    const { res, done } = await call(request(body));
    expect(res.status).toBe(503);
    await done();
    expect(calls).toHaveLength(1);
    expect((await usageRows())[0].status).toBe(503);
  });

  it("logs and retries other fetch errors", async () => {
    fakeClock();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let n = 0;
    respond = () => {
      if (n++ === 0) throw new TypeError("Network connection lost");
      return sseResponse();
    };
    const { res, done } = await call(request(body));
    expect(res.status).toBe(200);
    await res.text();
    await done();
    expect(calls).toHaveLength(2);
    expect(log).toHaveBeenCalled();
  });

  it("writes one 499 row and stops retrying when the client leaves during the wait", async () => {
    fakeClock();
    const ac = new AbortController();
    respond = () => new Response("warming", { status: 503 });
    clock.sleep = async () => ac.abort();
    const { res, done } = await call(request(body, {}, ac.signal));
    expect(res.status).toBe(499);
    await done();
    expect(calls).toHaveLength(1);
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe(499);
  });
});

describe("upstream errors", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it.each([401, 403])("maps upstream %i to 502 upstream_error", async (status) => {
    respond = () => new Response("unauthorized", { status });
    const { res, done } = await call(request(body));
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error).toMatchObject({ type: "server_error", code: "upstream_error" });
    await done();
    expect((await usageRows())[0].status).toBe(502);
  });

  it("maps a non-JSON 500 to 502", async () => {
    respond = () => new Response("<html>boom</html>", { status: 500 });
    const { res } = await call(request(body));
    expect(res.status).toBe(502);
    expect(((await res.json()) as any).error.code).toBe("upstream_error");
  });

  it("passes vLLM's own JSON 400 through", async () => {
    const err = '{"error":{"message":"too long","type":"BadRequestError","code":400}}';
    respond = () => new Response(err, { status: 400, headers: { "content-type": "application/json" } });
    const { res } = await call(request(body));
    expect(res.status).toBe(400);
    expect(await res.text()).toBe(err);
  });
});

describe("stream validation", () => {
  it.each([["true"], [1], [null], ["false"]])("rejects non-boolean stream %j", async (stream) => {
    const { res } = await call(request({ ...body, stream }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.code).toBe("invalid_json");
    expect(calls).toHaveLength(0);
  });
});


describe("client disconnect", () => {
  it("aborts the upstream fetch and still writes a usage row", async () => {
    let upstreamSignal: AbortSignal | undefined;
    respond = (c) => {
      upstreamSignal = c.init.signal as AbortSignal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(contentEvent("Hel")));
          upstreamSignal!.addEventListener("abort", () => controller.error(new Error("aborted")));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    };
    const ac = new AbortController();
    const { res, done } = await call(request(body, {}, ac.signal));
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(contentEvent("Hel"));
    ac.abort();
    await reader.cancel().catch(() => {});
    await done();

    expect(upstreamSignal!.aborted).toBe(true);
    const rows = await usageRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ key_id: KEY_ID, completion_tokens: null });
    expect(rows[0].ttft_ms).not.toBeNull();
  });
});
