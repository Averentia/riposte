# Riposte

Open-source inference for real-time voice agents. Riposte serves Gemma 4 31B
behind an OpenAI-compatible API, tuned for the way voice agents call an LLM: long
shared prompts, streaming, short replies, and a tight time-to-first-token budget.

- Endpoint: `https://inference.averentia.ai/v1`
- Model: `gemma-4-31b` (aliases `google/gemma-4-31b-it`, `google/gemma-4-31B-it`)
- API: `POST /v1/chat/completions` (streaming and tool calls), `GET /v1/models`
- Speech models (STT and TTS) are on the roadmap.

Keys are issued by hand for now. Keys look like `rpst_` followed by 48 hex characters.

## Quick start

```python
import os
from openai import OpenAI

client = OpenAI(base_url="https://inference.averentia.ai/v1", api_key=os.environ["RIPOSTE_API_KEY"])
stream = client.chat.completions.create(
    model="gemma-4-31b",
    messages=[{"role": "user", "content": "Say hello in one short sentence."}],
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in stream:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
```

The GPU scales to zero when idle, so the first request after about five idle minutes
waits while it starts (do a warm-up with `client.with_options(timeout=310, max_retries=0)`,
since the gateway holds that request silently for up to 300 s). See [docs/voice-agents.md](docs/voice-agents.md) before
putting this behind a live call.

## LiveKit Agents

```python
import os
import openai
from livekit.plugins import openai as lk_openai

BASE_URL = "https://inference.averentia.ai/v1"
client = openai.AsyncOpenAI(  # one per process; pip install h2 for HTTP/2
    base_url=BASE_URL,
    api_key=os.environ["RIPOSTE_API_KEY"],
    http_client=openai.DefaultAsyncHttpxClient(
        http2=True,
        limits=type(openai.DEFAULT_CONNECTION_LIMITS)(
            max_connections=100, max_keepalive_connections=20, keepalive_expiry=300.0
        ),
        timeout=type(openai.DEFAULT_TIMEOUT)(60.0, connect=3.0),
    ),
    max_retries=0,  # a retry would open a second gateway request; handle failures yourself
)
llm = lk_openai.LLM(
    model="gemma-4-31b",
    base_url=BASE_URL,
    api_key=os.environ["RIPOSTE_API_KEY"],
    client=client,
)
```

The full client setup (keepalive, warm-up, prompt layout) is in
[docs/voice-agents.md](docs/voice-agents.md).

## Architecture

```
your agent --> Cloudflare Worker gateway --> vLLM on Modal (Gemma 4 31B FP8 + MTP, H200 or H100)
               keys, rate limit, usage,       scale to zero, proxy-auth only,
               regional routing               one app per region
```

The gateway (`gateway/`) checks hashed API keys in D1, applies a 60 requests/min limit
per key, records usage (counts and timings only, never prompt or completion text), and
retries while the GPU cold-starts. The server (`server/`) is stock vLLM and accepts
only the gateway's Modal proxy-auth credentials. It serves Red Hat's FP8 build of Gemma 4
31B with Google's multi-token-prediction assistant drafting four tokens ahead.

## Self-hosting

You need a Cloudflare account, a Modal account, and a Hugging Face token (the served
checkpoints are ungated, but downloads are faster with one). Run from the repo root.

```bash
# 1. Deploy the model server and note the URL it prints.
modal secret create hf-token HF_TOKEN=<your-hf-token>
modal deploy server/serve.py

# 2. Create the database and apply the schema.
cd gateway && npx -y npm@11 ci   # npm 10 (Node 22's default) crashes on this lockfile
npx wrangler d1 create riposte           # copy database_id into wrangler.toml (not a secret)
npx wrangler d1 migrations apply riposte --remote

# 3. Give the gateway a Modal proxy token (see docs/operating.md for scoped workspaces).
modal workspace proxy-tokens create --name riposte-gateway --json
npx wrangler secret put MODAL_KEY
npx wrangler secret put MODAL_SECRET

# 4. Store the exact URL `modal deploy` printed
#    (https://<workspace>--riposte-serve.<region>.modal.run) as a secret, then deploy.
#    It contains your Modal workspace name, so it is not kept in wrangler.toml.
#    A wrong URL surfaces as 503 upstream_unavailable and errors in `npx wrangler tail`.
#    wrangler.toml sets no route: add your own (e.g. `npx wrangler deploy --route
#    "api.example.com/*"`, or attach a custom domain in the dashboard), or use workers.dev.
npx wrangler secret put UPSTREAM_URL
npx wrangler deploy

# 5. Issue a key.
cd .. && uv run python -m riposte_admin create --name my-first-key
```

Operations (key admin, usage, always-on mode, regions, token rotation) are in
[docs/operating.md](docs/operating.md).

## Development

```bash
cd gateway && npx -y npm@11 ci && npx tsc --noEmit && npx vitest run
cd .. && uv run pytest
```

## License

Apache-2.0. See [LICENSE](LICENSE).
