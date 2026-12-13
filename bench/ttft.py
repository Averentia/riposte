"""Simulate a phone call against an OpenAI-compatible endpoint and report TTFT per turn."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import statistics
import time
from dataclasses import dataclass

import httpx
import openai

CALLER_LINES = [
    "Hi, I'd like to book a blood test for tomorrow morning.",
    "It's for a full health checkup, fasting.",
    "Can someone come to my home to collect the sample?",
    "I'm in the south part of the city, near the main market.",
    "What time slots do you have before ten?",
    "Seven thirty works for me.",
    "How much will that cost in total?",
    "Do I need to bring anything or prepare in advance?",
    "Can I get the report on WhatsApp?",
    "Great, please confirm the booking. Thank you.",
]


@dataclass
class TurnResult:
    turn: int
    ttft_ms: float | None
    prompt_tokens: int | None
    cached_tokens: int | None
    protocol: str


def summarize(turns: list[TurnResult]) -> dict:
    first = turns[0].ttft_ms if turns else None
    later = [t.ttft_ms for t in turns[1:] if t.ttft_ms is not None]
    known = [t for t in turns if t.prompt_tokens is not None and t.cached_tokens is not None]
    prompt = sum(t.prompt_tokens for t in known)
    cached = sum(t.cached_tokens for t in known)
    return {
        "first_turn_ms": first,
        "later_median_ms": statistics.median(later) if later else None,
        "cache_hit_pct": round(100 * cached / prompt, 1) if prompt else None,
        "protocols": sorted({t.protocol for t in turns}),
    }


def synthetic_prompt() -> str:
    parts = [
        "You are a voice assistant for a diagnostics lab taking phone calls. Speak briefly, "
        "in plain sentences, and never read out lists or markdown."
    ]
    for i in range(1, 51):
        parts.append(
            f"Rule {i}: when the caller raises topic {i}, confirm the details they gave, "
            f"ask at most one clarifying question, and keep the reply under two sentences. "
            f"Policy note {i}: sample collection windows, fasting requirements and report "
            f"turnaround for panel {i} follow the standard lab schedule."
        )
    return "\n".join(parts)


def build_client(base_url: str, api_key: str, baseline: bool) -> openai.AsyncOpenAI:
    if baseline:
        return openai.AsyncOpenAI(base_url=base_url, api_key=api_key)
    http_client = openai.DefaultAsyncHttpxClient(
        http2=True,
        limits=httpx.Limits(
            max_connections=100, max_keepalive_connections=20, keepalive_expiry=300.0
        ),
        timeout=httpx.Timeout(60.0, connect=3.0),
    )
    return openai.AsyncOpenAI(base_url=base_url, api_key=api_key, http_client=http_client)


async def run_turn(
    client: openai.AsyncOpenAI, model: str, messages: list[dict], tools: list | None, turn: int
) -> tuple[TurnResult, dict]:
    kwargs: dict = {
        "model": model,
        "messages": messages,
        "stream": True,
        "stream_options": {"include_usage": True},
    }
    if tools:
        kwargs["tools"] = tools
    text: list[str] = []
    calls: dict[int, dict] = {}
    ttft = None
    usage = None
    start = time.perf_counter()
    async with client.chat.completions.with_streaming_response.create(**kwargs) as resp:
        protocol = resp.http_response.http_version
        async for chunk in await resp.parse():
            if chunk.usage:
                usage = chunk.usage
            if not chunk.choices:
                continue
            delta = chunk.choices[0].delta
            if ttft is None and (delta.content or delta.tool_calls):
                ttft = (time.perf_counter() - start) * 1000
            if delta.content:
                text.append(delta.content)
            for tc in delta.tool_calls or []:
                c = calls.setdefault(
                    tc.index, {"id": "", "type": "function", "function": {"name": "", "arguments": ""}}
                )
                c["id"] = tc.id or c["id"]
                if tc.function:
                    c["function"]["name"] += tc.function.name or ""
                    c["function"]["arguments"] += tc.function.arguments or ""
    details = getattr(usage, "prompt_tokens_details", None)
    result = TurnResult(
        turn=turn,
        ttft_ms=ttft,
        prompt_tokens=usage.prompt_tokens if usage else None,
        cached_tokens=getattr(details, "cached_tokens", None),
        protocol=protocol,
    )
    reply: dict = {"role": "assistant", "content": "".join(text) or None}
    if calls:
        reply["tool_calls"] = [calls[i] for i in sorted(calls)]
    return result, reply


async def run(args: argparse.Namespace) -> list[TurnResult]:
    system = open(args.prompt).read() if args.prompt else synthetic_prompt()
    tools = json.load(open(args.tools)) if args.tools else None
    client = build_client(args.base_url, os.environ["RIPOSTE_API_KEY"], args.baseline)
    messages: list[dict] = [{"role": "system", "content": system}]

    if not args.baseline:
        warm = {"model": args.model, "messages": messages + [{"role": "user", "content": "Hello."}],
                "max_tokens": 1}
        if tools:
            warm["tools"] = tools
        await client.chat.completions.create(**warm)

    results = []
    for n in range(1, args.turns + 1):
        if n > 1:
            await asyncio.sleep(args.gap)
        messages.append({"role": "user", "content": CALLER_LINES[(n - 1) % len(CALLER_LINES)]})
        result, reply = await run_turn(client, args.model, messages, tools, n)
        results.append(result)
        messages.append(reply)
        # A tool call must be followed by a tool result or the next request is rejected.
        for call in reply.get("tool_calls", []):
            messages.append({"role": "tool", "tool_call_id": call["id"], "content": "{}"})
    await client.close()
    return results


def print_report(results: list[TurnResult]) -> None:
    print(f"{'turn':>4} {'ttft_ms':>9} {'prompt':>8} {'cached':>8}  protocol")
    for t in results:
        ttft = "-" if t.ttft_ms is None else f"{t.ttft_ms:.0f}"
        print(f"{t.turn:>4} {ttft:>9} {t.prompt_tokens or '-':>8} {t.cached_tokens or '-':>8}  "
              f"{t.protocol}")
    for key, value in summarize(results).items():
        print(f"{key}: {value}")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--base-url", required=True)
    p.add_argument("--model", required=True)
    p.add_argument("--prompt", help="text file with the system prompt")
    p.add_argument("--tools", help="JSON file with a list of OpenAI-format tools")
    p.add_argument("--turns", type=int, default=10)
    p.add_argument("--gap", type=float, default=6.0, help="seconds between turns")
    p.add_argument("--baseline", action="store_true", help="SDK defaults, no warm-up")
    print_report(asyncio.run(run(p.parse_args())))


if __name__ == "__main__":
    main()
