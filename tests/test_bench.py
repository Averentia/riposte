from __future__ import annotations

from ttft import TurnResult, summarize


def _turn(n, ttft, prompt=None, cached=None, protocol="HTTP/2"):
    return TurnResult(turn=n, ttft_ms=ttft, prompt_tokens=prompt, cached_tokens=cached, protocol=protocol)


def test_first_and_later_median():
    turns = [_turn(i + 1, ms) for i, ms in enumerate([400, 90, 80, 100])]
    s = summarize(turns)
    assert s["first_turn_ms"] == 400
    assert s["later_median_ms"] == 90


def test_cache_hit_pct():
    turns = [_turn(1, 100, 1000, 900), _turn(2, 100, 1000, 1000)]
    assert summarize(turns)["cache_hit_pct"] == 95.0


def test_none_ttft_excluded_from_median():
    turns = [_turn(1, 400), _turn(2, None), _turn(3, 80), _turn(4, 120)]
    assert summarize(turns)["later_median_ms"] == 100


def test_cache_hit_skips_unknown_and_empty():
    assert summarize([_turn(1, 100)])["cache_hit_pct"] is None
    turns = [_turn(1, 100, None, None), _turn(2, 100, 500, 250)]
    assert summarize(turns)["cache_hit_pct"] == 50.0


def test_missing_cached_with_known_prompt_counts_as_zero():
    turns = [_turn(1, 100, 1000, 0), _turn(2, 100, 1000, None), _turn(3, 100, 1000, 1000)]
    assert summarize(turns)["cache_hit_pct"] == 33.3


def test_protocols_deduped_sorted():
    turns = [_turn(1, 1, protocol="HTTP/2"), _turn(2, 1, protocol="HTTP/2"), _turn(3, 1, protocol="HTTP/1.1")]
    assert summarize(turns)["protocols"] == ["HTTP/1.1", "HTTP/2"]


def test_tuned_path_against_fake_server(monkeypatch):
    import argparse
    import asyncio
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    import ttft

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            base = {"id": "c", "object": "chat.completion.chunk", "created": 0, "model": "m"}
            chunks = [
                {**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}}]},
                {**base, "choices": [{"index": 0, "delta": {"content": "Hi"}}]},
                {**base, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
                {**base, "choices": [], "usage": {
                    "prompt_tokens": 1000, "completion_tokens": 1, "total_tokens": 1001,
                    "prompt_tokens_details": {"cached_tokens": 800}}},
            ]
            for c in chunks:
                self.wfile.write(f"data: {json.dumps(c)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("RIPOSTE_API_KEY", "test")
    args = argparse.Namespace(
        base_url=f"http://127.0.0.1:{server.server_port}/v1", model="m", prompt=None,
        tools=None, turns=2, gap=0.0, baseline=False,
    )
    try:
        results = asyncio.run(ttft.run(args))
    finally:
        server.shutdown()
    assert len(results) == 2
    assert all(r.ttft_ms is not None and r.protocol for r in results)
    assert all(r.prompt_tokens == 1000 and r.cached_tokens == 800 for r in results)
    assert summarize(results)["cache_hit_pct"] == 80.0


def test_warm_up_failure_is_reported_and_turns_still_run(monkeypatch, capsys):
    import argparse
    import asyncio
    import json
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    import ttft

    seen = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            seen.append(1)
            if len(seen) == 1:
                self.send_response(500)
                self.send_header("Content-Length", "0")
                self.send_header("Connection", "close")
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            base = {"id": "c", "object": "chat.completion.chunk", "created": 0, "model": "m"}
            chunks = [
                {**base, "choices": [{"index": 0, "delta": {"content": "Hi"}}]},
                {**base, "choices": [], "usage": {
                    "prompt_tokens": 100, "completion_tokens": 1, "total_tokens": 101,
                    "prompt_tokens_details": None}},
            ]
            for c in chunks:
                self.wfile.write(f"data: {json.dumps(c)}\n\n".encode())
            self.wfile.write(b"data: [DONE]\n\n")

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("RIPOSTE_API_KEY", "test")
    args = argparse.Namespace(
        base_url=f"http://127.0.0.1:{server.server_port}/v1", model="m", prompt=None,
        tools=None, turns=1, gap=0.0, baseline=False,
    )
    try:
        results = asyncio.run(ttft.run(args))
    finally:
        server.shutdown()
    assert "warm-up failed" in capsys.readouterr().err
    assert len(seen) == 2
    assert results[0].prompt_tokens == 100 and results[0].cached_tokens == 0
    assert summarize(results)["cache_hit_pct"] == 0.0
    ttft.print_report(results)
    row = capsys.readouterr().out.splitlines()[1].split()
    assert row[2:4] == ["100", "0"]
