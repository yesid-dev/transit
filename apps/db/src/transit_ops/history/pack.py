"""Read and write deterministic capture packs with capture-level integrity checks.

Format 1 packs are one or more xz streams. Format 2 packs are one zstd frame
compressed with long-distance matching, so near-identical captures within an
hour share a window and cost little more than their differences.
"""

import hashlib
import lzma
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from typing import Literal, Protocol

import zstandard

_CHUNK = 64 * 1024
Codec = Literal["xz", "zstd"]
# A bounded window keeps the packer and every reader under a fixed memory
# ceiling: 2**25 bytes (32 MiB) holds several full realtime captures.
ZSTD_LEVEL = 9
ZSTD_WINDOW_LOG = 25
ZSTD_PARAMS: dict[str, str | int] = {
    "checksum": 1,
    "level": ZSTD_LEVEL,
    "long_distance_matching": 1,
    "window_log": ZSTD_WINDOW_LOG,
}


class BinaryReader(Protocol):
    def read(self, size: int = -1) -> bytes: ...


class BinaryWriter(Protocol):
    def write(self, data: bytes, /) -> int: ...


@dataclass(frozen=True)
class StreamEntry:
    index: int
    byte_offset: int
    byte_size: int
    source_bytes: int
    first_capture: int
    capture_count: int


@dataclass(frozen=True)
class PackedCapture:
    stream: int
    offset: int
    byte_size: int
    sha256: str


@dataclass(frozen=True)
class PackResult:
    byte_size: int
    sha256: str
    source_bytes: int
    streams: tuple[StreamEntry, ...]
    captures: tuple[PackedCapture, ...]


class PackCorrupt(ValueError):
    def __init__(self, message: str, capture_index: int | None = None) -> None:
        super().__init__(message)
        self.capture_index = capture_index


def _zstd_parameters() -> zstandard.ZstdCompressionParameters:
    return zstandard.ZstdCompressionParameters.from_level(
        ZSTD_LEVEL,
        window_log=ZSTD_WINDOW_LOG,
        enable_ldm=True,
        write_checksum=True,
        write_content_size=True,
        threads=0,
    )


def write_pack(payloads: Iterable[bytes], out: BinaryWriter, *, source_bytes: int) -> PackResult:
    """Write ``payloads`` as one deterministic zstd frame and describe its layout.

    ``source_bytes`` is the exact total payload size. It is recorded in the
    frame header, so equal inputs always give equal bytes however they arrive.
    """
    compressor = zstandard.ZstdCompressor(compression_params=_zstd_parameters())
    encoder = compressor.compressobj(size=source_bytes)
    digest = hashlib.sha256()
    written = offset = 0
    captures: list[PackedCapture] = []

    def emit(data: bytes) -> None:
        nonlocal written
        if data:
            out.write(data)
            digest.update(data)
            written += len(data)

    for payload in payloads:
        captures.append(PackedCapture(0, offset, len(payload), hashlib.sha256(payload).hexdigest()))
        offset += len(payload)
        if offset > source_bytes:
            raise ValueError("payloads exceed the declared source size")
        emit(encoder.compress(payload))
    if offset != source_bytes:
        raise ValueError("payloads differ from the declared source size")
    emit(encoder.flush())
    stream = StreamEntry(0, 0, written, offset, 0, len(captures))
    return PackResult(written, digest.hexdigest(), offset, (stream,), tuple(captures))


def _decoded_zstd(source: BinaryReader, stream: StreamEntry) -> Iterator[bytes]:
    decoder = zstandard.ZstdDecompressor(max_window_size=1 << ZSTD_WINDOW_LOG).decompressobj()
    remaining, total = stream.byte_size, 0
    while not decoder.eof:
        if remaining <= 0:
            raise PackCorrupt("stream ended before its zstd frame end")
        # Small input reads bound how much one call can expand.
        data = source.read(min(_CHUNK // 4, remaining))
        if not data or len(data) > remaining:
            raise PackCorrupt("compressed stream length differs")
        remaining -= len(data)
        chunk = decoder.decompress(data)
        total += len(chunk)
        if total > stream.source_bytes:
            raise PackCorrupt("stream has excess original bytes")
        if chunk:
            yield chunk
    if remaining or decoder.unused_data or total != stream.source_bytes:
        raise PackCorrupt("stream size differs from its entry")


def _decoded_xz(source: BinaryReader, stream: StreamEntry) -> Iterator[bytes]:
    decoder = lzma.LZMADecompressor(format=lzma.FORMAT_XZ)
    remaining, total = stream.byte_size, 0
    while not decoder.eof:
        data = b""
        if decoder.needs_input:
            if remaining <= 0:
                raise PackCorrupt("stream ended before its xz footer")
            data = source.read(min(_CHUNK, remaining))
            if not data or len(data) > remaining:
                raise PackCorrupt("compressed stream length differs")
            remaining -= len(data)
        chunk = decoder.decompress(data, max_length=_CHUNK)
        total += len(chunk)
        if total > stream.source_bytes:
            raise PackCorrupt("stream has excess original bytes")
        if chunk:
            yield chunk
    if remaining or decoder.unused_data or total != stream.source_bytes:
        raise PackCorrupt("stream size differs from its entry")


def _decoded(source: BinaryReader, stream: StreamEntry, codec: Codec) -> Iterator[bytes]:
    if codec == "zstd":
        return _decoded_zstd(source, stream)
    if codec == "xz":
        return _decoded_xz(source, stream)
    raise PackCorrupt("unsupported pack codec")


def read_stream(
    source: BinaryReader,
    stream: StreamEntry,
    captures: Sequence[PackedCapture],
    *,
    codec: Codec = "xz",
) -> Iterator[bytes]:
    chunks = _decoded(source, stream, codec)
    pending = b""
    offset, position = 0, stream.first_capture
    try:
        for capture in captures:
            if capture.stream != stream.index or capture.offset != offset or capture.byte_size < 0:
                raise PackCorrupt("capture layout differs")
            payload = bytearray()
            while len(payload) < capture.byte_size:
                if not pending:
                    pending = next(chunks, b"")
                    if not pending:
                        raise PackCorrupt("capture ended early")
                take = min(len(pending), capture.byte_size - len(payload))
                payload.extend(pending[:take])
                pending = pending[take:]
            if hashlib.sha256(payload).hexdigest() != capture.sha256:
                raise PackCorrupt("capture checksum differs")
            offset += len(payload)
            yield bytes(payload)
            position += 1
        if pending or next(chunks, b"") or offset != stream.source_bytes:
            raise PackCorrupt("stream contains bytes outside its captures")
        if len(captures) != stream.capture_count:
            raise PackCorrupt("capture count differs")
    except (PackCorrupt, lzma.LZMAError, zstandard.ZstdError) as exc:
        raise PackCorrupt(str(exc), position) from exc


def read_pack(
    source: BinaryReader,
    streams: Sequence[StreamEntry],
    captures: Sequence[PackedCapture],
    *,
    codec: Codec = "xz",
) -> Iterator[bytes]:
    position = offset = 0
    for index, stream in enumerate(streams):
        if (stream.index, stream.byte_offset, stream.first_capture) != (index, offset, position):
            raise PackCorrupt("stream layout differs", position)
        end = position + stream.capture_count
        yield from read_stream(source, stream, captures[position:end], codec=codec)
        position = end
        offset += stream.byte_size
    if position != len(captures):
        raise PackCorrupt("capture names a missing stream", position)
