from __future__ import annotations

import re

import pytest

from riposte_admin import __main__ as cli
from riposte_admin import keys


def test_hash_key_matches_gateway_vector():
    raw = "rpst_" + "0" * 48
    assert keys.hash_key(raw) == "8fdd4bb179ef67545d30054d50da2254cbf43dd6e98bb70fd3bf0137744fe2af"


def test_new_key_format_and_uniqueness():
    a, b = keys.new_key(), keys.new_key()
    assert re.fullmatch(r"rpst_[0-9a-f]{48}", a)
    assert a != b


def test_new_key_id_format():
    assert re.fullmatch(r"key_[0-9a-f]{12}", keys.new_key_id())


@pytest.mark.parametrize("bad", ["a'; drop table keys;--", "", "x" * 65])
def test_validate_name_rejects(bad):
    with pytest.raises(ValueError):
        keys.validate_name(bad)


def test_validate_name_accepts():
    assert keys.validate_name("Acme voice_bot-1.2") == "Acme voice_bot-1.2"
    assert keys.validate_name("x" * 64) == "x" * 64


def test_revoke_rejects_malformed_id(monkeypatch):
    monkeypatch.setattr(cli.d1, "run", lambda *a, **k: pytest.fail("must not reach D1"))
    with pytest.raises(SystemExit):
        cli.main(["revoke", "key_1'; drop table keys;--"])


def test_create_never_puts_raw_key_in_sql(monkeypatch, capsys):
    sent: list[str] = []

    def fake_run(sql, **k):
        sent.append(sql)
        return [{"id": re.search(r"key_[0-9a-f]{12}", sql).group(0)}]

    monkeypatch.setattr(cli.d1, "run", fake_run)
    cli.main(["create", "--name", "Acme"])
    out = capsys.readouterr().out
    raw = re.search(r"rpst_[0-9a-f]{48}", out).group(0)
    assert raw not in sent[0]
    assert keys.hash_key(raw) in sent[0]


def test_median_ttft_in_usage(monkeypatch, capsys):
    rows = [
        {"key_id": "key_a", "name": "A", "day": "2026-12-13", "ttft_ms": t,
         "prompt_tokens": 10, "cached_tokens": 5, "completion_tokens": 2}
        for t in (100, 300, 200, None)
    ]
    monkeypatch.setattr(cli.d1, "run", lambda sql, **k: rows)
    cli.main(["usage", "--days", "7"])
    line = [ln for ln in capsys.readouterr().out.splitlines() if "key_a" in ln][0]
    assert line.split()[-1] == "200"
    assert "4" in line.split()


def test_create_prints_no_key_when_insert_returns_nothing(monkeypatch, capsys):
    monkeypatch.setattr(cli.d1, "run", lambda sql, **k: [])
    with pytest.raises(SystemExit):
        cli.main(["create", "--name", "Acme"])
    assert "rpst_" not in capsys.readouterr().out


@pytest.mark.parametrize("days", ["0", "-1", "3651", "99999999999"])
def test_usage_rejects_out_of_range_days(monkeypatch, days):
    monkeypatch.setattr(cli.d1, "run", lambda sql, **k: pytest.fail("queried"))
    with pytest.raises(SystemExit) as exc:
        cli.main(["usage", "--days", days])
    assert "--days must be between 1 and 3650" in str(exc.value)
