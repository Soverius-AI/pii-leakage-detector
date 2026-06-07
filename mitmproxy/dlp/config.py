"""Environment-driven configuration for the DLP addon."""
from __future__ import annotations

from dataclasses import dataclass
import os
from typing import Mapping

DEFAULT_HOSTS = "api.anthropic.com,api.openai.com,openrouter.ai,chatgpt.com"


@dataclass(frozen=True)
class Settings:
    gateway_url: str
    mode: str
    debug: bool
    inspect_timeout: float
    hosts: tuple[str, ...]
    codex_ws_prefix: str
    codex_ws_max_chars: int
    codex_ws_include_system: bool
    ws_dedup_ttl: float

    @property
    def block_mode(self) -> bool:
        return self.mode == "block"

    @classmethod
    def from_env(cls, env: Mapping[str, str] = os.environ) -> "Settings":
        return cls(
            gateway_url=env.get("GUARDRAIL_INSPECT_URL", "http://127.0.0.1:8081/inspect"),
            mode=_mode(env.get("DLP_MODE", "monitor")),
            debug=env.get("DLP_DEBUG") == "1",
            inspect_timeout=float(env.get("DLP_INSPECT_TIMEOUT", "90")),
            hosts=_split_csv(env.get("DLP_HOSTS", DEFAULT_HOSTS)),
            codex_ws_prefix=env.get("DLP_CODEX_WS_PREFIX", "/backend-api/codex/responses"),
            codex_ws_max_chars=int(env.get("DLP_CODEX_WS_MAX_CHARS", "6000")),
            codex_ws_include_system=env.get("DLP_CODEX_WS_INCLUDE_SYSTEM") == "1",
            ws_dedup_ttl=float(env.get("DLP_WS_DEDUP_TTL", "300")),
        )


def _split_csv(value: str) -> tuple[str, ...]:
    return tuple(item.strip() for item in value.split(",") if item.strip())


def _mode(value: str) -> str:
    return "block" if value == "block" else "monitor"


SETTINGS = Settings.from_env()

# Backwards-compatible constants for small scripts/imports.
GATEWAY_URL = SETTINGS.gateway_url
MODE = SETTINGS.mode
DEBUG = SETTINGS.debug
INSPECT_TIMEOUT = SETTINGS.inspect_timeout
HOSTS = SETTINGS.hosts
CODEX_WS_PREFIX = SETTINGS.codex_ws_prefix
CODEX_WS_MAX_CHARS = SETTINGS.codex_ws_max_chars
CODEX_WS_INCLUDE_SYSTEM = SETTINGS.codex_ws_include_system
WS_DEDUP_TTL = SETTINGS.ws_dedup_ttl
