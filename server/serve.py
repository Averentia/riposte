"""Riposte inference server: stock vLLM OpenAI server for Gemma 4 31B on Modal.

Deploy from the repo root with `modal deploy server/serve.py`; set RIPOSTE_REGION to deploy
a regional copy as its own app (see docs/operating.md).
"""

from __future__ import annotations

import subprocess

import modal

import config

VLLM_VERSION = "0.35.0"

image = (
    modal.Image.from_registry("nvidia/cuda:12.9.0-devel-ubuntu22.04", add_python="3.12")
    .uv_pip_install(f"vllm=={VLLM_VERSION}", "transformers==5.25.1", "huggingface-hub")
    .add_local_python_source("config")
)

app = modal.App(config.app_name())


@app.function(
    image=image,
    # H200 decodes ~25% faster here for ~15% more per hour; H100 keeps a pinned region
    # schedulable when no H200 is free.
    gpu=["H200", "H100"],
    scaledown_window=300,
    max_containers=1,
    timeout=3600,
    region=config.region(),
    **({"routing_region": config.routing_region()} if config.routing_region() else {}),
    volumes={
        "/root/.cache/huggingface": modal.Volume.from_name(
            "riposte-hf-cache", create_if_missing=True
        ),
        "/root/.cache/vllm": modal.Volume.from_name("riposte-vllm-cache", create_if_missing=True),
    },
    secrets=[modal.Secret.from_name("hf-token")],
)
@modal.concurrent(max_inputs=16)
# requires_proxy_auth: only the gateway, holding Modal-Key/Modal-Secret, may reach vLLM.
@modal.web_server(port=config.PORT, startup_timeout=900, requires_proxy_auth=True)
def serve() -> None:
    subprocess.Popen(["vllm", "serve", *config.vllm_args()])
