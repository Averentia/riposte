from __future__ import annotations

import json
import os

MODEL = "google/gemma-4-31B-it"
SERVED_NAMES = ["gemma-4-31b", "google/gemma-4-31b-it", "google/gemma-4-31B-it"]
PORT = 8000


def region() -> str | None:
    return os.environ.get("RIPOSTE_REGION") or None


def vllm_args(*, max_model_len: int = 32768) -> list[str]:
    # No --quantization fp8: unverified for Gemma 4, so weights stay BF16 (~59 GB on one H100).
    return [
        MODEL,
        "--served-model-name",
        *SERVED_NAMES,
        "--enable-prefix-caching",
        "--enable-prompt-tokens-details",
        "--enable-auto-tool-choice",
        "--tool-call-parser",
        "gemma4",
        "--reasoning-parser",
        "gemma4",
        "--default-chat-template-kwargs",
        json.dumps({"enable_thinking": False}),
        "--kv-cache-dtype",
        "fp8",
        "--async-scheduling",
        "--limit-mm-per-prompt",
        json.dumps({"image": 0, "video": 0, "audio": 0}),
        "--max-model-len",
        str(max_model_len),
        "--tensor-parallel-size",
        "1",
        "--host",
        "0.0.0.0",
        "--port",
        str(PORT),
    ]
