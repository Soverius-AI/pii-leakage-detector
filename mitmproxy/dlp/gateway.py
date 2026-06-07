"""Talk to the guardrail gateway's /inspect endpoint."""
from __future__ import annotations

import json
import urllib.request
from dataclasses import dataclass
from typing import Any, Mapping, Optional

from .config import SETTINGS, Settings


@dataclass(frozen=True)
class GatewayClient:
    inspect_url: str
    default_mode: str
    timeout_seconds: float

    @classmethod
    def from_settings(cls, settings: Settings = SETTINGS) -> "GatewayClient":
        return cls(
            inspect_url=settings.gateway_url,
            default_mode=settings.mode,
            timeout_seconds=settings.inspect_timeout,
        )

    def inspect(
        self,
        wire: str,
        body: Mapping[str, Any],
        host: str,
        mode: Optional[str] = None,
    ) -> dict[str, Any]:
        payload = json.dumps(
            {"wire": wire, "body": body, "mode": mode or self.default_mode, "host": host}
        ).encode()
        request = urllib.request.Request(
            self.inspect_url,
            data=payload,
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
            return json.loads(response.read())


def detection_categories(verdict: Mapping[str, Any]) -> list[str]:
    detections = verdict.get("detections", [])
    return sorted(
        {
            detection["category"]
            for detection in detections
            if isinstance(detection, Mapping) and "category" in detection
        }
    )


DEFAULT_CLIENT = GatewayClient.from_settings()


def inspect(
    wire: str,
    body: Mapping[str, Any],
    host: str,
    mode: Optional[str] = None,
) -> dict[str, Any]:
    return DEFAULT_CLIENT.inspect(wire, body, host, mode)


def categories(verdict: Mapping[str, Any]) -> list[str]:
    return detection_categories(verdict)
