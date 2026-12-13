from __future__ import annotations

import json
import subprocess
from pathlib import Path

GATEWAY_DIR = Path(__file__).resolve().parents[2] / "gateway"


def run(sql: str, *, database: str = "riposte", remote: bool = True) -> list[dict]:
    cmd = ["npx", "wrangler", "d1", "execute", database]
    if remote:
        cmd.append("--remote")
    cmd += ["--json", "--command", sql]
    proc = subprocess.run(cmd, cwd=GATEWAY_DIR, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or f"wrangler exited {proc.returncode}")
    return [row for result in json.loads(proc.stdout) for row in result.get("results", [])]
