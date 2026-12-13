# Using Riposte from a voice agent

Voice agents are latency-bound: the caller hears silence until the first token
arrives. These rules keep time-to-first-token low and predictable.

## Client rules

1. **One HTTP/2 client per process.** Build a single async client at worker start and
   reuse it for every call. A new client per call pays a TCP and TLS handshake on the
   critical path.
2. **Keep connections alive for at least 300 seconds** so a quiet caller does not
   cost a reconnect.
3. **Warm up at call start, without retries.** As soon as a call connects, send a one-token request
   (`max_tokens=1`) with the real system prompt and tools. This opens the connection
   and fills the server's prefix cache before the caller speaks.
4. **Keep the prompt prefix byte-identical.** Put the system prompt, tool definitions
   and fixed instructions first, unchanged between calls. Put per-call data (caller
   name, date, account details) at the end. The server caches by prefix, so any change
   early in the prompt invalidates everything after it.
5. **Stream with usage.** Set `stream=True` and `stream_options={"include_usage": True}`.
   The final chunk reports `prompt_tokens` and `completion_tokens`, plus
   `prompt_tokens_details.cached_tokens` when part of the prompt was served from cache
   (the field is omitted when nothing was cached, so a missing value means 0).
6. **Never send `reasoning_effort`.** Thinking is off by default. Leave it that way.
7. **Expect a cold start after idle.** The GPU scales to zero. The first request after
   about five idle minutes waits while a container starts, which can take minutes. The
   gateway holds that request, sending nothing, for up to five minutes, so give the
   warm-up a 310 second timeout (see Warm-up). If your agent must answer immediately, send the warm-up request before calls arrive, or run always-on
   (see [operating.md](operating.md)).

## Shared client

```python
import os
import openai

BASE_URL = "https://inference.averentia.ai/v1"

# pip install h2 for HTTP/2
http_client = openai.DefaultAsyncHttpxClient(
    http2=True,
    limits=type(openai.DEFAULT_CONNECTION_LIMITS)(
        max_connections=100, max_keepalive_connections=20, keepalive_expiry=300.0
    ),
    timeout=type(openai.DEFAULT_TIMEOUT)(60.0, connect=3.0),
)
client = openai.AsyncOpenAI(
    base_url=BASE_URL,
    api_key=os.environ["RIPOSTE_API_KEY"],
    http_client=http_client,
    max_retries=0,
)
```

The `type(...)` calls build the limits and timeout objects from whichever HTTP library
your `openai` version uses internally, so the same code works across `openai` 1.x to
3.x. Do not pass `httpx.Limits` directly. `max_retries=0` is deliberate for voice turns: an
SDK retry opens a second gateway request (counted against the rate limit) and adds seconds
of silence; fail fast and let your agent handle it.

## LiveKit Agents

```python
# Continues the shared client snippet above (uses BASE_URL, client, os).
from livekit.plugins import openai as lk_openai

llm = lk_openai.LLM(
    model="gemma-4-31b",
    base_url=BASE_URL,
    api_key=os.environ["RIPOSTE_API_KEY"],
    client=client,
)
```

Create `client` once (for example in the worker's prewarm hook) and pass it to every
session.

## Warm-up

```python
async def warm_up(system_prompt: str, tools: list[dict]) -> None:
    # The gateway holds a cold-start request silently for up to 300 s; the default 60 s read
    # timeout would fail it and (with retries on) open more gateway requests.
    await client.with_options(timeout=310, max_retries=0).chat.completions.create(
        model="gemma-4-31b",
        messages=[{"role": "system", "content": system_prompt}, {"role": "user", "content": "Hi"}],
        tools=tools,
        max_tokens=1,
    )
```

Call it as a background task when the call connects, with exactly the system prompt
and tools the conversation will use.

## Errors

Errors use the OpenAI error shape (`error.code`, `error.message`).

| Status | `code` | Meaning |
| --- | --- | --- |
| 400 | `invalid_json` | Body is not JSON with a `messages` array, or `stream` is not a boolean |
| 401 | `invalid_api_key` | Missing, unknown or revoked key |
| 404 | `not_found` | Unknown path or method |
| 429 | `rate_limit_exceeded` | Over 60 requests per minute for this key; `Retry-After: 60` |
| 500 | `internal_error` | Unexpected gateway failure |
| 502 | `upstream_error` | The model server returned an error |
| 503 | `upstream_unavailable` | The model server did not start within 5 minutes, or is fatally misconfigured (for example a bad upstream URL) |

The model server's own JSON 4xx errors (context length exceeded, unknown model) pass
through unchanged, in vLLM's error shape. If the client hangs up, the request is
recorded as status 499 in usage.

## Measuring

`bench/ttft.py` simulates a ten-turn call and reports time-to-first-token and cache
hit rate:

```bash
export RIPOSTE_API_KEY=rpst_...
uv run python bench/ttft.py --base-url https://inference.averentia.ai/v1 --model gemma-4-31b \
    [--prompt prompt.txt] [--tools tools.json] [--turns 10] [--gap 6] [--baseline]
```

`--prompt` and `--tools` use your real prompt and tool definitions. `--gap` is the
pause between turns in seconds. `--baseline` runs without the client rules above
for comparison.

## Privacy

The gateway stores counts and timings only (tokens, status, timings per key); it never
stores prompt or completion text. Logging in the vLLM and Modal containers is configured
by whoever operates the deployment.
