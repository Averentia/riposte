import { openAIError } from "./errors";
import { lookupKey, parseBearer } from "./keys";
import { createUsageTap, usageFromJson, type UsageCounts } from "./usage";

export const clock = {
  now: (): number => Date.now(),
  sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)),
  setTimer: (ms: number, fn: () => void): (() => void) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
};

const MODEL_IDS = ["gemma-4-31b", "google/gemma-4-31b-it", "google/gemma-4-31B-it"];
const MODELS_CREATED = 1_780_000_000;
const COLD_START_DEADLINE_MS = 300_000;
const COLD_START_RETRY_MS = 2_000;
const COLD_START_MAX_RETRY_MS = 10_000;
// 522/524: Cloudflare's ~125 s subrequest timeout fires before Modal's 150 s redirect during a cold start.
const RETRYABLE = new Set([502, 503, 504, 522, 524]);
const PATH = "/v1/chat/completions";

type Body = Record<string, unknown> & { messages: unknown[] };

async function parseBody(request: Request): Promise<Body | null> {
  try {
    const body: unknown = await request.json();
    if (body && typeof body === "object" && Array.isArray((body as Body).messages)) {
      return body as Body;
    }
  } catch {
    // fall through to the caller's 400
  }
  return null;
}

let regional: { raw: string; byContinent: Record<string, unknown> } | null = null;

// REGIONAL_UPSTREAMS (optional secret) maps Cloudflare continent codes to regional
// deployments, e.g. {"AS": "https://<ws>--riposte-ap-south-serve.ap-south.modal.run"}.
export function upstreamFor(env: Cloudflare.Env, continent: string | undefined): string {
  const raw = env.REGIONAL_UPSTREAMS;
  if (!raw || !continent) return env.UPSTREAM_URL;
  if (regional?.raw !== raw) {
    let byContinent: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        byContinent = parsed as Record<string, unknown>;
      } else {
        console.error("REGIONAL_UPSTREAMS must be a JSON object");
      }
    } catch {
      console.error("REGIONAL_UPSTREAMS is not valid JSON");
    }
    regional = { raw, byContinent };
  }
  const url = regional.byContinent[continent];
  return typeof url === "string" && url ? url : env.UPSTREAM_URL;
}

const FATAL_FETCH_ERROR = /too many subrequests|invalid url|failed to parse url|unsupported protocol/i;

