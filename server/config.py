from __future__ import annotations

import json
import os

# FP8 weights (per-channel, dynamic per-token activations) of google/gemma-4-31B-it. Red Hat
# reports ~100% recovery on its text evals and 98.4% on BFCLv4; on one H100 it decodes ~1.5x
# faster than BF16 and leaves twice the KV cache room. Pinned so a re-upload cannot change
# what we serve.
MODEL = "RedHatAI/gemma-4-31B-it-FP8-dynamic"
MODEL_REVISION = "260f2143947c491ee6c2885706df5564d80473b7"
# Google's multi-token-prediction assistant: drafts tokens that the target verifies, sharing
# the target's KV cache.
DRAFT_MODEL = "google/gemma-4-31B-it-assistant"
DRAFT_REVISION = "627c5ec1458b9086b841a91e0512fd31fd2fbbf1"
NUM_SPECULATIVE_TOKENS = 4
SERVED_NAMES = ["gemma-4-31b", "google/gemma-4-31b-it", "google/gemma-4-31B-it"]
PORT = 8000

DEFAULT_REGION = "us-east"
# Modal ingress regions. A Function's routing region is fixed at its first deploy, so each
# region gets an app of its own.
ROUTING_REGIONS = ("us-east", "us-west", "eu-west", "ap-south")


def region() -> str:
    return os.environ.get("RIPOSTE_REGION") or DEFAULT_REGION


def app_name() -> str:
    r = region()
    return "riposte" if r == DEFAULT_REGION else f"riposte-{r}"


def routing_region() -> str | None:
    # us-east is Modal's default ingress; passing it explicitly would count as a change for
    # an app first deployed without it.
    r = region()
    return r if r in ROUTING_REGIONS and r != DEFAULT_REGION else None


def vllm_args(*, max_model_len: int = 32768) -> list[str]:
    return [
        MODEL,
        "--revision",
        MODEL_REVISION,
        "--served-model-name",
        *SERVED_NAMES,
        "--speculative-config",
        json.dumps({
            "method": "mtp",
            "model": DRAFT_MODEL,
            "revision": DRAFT_REVISION,
            "num_speculative_tokens": NUM_SPECULATIVE_TOKENS,
        }),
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
