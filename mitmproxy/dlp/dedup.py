"""TTL de-dup so WS reconnects/retries don't re-record the same prompt."""
from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass, field
from typing import Callable


@dataclass
class TTLDedup:
    ttl_seconds: float
    clock: Callable[[], float] = time.time
    _seen: dict[str, float] = field(default_factory=dict)

    def seen(self, text: str) -> bool:
        now = self.clock()
        self._drop_expired(now)
        digest = self._digest(text)
        already_seen = digest in self._seen
        self._seen[digest] = now
        return already_seen

    def _drop_expired(self, now: float) -> None:
        for key, ts in list(self._seen.items()):
            if now - ts > self.ttl_seconds:
                del self._seen[key]

    @staticmethod
    def _digest(text: str) -> str:
        return hashlib.sha256(text.encode("utf-8", "ignore")).hexdigest()
