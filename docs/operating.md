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
GPU billed while it runs, and each cold-starts independently.

## Regions

The GPU runs in `us-east` by default, next to Modal's default ingress. Left unpinned, Modal
places a container in any region (we saw eu-west, eu-south, us-central and us-west), and every
request then pays the extra hop from the us-east ingress. Pinning costs a 1.75x multiplier on
GPU time while a container runs (Modal's price for a narrow region).

To serve callers far from us-east, deploy a regional copy. Each region is a separate app
(`riposte-<region>`), because Modal fixes a Function's ingress region at its first deploy:

```bash
RIPOSTE_REGION=ap-south modal deploy server/serve.py   # prints a *.ap-south.modal.run URL
```

`ap-south`, `us-west` and `eu-west` get an ingress in the same region. Other Modal regions
(for example `eu-north`) work too, but their traffic enters through us-east.

A plain `modal deploy server/serve.py` updates only the `riposte` app. Redeploy every regional
app with its own `RIPOSTE_REGION` after a server change, or that region keeps the old model.
(Before December 2026, `RIPOSTE_REGION` pinned the `riposte` app itself; it now always creates
or updates `riposte-<region>`, and `riposte` stays in us-east.)

A pinned region can be short of GPUs: an `ap-south` H100 took about 20 minutes to schedule on
one try, far past the gateway's 5-minute cold-start hold. Check how quickly yours schedules
before routing live traffic to a scale-to-zero regional app.

Then point the gateway at it. `REGIONAL_UPSTREAMS` maps the Cloudflare continent the request
arrives from (`AF`, `AN`, `AS`, `EU`, `NA`, `OC`, `SA`, or `T1` for Tor) to a deployment URL; continents not in the
map use `UPSTREAM_URL`:

```bash
cd gateway
echo '{"AS": "https://<workspace>--riposte-ap-south-serve.ap-south.modal.run"}' \
  | npx wrangler secret put REGIONAL_UPSTREAMS
```

Each regional app scales to zero and cold-starts on its own, so the first call from a new
continent after idle waits for its own container. Measured from India (warm HTTP/2 request
to a CPU endpoint, December 2026): about 345 ms round trip to an unpinned container that
landed in eu-west, 255 ms to one pinned in us-east, 75 ms to an ap-south container behind
the ap-south ingress.

Measured cold start (one H100, BF16 weights and vLLM 0.21, December 2026): about 8 minutes on the very first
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
| `REGIONAL_UPSTREAMS` | Optional Worker secret | JSON map from Cloudflare continent code to a regional deployment's URL (see Regions). Invalid JSON is logged and ignored |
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
