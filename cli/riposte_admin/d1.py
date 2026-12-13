from __future__ import annotations

import json
import subprocess
from pathlib import Path

TIMEOUT_S = 120
GATEWAY_DIR = Path(__file__).resolve().parents[2] / "gateway"


def run(sql: str, *, database: str = "riposte", remote: bool = True) -> list[dict]:
    cmd = ["npx", "wrangler", "d1", "execute", database]
    if remote:
        cmd.append("--remote")
    cmd += ["--json", "--command", sql]
    try:
        proc = subprocess.run(cmd, cwd=GATEWAY_DIR, capture_output=True, text=True, timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"wrangler timed out after {TIMEOUT_S}s") from None
    except OSError as exc:
        raise RuntimeError(f"could not run npx wrangler: {exc}") from exc
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"wrangler exited {proc.returncode}")
    try:
        results = json.loads(proc.stdout)
    except json.JSONDecodeError:
        raise RuntimeError(f"wrangler printed non-JSON output: {proc.stdout[:200]!r}") from None
    if isinstance(results, dict) and "error" in results:
        raise RuntimeError(f"wrangler error: {json.dumps(results['error'])[:300]}")
    if not isinstance(results, list):
        raise RuntimeError(f"unexpected wrangler output: {proc.stdout[:200]!r}")
    rows: list[dict] = []
    for result in results:
        if not isinstance(result, dict) or result.get("success") is False:
            raise RuntimeError(f"D1 statement failed: {json.dumps(result)[:300]}")
        rows.extend(result.get("results", []))
    return rows
