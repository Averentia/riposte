from __future__ import annotations

import argparse
import statistics
import sys
from collections import defaultdict
from datetime import UTC, datetime, timedelta

from riposte_admin import d1, keys


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _create(args: argparse.Namespace) -> None:
    name = keys.validate_name(args.name)
    raw, key_id = keys.new_key(), keys.new_key_id()
    rows = d1.run(
        "INSERT INTO keys (id, name, key_hash, created_at) VALUES "
        f"('{key_id}', '{name}', '{keys.hash_key(raw)}', '{_now()}') RETURNING id"
    )
    if [r.get("id") for r in rows] != [key_id]:
        sys.exit("error: key was not stored; nothing issued")
    print(f"id:  {key_id}\nkey: {raw}\nStore this key now; it cannot be shown again.")


def _list(_: argparse.Namespace) -> None:
    rows = d1.run("SELECT id, name, created_at, revoked_at FROM keys ORDER BY created_at")
    print(f"{'ID':<17}{'NAME':<30}{'CREATED':<26}STATUS")
    for r in rows:
        status = f"revoked {r['revoked_at']}" if r["revoked_at"] else "active"
        print(f"{r['id']:<17}{r['name']:<30}{r['created_at']:<26}{status}")


def _revoke(args: argparse.Namespace) -> None:
    if not keys.KEY_ID_RE.fullmatch(args.key_id):
        sys.exit(f"invalid key id {args.key_id!r}; expected key_ plus 12 hex characters")
    rows = d1.run(
        f"UPDATE keys SET revoked_at = '{_now()}' "
        f"WHERE id = '{args.key_id}' AND revoked_at IS NULL RETURNING id"
    )
    if not rows:
        sys.exit(f"no active key {args.key_id}")
    print(f"revoked {args.key_id}")


def _usage(args: argparse.Namespace) -> None:
    if not 1 <= args.days <= 3650:
        sys.exit("--days must be between 1 and 3650")
    since = (datetime.now(UTC) - timedelta(days=args.days - 1)).strftime("%Y-%m-%dT00:00:00.000Z")
    rows = d1.run(
        "SELECT k.id AS key_id, k.name AS name, substr(u.ts, 1, 10) AS day, "
        "u.prompt_tokens, u.cached_tokens, u.completion_tokens, u.ttft_ms "
        f"FROM usage u JOIN keys k ON k.id = u.key_id WHERE u.ts >= '{since}' "
        "ORDER BY day, k.id"
    )
    groups: dict[tuple[str, str, str], list[dict]] = defaultdict(list)
    for r in rows:
        groups[(r["day"], r["key_id"], r["name"])].append(r)

    print(f"{'DAY':<12}{'KEY':<17}{'NAME':<24}{'REQS':>6}{'PROMPT':>10}{'CACHED':>10}"
          f"{'COMPL':>10}{'TTFT_MED':>10}")
    for (day, key_id, name), grp in sorted(groups.items()):
        ttfts = [r["ttft_ms"] for r in grp if r["ttft_ms"] is not None]
        median = f"{statistics.median(ttfts):g}" if ttfts else "-"
        total = {c: sum(r[c] or 0 for r in grp)
                 for c in ("prompt_tokens", "cached_tokens", "completion_tokens")}
        print(f"{day:<12}{key_id:<17}{name:<24}{len(grp):>6}{total['prompt_tokens']:>10}"
              f"{total['cached_tokens']:>10}{total['completion_tokens']:>10}{median:>10}")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(prog="riposte_admin")
    sub = parser.add_subparsers(dest="command", required=True)
    create = sub.add_parser("create", help="issue a new key")
    create.add_argument("--name", required=True)
    create.set_defaults(func=_create)
    sub.add_parser("list", help="list keys").set_defaults(func=_list)
    revoke = sub.add_parser("revoke", help="revoke a key")
    revoke.add_argument("key_id")
    revoke.set_defaults(func=_revoke)
    usage = sub.add_parser("usage", help="per key per day usage")
    usage.add_argument("--days", type=int, default=7)
    usage.set_defaults(func=_usage)

    args = parser.parse_args(argv)
    try:
        args.func(args)
    except (ValueError, RuntimeError) as exc:
        sys.exit(f"error: {exc}")


if __name__ == "__main__":
    main()
