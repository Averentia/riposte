from __future__ import annotations

import json
import subprocess
from pathlib import Path

import pytest

from riposte_admin import d1


def _fake(returncode: int, stdout: str = "", stderr: str = ""):
    calls: list[tuple] = []

    def run(cmd, **kwargs):
        calls.append((cmd, kwargs))
        return subprocess.CompletedProcess(cmd, returncode, stdout, stderr)

    return run, calls


def test_run_returns_rows_and_invokes_wrangler(monkeypatch):
    out = json.dumps([{"results": [{"id": "key_a"}], "success": True}])
    fake, calls = _fake(0, out)
    monkeypatch.setattr(d1.subprocess, "run", fake)
    assert d1.run("SELECT 1") == [{"id": "key_a"}]
    cmd, kwargs = calls[0]
    assert cmd == ["npx", "wrangler", "d1", "execute", "riposte", "--remote", "--json",
                   "--command", "SELECT 1"]
    assert Path(kwargs["cwd"]).name == "gateway"
    assert Path(kwargs["cwd"]).is_dir()


def test_run_local_omits_remote(monkeypatch):
    fake, calls = _fake(0, json.dumps([{"results": []}]))
    monkeypatch.setattr(d1.subprocess, "run", fake)
    d1.run("SELECT 1", remote=False)
    assert "--remote" not in calls[0][0]


def test_run_raises_with_stderr(monkeypatch):
    fake, _ = _fake(1, "", "boom")
    monkeypatch.setattr(d1.subprocess, "run", fake)
    with pytest.raises(RuntimeError, match="boom"):
        d1.run("SELECT 1")


@pytest.mark.parametrize("stdout", [
    json.dumps({"error": {"text": "bad"}}),
    json.dumps([{"success": False, "results": []}]),
    "Proxy environment variables detected\n[]",
    json.dumps("str"),
])
def test_run_rejects_bad_json_output(monkeypatch, stdout):
    fake, _ = _fake(0, stdout)
    monkeypatch.setattr(d1.subprocess, "run", fake)
    with pytest.raises(RuntimeError):
        d1.run("SELECT 1")


@pytest.mark.parametrize("exc", [FileNotFoundError("npx"), subprocess.TimeoutExpired("npx", 120)])
def test_run_wraps_spawn_failures(monkeypatch, exc):
    def boom(*a, **k):
        raise exc

    monkeypatch.setattr(d1.subprocess, "run", boom)
    with pytest.raises(RuntimeError):
        d1.run("SELECT 1")


def test_run_passes_timeout(monkeypatch):
    fake, calls = _fake(0, "[]")
    monkeypatch.setattr(d1.subprocess, "run", fake)
    d1.run("SELECT 1")
    assert calls[0][1]["timeout"] > 0
