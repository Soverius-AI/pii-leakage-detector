"""Generic prompt-text extraction from arbitrary LLM request JSON.

Providers bury prompt text in differently-shaped, deeply-nested JSON. Instead of
hand-coding each shape, walk any structure driven by an overridable vocabulary of
text-bearing and descend-worthy keys. Keys ending in `_prompt`/`_message` count as
text-bearing, and strings that are themselves JSON (or SSE `data:` frames) get
re-parsed transparently.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Iterable, Optional

DEFAULT_TEXT_KEYS = frozenset(
    {"content", "input", "message", "prompt", "text", "user_prompt"}
)
DEFAULT_DESCEND_KEYS = DEFAULT_TEXT_KEYS | frozenset(
    {
        "body",
        "data",
        "event",
        "events",
        "item",
        "items",
        "messages",
        "params",
        "payload",
        "request",
        "text_elements",
        "turn",
        "user_input",
    }
)
DEFAULT_TEXT_BLOCK_TYPES = frozenset({"input_text", "text"})
SKIP_ROLES = frozenset({"system", "developer"})


def parse_jsonish(text: str) -> Optional[Any]:
    """Parse a string as JSON, or as SSE frames carrying JSON in `data:` lines."""
    raw = text.strip()
    if not raw:
        return None

    for candidate in _json_candidates(raw):
        try:
            return json.loads(candidate)
        except Exception:
            continue
    return None


def _json_candidates(raw: str) -> Iterable[str]:
    yield raw
    if not (raw.startswith("data:") or "\ndata:" in raw):
        return

    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("data:"):
            continue
        payload = line[5:].strip()
        if payload and payload != "[DONE]":
            yield payload


@dataclass(frozen=True)
class PromptExtractor:
    text_keys: frozenset[str] = DEFAULT_TEXT_KEYS
    descend_keys: frozenset[str] = DEFAULT_DESCEND_KEYS
    text_block_types: frozenset[str] = DEFAULT_TEXT_BLOCK_TYPES
    include_system: bool = False

    def extract(self, value: Any) -> list[str]:
        parts: list[str] = []
        self._collect(value, parent_key="", parts=parts)
        return _unique_non_empty(parts)

    def extract_text(self, value: Any) -> str:
        return "\n".join(self.extract(value)).strip()

    def _is_text_key(self, key: str) -> bool:
        k = key.lower()
        return k in self.text_keys or k.endswith("_prompt") or k.endswith("_message")

    def _should_descend(self, key: str) -> bool:
        k = key.lower()
        return k in self.descend_keys or k.endswith("_prompt") or k.endswith("_message")

    def _collect(self, value: Any, parent_key: str, parts: list[str]) -> None:
        if isinstance(value, str):
            self._collect_string(value, parent_key, parts)
            return
        if isinstance(value, list):
            for item in value:
                self._collect(item, parent_key, parts)
            return
        if not isinstance(value, dict):
            return
        self._collect_mapping(value, parts)

    def _collect_string(self, value: str, parent_key: str, parts: list[str]) -> None:
        nested = parse_jsonish(value)
        if nested is not None:
            self._collect(nested, parent_key, parts)
        elif self._is_text_key(parent_key):
            parts.append(value)

    def _collect_mapping(self, value: dict[str, Any], parts: list[str]) -> None:
        if not self.include_system and str(value.get("role", "")).lower() in SKIP_ROLES:
            return
        if str(value.get("type", "")).lower() in self.text_block_types and isinstance(value.get("text"), str):
            parts.append(value["text"])

        for key, child in value.items():
            key_l = str(key).lower()
            if self._should_descend(key_l) or isinstance(child, (dict, list)):
                self._collect(child, key_l, parts)


def meaningful(parts: list[str], min_len: int = 20) -> list[str]:
    """Drop short label/ID/enum noise common in protocol frames."""
    return [p for p in parts if len(p) >= min_len or " " in p]


def cap_tail(text: str, max_chars: int) -> str:
    return text if len(text) <= max_chars else text[-max_chars:]


def _unique_non_empty(parts: list[str]) -> list[str]:
    return list(dict.fromkeys(part.strip() for part in parts if part.strip()))
