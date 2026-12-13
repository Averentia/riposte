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
    turns = [_turn(1, 100, 1000, None), _turn(2, 100, 500, 250)]
    assert summarize(turns)["cache_hit_pct"] == 50.0


def test_protocols_deduped_sorted():
    turns = [_turn(1, 1, protocol="HTTP/2"), _turn(2, 1, protocol="HTTP/2"), _turn(3, 1, protocol="HTTP/1.1")]
    assert summarize(turns)["protocols"] == ["HTTP/1.1", "HTTP/2"]
