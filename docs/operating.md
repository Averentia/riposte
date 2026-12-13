# Operating Riposte

Commands run from the repo root unless noted. The admin CLI calls `wrangler`, so run
`npx wrangler login` once first.

## Keys

```bash
uv run python -m riposte_admin create --name acme-prod   # prints the key once
uv run python -m riposte_admin list
uv run python -m riposte_admin revoke KEY_ID
```

Each gateway instance caches key lookups, so a revocation takes up to 60 seconds to
apply (an unknown key is remembered for 10 seconds, so a key you just created can take
that long to start working on an instance that already rejected it).

Keys look like `rpst_` followed by 48 hex characters. Only a hash is stored, so a
lost key cannot be recovered: revoke it and create another.

## Usage

```bash
uv run python -m riposte_admin usage --days 7
```

Reports requests, tokens, cached tokens and timings per key (`--days` 1 to 3650). The
gateway stores counts and timings only, never prompt or completion text.

## Always-on instead of scale-to-zero

By default the GPU shuts down after five idle minutes (`scaledown_window=300` in
`server/serve.py`), so the first request after idle waits for a cold start. To keep one
container running, add `min_containers=1` to the `@app.function(...)` arguments and
redeploy:

```bash
modal deploy server/serve.py
```

You pay for the GPU while it is up. Remove the argument to return to scale-to-zero.

## GPU cap

`max_containers=1` in `server/serve.py` limits the app to one GPU container; Modal
queues requests beyond what it can serve. To allow more concurrent calls, raise it (and
`min_containers` if you want them warm) and redeploy. Each extra container is another
H100 billed while it runs, and each cold-starts independently.

## Pinning a region

Set `RIPOSTE_REGION` when deploying to run the GPU in a given Modal region:

```bash
RIPOSTE_REGION=us-east modal deploy server/serve.py
```

Pick a region close to your gateway users' voice infrastructure. Unset the variable for
no preference.

Measured cold start (one H100, `us-east`, December 2026): about 8 minutes on the very first
request, which downloads ~59 GB of weights into the `riposte-hf-cache` volume; about 3.5 minutes
afterwards (container start, weight load from the volume, CUDA graph capture). Requests that
wait longer than 150 s are answered by Modal with a `303` to a result URL, but the gateway
never gets that far: Cloudflare times out the Worker's request to Modal at about 125 s with a
`524`. The gateway treats `522`/`524` as cold-start responses and retries, so a cold request
still completes within the 300 s window once the model is up.

Two consequences to know about:

- The very first request after a fresh deploy (or after the weights volume is cleared) takes
  about 8 minutes, longer than the 300 s window, so it ends in `503 upstream_unavailable`. Send
  one request after deploying and let it fail; the GPU keeps loading, and later requests work.
- Cloudflare's 524 looks the same whether the GPU is still starting or a warm GPU is taking more
  than ~125 s to finish a non-streaming response. In the second case the gateway re-sends the
  request (at most about three attempts in 300 s), so very long non-streaming generations can run
  more than once before ending in 503. Stream long generations; voice agents already do.

## Rotating the Modal proxy token

The gateway authenticates to the model server with a Modal proxy token. To rotate:

```bash
modal workspace proxy-tokens create --name riposte-gateway-2 --json
cd gateway
npx wrangler secret put MODAL_KEY      # paste the new Modal-Key
npx wrangler secret put MODAL_SECRET   # paste the new Modal-Secret
```

Check a request still succeeds, then delete the old token in the Modal dashboard
(Settings, Proxy Auth Tokens).

If the workspace scopes proxy tokens to environments, a new token must also be allowed
into the environment the app runs in, or every request fails with 401 `invalid
credentials for proxy authorization`:

```bash
modal workspace proxy-tokens allow <wk-id> main
```

## Gateway settings

| Setting | Where | Notes |
| --- | --- | --- |
| `UPSTREAM_URL` | Worker secret (`npx wrangler secret put UPSTREAM_URL`) | The exact URL `modal deploy` prints (`https://<workspace>--riposte-serve.<region>.modal.run`); it contains your workspace name, so it is not committed. A wrong one gives 503 `upstream_unavailable` and errors in `npx wrangler tail` |
| `MODAL_KEY`, `MODAL_SECRET` | Worker secrets | Never commit them |
| Route / custom domain | Your deploy, not the repo | `wrangler.toml` sets none. Pass `npx wrangler deploy --route "api.example.com/*"`, keep a gitignored local config, or attach a domain in the dashboard |
| D1 `database_id` | `gateway/wrangler.toml` | Replace the placeholder with the id `wrangler d1 create` prints; it is an identifier, not a secret |
| Rate limit | `gateway/wrangler.toml` `[[ratelimits]]` | 60 requests per 60 seconds per key |
| Cold-start hold | `gateway/src/index.ts` | 5 minutes, then 503 `upstream_unavailable` |

## Review log

Every change was reviewed by a fresh agent that had not seen how it was written:
one task review per component (gateway key handling, usage tap, request handler, admin CLI,
Modal server, benchmark, docs/CI), with fix rounds until each came back clean, then a
whole-repository review and a re-review of its fixes. The last review found no critical or
important issues.
