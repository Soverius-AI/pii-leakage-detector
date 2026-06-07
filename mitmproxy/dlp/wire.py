"""Map request paths to provider wire formats."""
from __future__ import annotations

from typing import Literal, Optional

Wire = Literal["anthropic", "openai"]


def strip_query(path: str) -> str:
    return path.split("?", 1)[0]


def wire_for_path(path: str) -> Optional[Wire]:
    path = strip_query(path)  # Claude Code posts /v1/messages?beta=true
    if path.endswith("/v1/messages"):
        return "anthropic"
    if path.endswith("/v1/chat/completions") or path.endswith("/v1/responses"):
        return "openai"
    return None


def is_codex_websocket_path(path: str, prefix: str) -> bool:
    return strip_query(path).startswith(prefix)
