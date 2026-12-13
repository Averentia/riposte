"""Simulate a phone call against an OpenAI-compatible endpoint and report TTFT per turn."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import statistics
import sys
import time
from dataclasses import dataclass

import openai

CALLER_LINES = [
    "Hi, I'd like to book an appointment for tomorrow morning.",
    "It's for a first visit, so I'm not sure how long it takes.",
    "Can someone call me back if the time changes?",
    "I'm in the north part of town, close to the station.",
    "What times do you have before ten?",
    "Nine fifteen works for me.",
    "Is there a fee for the appointment?",
    "Do I need to bring anything with me?",
    "Can you send me a confirmation by text message?",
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
    known = [t for t in turns if t.prompt_tokens is not None]
    prompt = sum(t.prompt_tokens for t in known)
    cached = sum(t.cached_tokens or 0 for t in known)
    return {
        "first_turn_ms": first,
        "later_median_ms": statistics.median(later) if later else None,
        "cache_hit_pct": round(100 * cached / prompt, 1) if prompt else None,
        "protocols": sorted({t.protocol for t in turns}),
    }


def synthetic_prompt() -> str:
    parts = [
        "You are a phone assistant for a customer support line that books appointments. "
        "Speak briefly, in plain sentences, and never read out lists or markdown."
    ]
    for i in range(1, 51):
        parts.append(
            f"Rule {i}: when the caller raises topic {i}, confirm the details they gave, "
            f"ask at most one clarifying question, and keep the reply under two sentences. "
            f"Policy note {i}: opening hours, cancellation windows and confirmation "
            f"messages for service {i} follow the standard schedule."
        )
    return "\n".join(parts)


def build_client(base_url: str, api_key: str, baseline: bool) -> openai.AsyncOpenAI:
    if baseline:
        return openai.AsyncOpenAI(base_url=base_url, api_key=api_key)
    # openai 3.x runs on httpx2, so take the types from the SDK rather than importing httpx.
    Limits = type(openai.DEFAULT_CONNECTION_LIMITS)
    Timeout = type(openai.DEFAULT_TIMEOUT)
    http_client = openai.DefaultAsyncHttpxClient(
        http2=True,
        limits=Limits(max_connections=100, max_keepalive_connections=20, keepalive_expiry=300.0),
        timeout=Timeout(60.0, connect=3.0),
    )
    return openai.AsyncOpenAI(
        base_url=base_url, api_key=api_key, http_client=http_client, max_retries=0
    )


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
    # vLLM omits prompt_tokens_details when nothing was cached.
    cached = (getattr(details, "cached_tokens", None) or 0) if usage else None
    result = TurnResult(
        turn=turn,
        ttft_ms=ttft,
        prompt_tokens=usage.prompt_tokens if usage else None,
        cached_tokens=cached,
        protocol=protocol,
    )
    reply: dict = {"role": "assistant", "content": "".join(text)}
    if calls:
        reply["tool_calls"] = [calls[i] for i in sorted(calls)]
    return result, reply


async def run(args: argparse.Namespace) -> list[TurnResult]:
    system = _read(args.prompt) if args.prompt else synthetic_prompt()
    tools = json.loads(_read(args.tools)) if args.tools else None
    client = build_client(args.base_url, os.environ["RIPOSTE_API_KEY"], args.baseline)
    messages: list[dict] = [{"role": "system", "content": system}]
    results = []
    try:
        if not args.baseline:
            warm = {"model": args.model, "max_tokens": 1,
                    "messages": messages + [{"role": "user", "content": "Hello."}]}
            if tools:
                warm["tools"] = tools
            # The gateway holds a cold start silently for up to 300 s, and an SDK retry
            # would open a second gateway request.
            try:
                await client.with_options(timeout=310, max_retries=0).chat.completions.create(**warm)
            except Exception as e:
                print(f"warm-up failed: {type(e).__name__}: {e}", file=sys.stderr)

        for n in range(1, args.turns + 1):
            if n > 1:
                await asyncio.sleep(args.gap)
            messages.append({"role": "user", "content": CALLER_LINES[(n - 1) % len(CALLER_LINES)]})
            try:
                result, reply = await run_turn(client, args.model, messages, tools, n)
            except Exception as e:
                print(f"turn {n} failed: {type(e).__name__}: {e}", file=sys.stderr)
                results.append(TurnResult(n, None, None, None, "-"))
                messages.pop()
                continue
            results.append(result)
            messages.append(reply)
            # A tool call must be followed by a tool result or the next request is rejected.
            for call in reply.get("tool_calls", []):
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": "{}"})
    finally:
        await client.close()
    return results


def _read(path: str) -> str:
    with open(path, encoding="utf-8") as f:
        return f.read()


def _num(value: int | None) -> str:
    return "-" if value is None else str(value)


def print_report(results: list[TurnResult]) -> None:
    print(f"{'turn':>4} {'ttft_ms':>9} {'prompt':>8} {'cached':>8}  protocol")
    for t in results:
        ttft = "-" if t.ttft_ms is None else f"{t.ttft_ms:.0f}"
        print(f"{t.turn:>4} {ttft:>9} {_num(t.prompt_tokens):>8} {_num(t.cached_tokens):>8}  "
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
    args = p.parse_args()
    if not os.environ.get("RIPOSTE_API_KEY"):
        sys.exit("RIPOSTE_API_KEY is not set")
    print_report(asyncio.run(run(args)))


if __name__ == "__main__":
    main()
