from __future__ import annotations

import ast
import json
from pathlib import Path

import config


def _after(args: list[str], flag: str) -> str:
    return args[args.index(flag) + 1]


def test_vllm_args_pins_voice_defaults():
    args = config.vllm_args()
    assert args[0] == "google/gemma-4-31B-it"
    i = args.index("--served-model-name")
    assert args[i + 1 : i + 4] == [
        "gemma-4-31b",
        "google/gemma-4-31b-it",
        "google/gemma-4-31B-it",
    ]
    for flag in (
        "--enable-prefix-caching",
        "--enable-prompt-tokens-details",
        "--enable-auto-tool-choice",
        "--async-scheduling",
    ):
        assert flag in args
    assert _after(args, "--tool-call-parser") == "gemma4"
    assert _after(args, "--reasoning-parser") == "gemma4"
    assert json.loads(_after(args, "--default-chat-template-kwargs")) == {
        "enable_thinking": False
    }
    assert _after(args, "--kv-cache-dtype") == "fp8"
    assert json.loads(_after(args, "--limit-mm-per-prompt")) == {
        "image": 0,
        "video": 0,
        "audio": 0,
    }
    assert _after(args, "--max-model-len") == "32768"
    assert _after(args, "--tensor-parallel-size") == "1"
    assert _after(args, "--host") == "0.0.0.0"
    assert _after(args, "--port") == "8000"
    assert "--quantization" not in args


def test_max_model_len_override():
    args = config.vllm_args(max_model_len=8192)
    assert _after(args, "--max-model-len") == "8192"


def test_region_defaults_to_none(monkeypatch):
    monkeypatch.delenv("RIPOSTE_REGION", raising=False)
    assert config.region() is None
    monkeypatch.setenv("RIPOSTE_REGION", "")
    assert config.region() is None
    monkeypatch.setenv("RIPOSTE_REGION", "us-east")
    assert config.region() == "us-east"


def _decorator_keywords(name: str) -> dict[str, object]:
    tree = ast.parse((Path(__file__).parent.parent / "server" / "serve.py").read_text())
    fn = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "serve")
    for dec in fn.decorator_list:
        if isinstance(dec, ast.Call) and ast.unparse(dec.func).endswith(name):
            return {k.arg: ast.literal_eval(k.value) for k in dec.keywords
                    if k.arg and isinstance(k.value, ast.Constant)}
    raise AssertionError(f"no @{name} decorator on serve()")


def test_gpu_capped_at_one_container():
    assert _decorator_keywords("app.function")["max_containers"] == 1


def test_web_server_requires_proxy_auth():
    assert _decorator_keywords("web_server")["requires_proxy_auth"] is True
