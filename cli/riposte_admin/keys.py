from __future__ import annotations

import hashlib
import re
import secrets

KEY_ID_RE = re.compile(r"key_[0-9a-f]{12}")
_NAME_RE = re.compile(r"[A-Za-z0-9 _.-]{1,64}")


def new_key() -> str:
    return "rpst_" + secrets.token_hex(24)


def new_key_id() -> str:
    return "key_" + secrets.token_hex(6)


def hash_key(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def validate_name(name: str) -> str:
    if not _NAME_RE.fullmatch(name):
        raise ValueError("name must be 1-64 characters from A-Z a-z 0-9 space _ . -")
    return name
