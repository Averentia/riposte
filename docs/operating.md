# Operating Riposte

Commands run from the repo root unless noted. The admin CLI calls `wrangler`, so run
`npx wrangler login` once first.

## Keys

```bash
uv run python -m riposte_admin create --name acme-prod   # prints the key once
uv run python -m riposte_admin list
uv run python -m riposte_admin revoke KEY_ID
```

Keys look like `rpst_` followed by 48 hex characters. Only a hash is stored, so a
lost key cannot be recovered: revoke it and create another.

## Usage

```bash
uv run python -m riposte_admin usage --days 7
```

Reports requests, tokens, cached tokens and timings per key. The gateway stores counts
and timings only, never prompt or completion text.

## Always-on instead of scale-to-zero

By default the GPU shuts down after five idle minutes (`scaledown_window=300` in
`server/serve.py`), so the first request after idle waits for a cold start. To keep one
container running, add `min_containers=1` to the `@app.function(...)` arguments and
redeploy:

```bash
modal deploy server/serve.py
```

You pay for the GPU while it is up. Remove the argument to return to scale-to-zero.

## Pinning a region

Set `RIPOSTE_REGION` when deploying to run the GPU in a given Modal region:

```bash
RIPOSTE_REGION=us-east modal deploy server/serve.py
```

Pick a region close to your gateway users' voice infrastructure. Unset the variable for
no preference.

Measured cold start: _to be filled at deploy_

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
| `UPSTREAM_URL` | `gateway/wrangler.toml` `[vars]` | Copy the exact URL `modal deploy` prints (`https://<workspace>--riposte-serve.<region>.modal.run`); a wrong one gives 503 `upstream_unavailable` and errors in `npx wrangler tail` |
| `MODAL_KEY`, `MODAL_SECRET` | Worker secrets | Never commit them |
| Rate limit | `gateway/wrangler.toml` `[[ratelimits]]` | 60 requests per 60 seconds per key |
| Cold-start hold | `gateway/src/index.ts` | 5 minutes, then 503 `upstream_unavailable` |

## Review log

_filled before publication_
