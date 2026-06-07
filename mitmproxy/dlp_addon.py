"""mitmproxy DLP addon - transparent TLS interception for AI agent traffic.

This file is intentionally thin. mitmproxy does the TLS interception; the Hono
gateway owns classification, audit recording, and policy. The addon only adapts
decrypted HTTP/WebSocket traffic into `/inspect` calls and applies block results.

  mitmdump -s mitmproxy/dlp_addon.py --listen-port 8080
"""
from __future__ import annotations

import json
import os
import sys
import threading
from typing import Any, Mapping

# mitmproxy loads this by path; make the sibling `dlp` package importable.
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from mitmproxy import http

from dlp.config import SETTINGS, Settings
from dlp.dedup import TTLDedup
from dlp.extract import PromptExtractor, cap_tail, meaningful, parse_jsonish
from dlp.gateway import GatewayClient, detection_categories
from dlp.wire import Wire, is_codex_websocket_path, wire_for_path


class DLPAddon:
    def __init__(
        self,
        settings: Settings = SETTINGS,
        gateway: GatewayClient | None = None,
    ) -> None:
        self.settings = settings
        self.gateway = gateway or GatewayClient.from_settings(settings)
        self.ws_dedup = TTLDedup(settings.ws_dedup_ttl)
        self.ws_extractor = PromptExtractor(include_system=settings.codex_ws_include_system)

    def request(self, flow: http.HTTPFlow) -> None:
        if not self._should_inspect_host(flow.request.pretty_host):
            return

        wire = wire_for_path(flow.request.path)
        if wire is None:
            return

        body = self._json_request_body(flow)
        if body is None:
            return

        if not self.settings.block_mode:
            self._monitor_async(wire, body, flow.request.pretty_host, source=wire)
            return

        verdict = self._inspect_or_allow(wire, body, flow.request.pretty_host)
        if verdict is None:
            return

        self._apply_http_verdict(flow, wire, verdict)

    def websocket_message(self, flow: http.HTTPFlow) -> None:
        if not self._should_inspect_codex_websocket(flow):
            return

        message = flow.websocket.messages[-1]
        if not message.from_client:
            return

        prompt = self._extract_websocket_prompt(message.content)
        if not prompt:
            return

        capped_prompt = cap_tail(prompt, self.settings.codex_ws_max_chars)
        host = flow.request.pretty_host
        if self.settings.debug:
            self._log(f"codex-ws extracted {len(prompt)} chars; inspecting {len(capped_prompt)} chars")

        body = {"input": capped_prompt}
        if not self.settings.block_mode:
            if not self.ws_dedup.seen(capped_prompt):
                self._monitor_async("openai", body, host, source="codex-ws")
            return

        verdict = self._inspect_or_allow("openai", body, host, source="codex-ws")
        if verdict is None:
            return

        self._apply_websocket_verdict(message, host, verdict)

    def _monitor_async(
        self,
        wire: Wire,
        body: Mapping[str, Any],
        host: str,
        source: str,
    ) -> None:
        thread = threading.Thread(
            target=self._monitor,
            args=(wire, body, host, source),
            daemon=True,
        )
        thread.start()

    def _monitor(self, wire: Wire, body: Mapping[str, Any], host: str, source: str) -> None:
        try:
            verdict = self.gateway.inspect(wire, body, host, mode="monitor")
            categories = detection_categories(verdict)
            status = "INCIDENT" if categories else "clean"
            self._log(f"monitor {status} {source} {host} - {', '.join(categories) or '-'}")
        except Exception as error:
            self._log(f"classifier unavailable ({error})")

    def _inspect_or_allow(
        self,
        wire: Wire,
        body: Mapping[str, Any],
        host: str,
        source: str | None = None,
    ) -> dict[str, Any] | None:
        try:
            return self.gateway.inspect(wire, body, host, mode="block")
        except Exception as error:
            label = f" {source}" if source else ""
            self._log(f"classifier unavailable ({error}); allowing{label}")
            return None

    def _apply_http_verdict(self, flow: http.HTTPFlow, wire: Wire, verdict: Mapping[str, Any]) -> None:
        categories = detection_categories(verdict)
        if verdict.get("decision") == "block":
            flow.response = self._block_response(wire, categories)
            self._log(f"BLOCK {wire} {flow.request.pretty_host} - {', '.join(categories)}")
            return

        self._log(f"ALLOW {wire} {flow.request.pretty_host}")

    def _apply_websocket_verdict(
        self,
        message: Any,
        host: str,
        verdict: Mapping[str, Any],
    ) -> None:
        categories = detection_categories(verdict)
        if verdict.get("decision") == "block":
            message.drop()
            self._log(f"BLOCK codex-ws {host} - {', '.join(categories)}")
            return

        self._log(f"ALLOW codex-ws {host}")

    def _should_inspect_host(self, host: str) -> bool:
        return host in self.settings.hosts

    def _should_inspect_codex_websocket(self, flow: http.HTTPFlow) -> bool:
        return (
            self._should_inspect_host(flow.request.pretty_host)
            and is_codex_websocket_path(flow.request.path, self.settings.codex_ws_prefix)
            and flow.websocket is not None
            and bool(flow.websocket.messages)
        )

    def _json_request_body(self, flow: http.HTTPFlow) -> dict[str, Any] | None:
        try:
            parsed = json.loads(flow.request.get_text())
        except Exception:
            return None
        return parsed if isinstance(parsed, dict) else None

    def _extract_websocket_prompt(self, content: Any) -> str:
        try:
            raw = content.decode("utf-8", "replace")
        except AttributeError:
            raw = str(content)

        parsed = parse_jsonish(raw)
        if parsed is None:
            return ""

        return "\n".join(meaningful(self.ws_extractor.extract(parsed))).strip()

    def _block_response(self, wire: Wire, categories: list[str]) -> http.Response:
        message = (
            "Blocked by local DLP guardrail: prompt appears to contain sensitive "
            f"data ({', '.join(categories)}). Not sent to the provider."
        )
        body = (
            {"type": "error", "error": {"type": "dlp_blocked", "message": message}}
            if wire == "anthropic"
            else {"error": {"message": message, "type": "dlp_blocked", "code": "dlp_blocked"}}
        )
        return http.Response.make(403, json.dumps(body), {"Content-Type": "application/json"})

    def _log(self, message: str) -> None:
        print(f"[dlp] {message}")


addons = [DLPAddon()]
