"""One deterministic bundle per city and UTC day of raw captures.

A bundle is a POSIX tar of the day's raw objects under their original keys, in
key order, followed by ``inventory.json``: the key, size and SHA-256 of every
member. Hour packs are already zstd, so a day of packs is stored as a plain tar.
A day that holds per-poll objects from before hourly packs is one zstd frame,
because those payloads repeat from poll to poll and shrink about thirtyfold.

Equal members always give equal bytes: every tar header field that could vary
(time, owner, mode) is fixed and the compressor runs single-threaded.
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import tarfile
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any, BinaryIO

import zstandard

from transit_ops.history.pack import ZSTD_LEVEL, ZSTD_WINDOW_LOG

FORMAT = "transit-raw-bundle"
FORMAT_VERSION = 1
INVENTORY_NAME = "inventory.json"
_ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
_HEX64 = re.compile(r"[0-9a-f]{64}")
# Raw object keys: relative, slash-separated, no empty or dot segments.
_KEY = re.compile(r"[A-Za-z0-9_.=-]+(?:/[A-Za-z0-9_.=-]+)+")


class BundleInvalid(ValueError):
    """A bundle whose bytes, members or inventory do not agree."""


@dataclass(frozen=True)
class Member:
    key: str
    size: int
    sha256: str


@dataclass(frozen=True)
class Inventory:
    city: str
    utc_date: date
    members: tuple[Member, ...]

    @property
    def source_bytes(self) -> int:
        return sum(member.size for member in self.members)

    @property
    def listing_sha256(self) -> str:
        return listing_digest(member.key for member in self.members)

    def encode(self) -> bytes:
        """Canonical JSON, so equal inventories have equal bytes and digests."""
        value = {
            "format": FORMAT,
            "format_version": FORMAT_VERSION,
            "city": self.city,
            "utc_date": self.utc_date.isoformat(),
            "member_count": len(self.members),
            "source_bytes": self.source_bytes,
            "listing_sha256": self.listing_sha256,
            "members": [{"key": m.key, "size": m.size, "sha256": m.sha256} for m in self.members],
        }
        return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("ascii")


@dataclass(frozen=True)
class WrittenBundle:
    path: Path
    size: int
    sha256: str
    md5: str
    inventory: Inventory
    inventory_sha256: str


def listing_digest(keys: Iterable[str]) -> str:
    """One digest for a set of object keys.

    Raw keys are written create-only and never change content, so the set of
    keys identifies a day's content without reading it.
    """
    return hashlib.sha256("\n".join(sorted(keys)).encode("utf-8")).hexdigest()


def is_raw_key(key: str) -> bool:
    return bool(_KEY.fullmatch(key)) and ".." not in key.split("/")


def _compressor() -> zstandard.ZstdCompressor:
    # The pack parameters: a 32 MiB window holds dozens of polls of one feed.
    return zstandard.ZstdCompressor(
        compression_params=zstandard.ZstdCompressionParameters.from_level(
            ZSTD_LEVEL,
            window_log=ZSTD_WINDOW_LOG,
            enable_ldm=True,
            write_checksum=True,
            threads=0,
        )
    )


def _header(name: str, size: int) -> tarfile.TarInfo:
    info = tarfile.TarInfo(name)
    info.size = size
    info.mtime = 0
    info.mode = 0o644
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    info.type = tarfile.REGTYPE
    return info


class _Digests:
    """A write-through file wrapper that counts and hashes what reaches the disk."""

    def __init__(self, target: BinaryIO) -> None:
        self.target = target
        self.sha256 = hashlib.sha256()
        self.md5 = hashlib.md5(usedforsecurity=False)
        self.size = 0

    def write(self, data: bytes | bytearray | memoryview, /) -> int:
        view = memoryview(data)
        self.target.write(view)
        self.sha256.update(view)
        self.md5.update(view)
        self.size += len(view)
        return len(view)

    def flush(self) -> None:
        self.target.flush()


def write_bundle(
    path: Path,
    city: str,
    utc_date: date,
    payloads: Iterable[tuple[str, bytes]],
    *,
    compress: bool,
) -> WrittenBundle:
    """Write ``payloads`` (key and bytes, in strictly increasing key order) as a bundle."""
    members: list[Member] = []
    with path.open("xb") as handle:
        digests = _Digests(handle)
        # zstandard's writer is untyped; the tar only needs its write().
        out: Any = digests
        if compress:
            out = _compressor().stream_writer(digests, closefd=False, write_return_read=True)
        with tarfile.open(fileobj=out, mode="w|", format=tarfile.PAX_FORMAT) as tar:
            for key, payload in payloads:
                if not is_raw_key(key) or (members and key <= members[-1].key):
                    raise BundleInvalid(f"Members must be raw keys in key order: {key!r}")
                tar.addfile(_header(key, len(payload)), io.BytesIO(payload))
                members.append(Member(key, len(payload), hashlib.sha256(payload).hexdigest()))
            inventory = Inventory(city, utc_date, tuple(members))
            encoded = inventory.encode()
            tar.addfile(_header(INVENTORY_NAME, len(encoded)), io.BytesIO(encoded))
        if compress:
            out.close()
        handle.flush()
    return WrittenBundle(
        path,
        digests.size,
        digests.sha256.hexdigest(),
        digests.md5.hexdigest(),
        inventory,
        hashlib.sha256(encoded).hexdigest(),
    )


def _open_tar(handle: BinaryIO) -> tarfile.TarFile:
    magic = handle.read(4)
    handle.seek(0)
    source: Any = handle
    if magic == _ZSTD_MAGIC:
        decompressor = zstandard.ZstdDecompressor(max_window_size=1 << ZSTD_WINDOW_LOG)
        source = decompressor.stream_reader(handle, closefd=False)
    return tarfile.open(fileobj=source, mode="r|")


def _entries(path: Path) -> Iterator[tuple[str, bytes]]:
    with path.open("rb") as handle, _open_tar(handle) as tar:
        for info in tar:
            if not info.isreg():
                raise BundleInvalid(f"Bundle member is not a regular file: {info.name!r}")
            stream = tar.extractfile(info)
            if stream is None:
                raise BundleInvalid(f"Bundle member cannot be read: {info.name!r}")
            yield info.name, stream.read()


def decode_inventory(data: bytes) -> Inventory:
    try:
        value = json.loads(data)
        members = tuple(
            Member(str(m["key"]), int(m["size"]), str(m["sha256"])) for m in value["members"]
        )
        inventory = Inventory(str(value["city"]), date.fromisoformat(value["utc_date"]), members)
    except (ValueError, TypeError, KeyError) as exc:
        raise BundleInvalid(f"Unreadable inventory: {exc}") from exc
    if (value.get("format"), value.get("format_version")) != (FORMAT, FORMAT_VERSION):
        raise BundleInvalid("Unsupported bundle format")
    keys = [m.key for m in members]
    if (
        any(not is_raw_key(k) for k in keys)
        or keys != sorted(set(keys))
        or any(m.size < 0 or not _HEX64.fullmatch(m.sha256) for m in members)
    ):
        raise BundleInvalid("Inventory members are malformed or out of order")
    if inventory.encode() != data:
        raise BundleInvalid("Inventory is not in canonical form")
    return inventory


def verify_bundle(path: Path) -> Inventory:
    """Read the whole bundle and return its inventory once every member matches it."""
    seen: list[Member] = []
    inventory: Inventory | None = None
    for name, payload in _entries(path):
        if inventory is not None:
            raise BundleInvalid("A member follows the inventory")
        if name == INVENTORY_NAME:
            inventory = decode_inventory(payload)
        else:
            seen.append(Member(name, len(payload), hashlib.sha256(payload).hexdigest()))
    if inventory is None:
        raise BundleInvalid("Bundle has no inventory")
    if tuple(seen) != inventory.members:
        raise BundleInvalid("Bundle members differ from its inventory")
    return inventory


def bundle_members(path: Path, inventory: Inventory) -> Iterator[tuple[Member, bytes]]:
    """Each member and its payload, checked again against the verified inventory."""
    expected = iter(inventory.members)
    for name, payload in _entries(path):
        if name == INVENTORY_NAME:
            break
        member = next(expected, None)
        if member is None or member != Member(
            name, len(payload), hashlib.sha256(payload).hexdigest()
        ):
            raise BundleInvalid(f"Bundle member differs from its inventory: {name!r}")
        yield member, payload
    if next(expected, None) is not None:
        raise BundleInvalid("Bundle ends before its inventory's last member")
