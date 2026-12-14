from __future__ import annotations

import ast
import json
from pathlib import Path

import config


def _after(args: list[str], flag: str) -> str:
    return args[args.index(flag) + 1]


def test_vllm_args_pins_voice_defaults():
    args = config.vllm_args()
    assert args[0] == "RedHatAI/gemma-4-31B-it-FP8-dynamic"
    assert _after(args, "--revision") == config.MODEL_REVISION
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
    assert json.loads(_after(args, "--speculative-config")) == {
        "method": "mtp",
        "model": "google/gemma-4-31B-it-assistant",
        "revision": config.DRAFT_REVISION,
        "num_speculative_tokens": 4,
    }


def test_max_model_len_override():
    args = config.vllm_args(max_model_len=8192)
    assert _after(args, "--max-model-len") == "8192"


def test_default_region_keeps_the_original_app(monkeypatch):
    for value in (None, ""):
        if value is None:
            monkeypatch.delenv("RIPOSTE_REGION", raising=False)
        else:
            monkeypatch.setenv("RIPOSTE_REGION", value)
        assert config.region() == "us-east"
        assert config.app_name() == "riposte"
        assert config.routing_region() is None


def test_regional_deploy_gets_its_own_app_and_ingress(monkeypatch):
    monkeypatch.setenv("RIPOSTE_REGION", "ap-south")
    assert config.region() == "ap-south"
    assert config.app_name() == "riposte-ap-south"
    assert config.routing_region() == "ap-south"


def test_region_without_modal_ingress_routes_through_us_east(monkeypatch):
    monkeypatch.setenv("RIPOSTE_REGION", "eu-north")
    assert config.app_name() == "riposte-eu-north"
    assert config.routing_region() is None


def _literal(node: ast.expr) -> object:
    try:
        return ast.literal_eval(node)
    except ValueError:
        return None


def _decorator_keywords(name: str) -> dict[str, object]:
    tree = ast.parse((Path(__file__).parent.parent / "server" / "serve.py").read_text())
    fn = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "serve")
    for dec in fn.decorator_list:
        if isinstance(dec, ast.Call) and ast.unparse(dec.func).endswith(name):
            return {k.arg: _literal(k.value) for k in dec.keywords if k.arg}
    raise AssertionError(f"no @{name} decorator on serve()")


def test_gpu_capped_at_one_container():
    assert _decorator_keywords("app.function")["max_containers"] == 1


def test_gpu_prefers_h200_and_falls_back_to_h100():
    assert _decorator_keywords("app.function")["gpu"] == ["H200", "H100"]


def test_web_server_requires_proxy_auth():
    assert _decorator_keywords("web_server")["requires_proxy_auth"] is True