// Returns null once the cold-start deadline passes or the failure can never succeed.
async function fetchUpstream(
  env: Cloudflare.Env,
  upstreamUrl: string,
  payload: string,
  clientSignal: AbortSignal,
  arrival: number,
): Promise<Response | null> {
  let delay = COLD_START_RETRY_MS;
  for (;;) {
    const left = COLD_START_DEADLINE_MS - (clock.now() - arrival);
    if (left <= 0) return null;

    // Modal may hold the connection while a container starts, so the
    // deadline has to cut an attempt that never answers.
    const attempt = new AbortController();
    let timedOut = false;
    const cancelTimer = clock.setTimer(left, () => {
      timedOut = true;
      attempt.abort();
    });
    let res: Response | null = null;
    try {
      res = await fetch(`${upstreamUrl}${PATH}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Modal-Key": env.MODAL_KEY,
          "Modal-Secret": env.MODAL_SECRET,
        },
        body: payload,
        signal: AbortSignal.any([clientSignal, attempt.signal]),
      });
    } catch (err) {
      if (clientSignal.aborted) throw err;
      if (timedOut) return null;
      console.error("upstream fetch failed", err);
      if (FATAL_FETCH_ERROR.test(String(err))) return null;
    } finally {
      // Headers arrived (or the attempt failed); a long stream must not be cut off.
      cancelTimer();
    }
    if (res && !RETRYABLE.has(res.status)) return res;
    // Unread bodies hold the connection open.
    await res?.body?.cancel().catch(() => {});
    if (clock.now() - arrival >= COLD_START_DEADLINE_MS) return null;
    await clock.sleep(delay);
    delay = Math.min(delay * 2, COLD_START_MAX_RETRY_MS);
    if (clientSignal.aborted) throw clientSignal.reason;
  }
}

function recordUsage(
  env: Cloudflare.Env,
  row: {
    keyId: string;
    arrival: number;
    status: number;
    requestedModel: unknown;
    counts: UsageCounts | null;
  },
): Promise<void> {
  const { counts } = row;
  const end = clock.now();
  const model = counts?.model ?? (typeof row.requestedModel === "string" ? row.requestedModel : null);
  return env.DB.prepare(
    `INSERT INTO usage (key_id, ts, model, path, status, prompt_tokens, cached_tokens,
       completion_tokens, ttft_ms, total_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      row.keyId,
      new Date(row.arrival).toISOString(),
      model,
      PATH,
      row.status,
      counts?.promptTokens ?? null,
      counts?.cachedTokens ?? null,
      counts?.completionTokens ?? null,
      counts?.firstTokenAt != null ? counts.firstTokenAt - row.arrival : null,
      end - row.arrival,
    )
    .run()
    .then(
      () => undefined,
      (err) => console.error("usage insert failed", err),
    );
}

async function chatCompletions(
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
  arrival: number,
  keyId: string,
): Promise<Response> {
  const { success } = await env.RATE_LIMITER.limit({ key: keyId });
  if (!success) {
    return openAIError(429, "rate_limit_error", "rate_limit_exceeded", "Rate limit exceeded.", {
      "Retry-After": "60",
    });
  }

  const body = await parseBody(request);
  if (!body) {
    return openAIError(
      400,
      "invalid_request_error",
      "invalid_json",
      "Request body must be JSON with a messages array.",
    );
  }

  // vLLM coerces "true" or 1 to a stream, which would skip usage injection.
  if (body.stream !== undefined && typeof body.stream !== "boolean") {
    return openAIError(400, "invalid_request_error", "invalid_json", "stream must be a boolean.");
  }
  const streaming = body.stream === true;
  const options = body.stream_options;
  const clientWantsUsage =
    !!options && typeof options === "object" && (options as Record<string, unknown>).include_usage === true;
  const injectUsage = streaming && !clientWantsUsage;
  if (injectUsage) {
    body.stream_options = {
      ...(options && typeof options === "object" ? options : {}),
      include_usage: true,
    };
  }

  const record = (status: number, counts: UsageCounts | null) =>
    ctx.waitUntil(
      recordUsage(env, { keyId, arrival, status, requestedModel: body.model, counts }),
    );

  let upstream: Response | null;
  try {
    const continent = (request.cf as IncomingRequestCfProperties | undefined)?.continent;
    upstream = await fetchUpstream(
      env,
      upstreamFor(env, continent),
      JSON.stringify(body),
      request.signal,
      arrival,
    );
  } catch (err) {
    // Client hung up before the upstream answered; 499 follows nginx's convention.
    if (request.signal.aborted) {
      record(499, null);
      return new Response(null, { status: 499 });
    }
    throw err;
  }

  if (!upstream) {
    record(503, null);
    return openAIError(503, "server_error", "upstream_unavailable", "The model server is unavailable.");
  }

  const headers = new Headers();
  const contentType = upstream.headers.get("content-type");
  if (contentType) headers.set("Content-Type", contentType);

  if (streaming && upstream.ok && upstream.body) {
    const tap = createUsageTap({ forwardUsageChunk: !injectUsage, now: clock.now });
    headers.set("Cache-Control", "no-cache");
    upstream.body.pipeTo(tap.stream.writable).catch(() => {});
    ctx.waitUntil(tap.result.then((counts) => record(upstream.status, counts)));
    return new Response(tap.stream.readable, { status: upstream.status, headers });
  }

  let text: string;
  try {
    text = await upstream.text();
  } catch (err) {
    console.error("upstream body read failed", err);
    if (request.signal.aborted) {
      record(499, null);
      return new Response(null, { status: 499 });
    }
    record(502, null);
    return openAIError(502, "server_error", "upstream_error", "The model server returned an error.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const counts = parsed === undefined ? null : usageFromJson(parsed);
  const authFailure = upstream.status === 401 || upstream.status === 403;
  const notOpenAIShaped = !upstream.ok && (parsed === null || typeof parsed !== "object");
  if (authFailure || notOpenAIShaped) {
    console.error("upstream error", upstream.status, text.slice(0, 200));
    record(502, counts);
    return openAIError(502, "server_error", "upstream_error", "The model server returned an error.");
  }
  record(upstream.status, counts);
  return new Response(text, { status: upstream.status, headers });
}

async function handle(
  request: Request,
  env: Cloudflare.Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const arrival = clock.now();
  const { pathname } = new URL(request.url);

  if (request.method === "GET" && pathname === "/health") return Response.json({ ok: true });

  const known =
    (request.method === "GET" && pathname === "/v1/models") ||
    (request.method === "POST" && pathname === PATH);
  if (!known) return openAIError(404, "invalid_request_error", "not_found", "Not found.");

  const token = parseBearer(request.headers.get("Authorization"));
  const key = token ? await lookupKey(env.DB, token) : null;
  if (!key) {
    return openAIError(401, "invalid_request_error", "invalid_api_key", "Invalid API key.");
  }

  if (pathname === "/v1/models") {
    return Response.json({
      object: "list",
      data: MODEL_IDS.map((id) => ({
        id,
        object: "model",
        created: MODELS_CREATED,
        owned_by: "riposte",
      })),
    });
  }
  return chatCompletions(request, env, ctx, arrival, key.id);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return await handle(request, env, ctx);
    } catch (err) {
      console.error("unhandled error", err);
      return openAIError(500, "server_error", "internal_error", "Internal error");
    }
  },
} satisfies ExportedHandler<Cloudflare.Env>;
