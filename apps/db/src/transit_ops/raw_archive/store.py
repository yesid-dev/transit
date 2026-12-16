"""The one seam between the raw archive and the place that keeps its bundles."""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

# Every bundle carries this private property, so a listing finds bundles wherever
# they sit and ignores anything else.
MARKER_KEY = "transit_raw_archive"
MARKER_BUNDLE = "bundle-v1"


class StoreError(RuntimeError):
    """A store request failed. ``code`` is a short reason that never holds a secret."""

    def __init__(self, operation: str, code: str) -> None:
        super().__init__(f"Archive store {operation} failed ({code})")
        self.operation = operation
        self.code = code


@dataclass(frozen=True)
class StoredBundle:
    """A stored bundle as the store reports it: its checksums are the store's own."""

    file_id: str
    name: str
    size: int
    md5: str | None
    sha256: str | None
    properties: Mapping[str, str]


class ArchiveStore(Protocol):
    def list_bundles(self) -> list[StoredBundle]:
        """Every stored bundle, verified or not."""
        ...

    def upload(
        self, path: Path, *, city: str, name: str, properties: Mapping[str, str]
    ) -> StoredBundle:
        """Store a new file. It never replaces another file, even one of the same name."""
        ...

    def download(self, bundle: StoredBundle, destination: Path) -> None: ...
