"""Create-only verified publication helpers over BronzeStorage."""

import hashlib
import os
import re
import subprocess
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Literal

from transit_ops.ingestion.storage import BronzeStorage, ByteStream, ObjectAlreadyExists

PutOutcome = Literal["created", "already_equal"]


class ObjectKeyTaken(FileExistsError):
    """An existing key holds different bytes."""


def file_sha256_and_size(path: Path) -> tuple[str, int]:
    """Stream a local file's SHA-256 and byte size."""
    with path.open("rb") as source:
        return _digest(source)


def object_digest(storage: BronzeStorage, key: str) -> tuple[str, int]:
    """Stream an object's SHA-256 and byte size without loading it into memory."""
    with storage.open_stream(key) as source:
        return _digest(source)


def _digest(source: ByteStream) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    while chunk := source.read(64 * 1024):
        digest.update(chunk)
        size += len(chunk)
    return digest.hexdigest(), size


def put_create_only(
    storage: BronzeStorage, path: Path, key: str, *, expected: tuple[str, int] | None = None
) -> PutOutcome:
    """Create an object with server-verified SHA-256, accepting an equal existing key.

    Successful creation consumes the source through the storage adapter. An
    equal or conflicting existing object leaves the source available to callers.
    A supplied digest and size must match the source before upload or ValueError
    is raised.
    """
    actual = file_sha256_and_size(path)
    if expected is not None and actual != expected:
        raise ValueError(f"Source does not match expected object digest and size: {key}")
    identity = actual if expected is None else expected
    try:
        storage.put_if_absent(path, key, sha256_hex=identity[0])
    except ObjectAlreadyExists as exc:
        if object_digest(storage, key) == identity:
            return "already_equal"
        raise ObjectKeyTaken(f"Object key holds different bytes: {key}") from exc
    return "created"


def publish_version(
    storage: BronzeStorage,
    directory: str,
    files: Sequence[tuple[str, Path, tuple[str, int]]],
    manifest: Path,
    *,
    put: Callable[..., PutOutcome] = put_create_only,
) -> None:
    """Publish staged data files create-only, then publish manifest.json last."""
    storage.ensure_ready()
    for name, path, identity in files:
        put(storage, path, f"{directory}/{name}", expected=identity)
    manifest_identity = file_sha256_and_size(manifest)
    put(storage, manifest, f"{directory}/manifest.json", expected=manifest_identity)


def builder_git_commit() -> str | None:
    if commit := os.environ.get("TRANSIT_CLEAN_BUILDER_COMMIT"):
        if not re.fullmatch(r"[0-9a-f]{40}", commit):
            raise ValueError("TRANSIT_CLEAN_BUILDER_COMMIT must be a full commit SHA")
        return commit
    try:
        return subprocess.check_output(
            ["git", "rev-parse", "HEAD"],
            cwd=Path(__file__).parent,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        ).strip()
    except (OSError, subprocess.SubprocessError):
        return None
