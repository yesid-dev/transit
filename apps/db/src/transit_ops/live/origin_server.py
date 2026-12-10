"""Serve the local live/v2 publication read-only to the Cloudflare Tunnel.

Only ``GET`` and ``HEAD`` of ``/live/v2/**.json`` and ``/live/v2/**.bin`` under ``--root`` are
answered, plus the computed ``/live/v2/kpis.json`` aggregate and ``/healthz``. Bundles are
content-addressed, so they are cached as immutable; snapshots and indexes are never cached.
A bearer token from ``TRANSIT_LIVE_ORIGIN_TOKEN_FILE`` or ``TRANSIT_LIVE_ORIGIN_TOKEN`` guards
every file.
"""

from __future__ import annotations

import argparse
import hmac
import json
import logging
import os
import re
import stat
from collections.abc import Callable, Mapping
from datetime import UTC, datetime
from email.utils import formatdate
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import BinaryIO
from urllib.parse import urlsplit

from transit_ops.live.kpis import KPIS_ROUTE_PATH, LiveKpiAggregator

LOGGER = logging.getLogger(__name__)
TOKEN_FILE_ENV = "TRANSIT_LIVE_ORIGIN_TOKEN_FILE"
TOKEN_ENV = "TRANSIT_LIVE_ORIGIN_TOKEN"
SEGMENT = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}")
SINGLE_RANGE = re.compile(r"bytes=(\d*)-(\d*)")
IMMUTABLE = "public, max-age=31536000, immutable, no-transform"
NO_STORE = "no-store, no-transform"
CONTENT_TYPES = {".json": "application/json", ".bin": "application/octet-stream"}
MAX_DEPTH = 8
COPY_CHUNK = 256 * 1024
REQUEST_TIMEOUT_SECONDS = 30


def load_token(environ: Mapping[str, str] = os.environ) -> str | None:
    """Read the bearer token, preferring the file; a named but unusable file is an error."""
    path = environ.get(TOKEN_FILE_ENV)
    if path:
        token = Path(path).read_text(encoding="utf-8").strip()
        if not token:
            raise ValueError(f"{TOKEN_FILE_ENV} names an empty token file")
        return token
    token = environ.get(TOKEN_ENV, "").strip()
    return token or None


def resolve_public_file(root: Path, request_path: str) -> Path | None:
    """Map a request path to a regular file inside ``root``, or ``None`` when it is not served."""
    raw = urlsplit(request_path).path
    # Published keys never need escaping, so any escape or backslash is refused outright.
    if "%" in raw or "\\" in raw:
        return None
    segments = raw.split("/")
    if (
        len(segments) < 4
        or len(segments) > MAX_DEPTH
        or segments[0] != ""
        or segments[1:3] != ["live", "v2"]
        or not all(SEGMENT.fullmatch(part) for part in segments[3:])
        or Path(segments[-1]).suffix not in CONTENT_TYPES
    ):
        return None
    base = root.resolve(strict=True)
    candidate = base.joinpath(*segments[1:])
    try:
        resolved = candidate.resolve(strict=True)
        mode = candidate.lstat().st_mode
    except (FileNotFoundError, NotADirectoryError):
        return None
    if (
        resolved != candidate
        or not resolved.is_relative_to(base)
        or stat.S_ISLNK(mode)
        or not stat.S_ISREG(mode)
    ):
        return None
    return resolved


def parse_range(header: str | None, size: int) -> tuple[int, int] | None | bool:
    """Return ``(start, end)`` for one satisfiable range, ``None`` to send the whole file,
    or ``False`` when the range cannot be satisfied."""
    if not header:
        return None
    match = SINGLE_RANGE.fullmatch(header.strip())
    if match is None or (not match[1] and not match[2]):
        # Several ranges or another unit: the whole file is a valid answer.
        return None
    if match[1]:
        start = int(match[1])
        end = min(int(match[2]), size - 1) if match[2] else size - 1
        if match[2] and int(match[2]) < start:
            return None
    else:
        suffix = int(match[2])
        if suffix == 0:
            return False
        start, end = max(0, size - suffix), size - 1
    if start >= size or size == 0:
        return False
    return start, end


def _etag(info: os.stat_result) -> str:
    return f'"{info.st_mtime_ns:x}-{info.st_size:x}"'


def _etag_matches(header: str, etag: str) -> bool:
    candidates = [item.strip().removeprefix("W/") for item in header.split(",")]
    return "*" in candidates or etag in candidates


class LiveOriginHandler(BaseHTTPRequestHandler):
    server_version = "transit-live-origin"
    sys_version = ""
    protocol_version = "HTTP/1.1"
    timeout = REQUEST_TIMEOUT_SECONDS

    @property
    def origin(self) -> LiveOriginServer:
        assert isinstance(self.server, LiveOriginServer)
        return self.server

    def log_request(self, code: int | str = "-", size: int | str = "-") -> None:
        if isinstance(code, HTTPStatus):
            code = code.value
        numeric = (
            code
            if isinstance(code, int)
            else (int(code) if isinstance(code, str) and code.isdigit() else 0)
        )
        # 501 (unknown HTTP method, e.g. PROPFIND probes) is client-driven, so keep it
        # at WARNING with 4xx while other 5xx responses (including 505) stay at ERROR.
        if numeric >= 500 and numeric != HTTPStatus.NOT_IMPLEMENTED:
            level = logging.ERROR
        elif numeric >= 400:
            level = logging.WARNING
        else:
            level = logging.DEBUG
        if LOGGER.isEnabledFor(level):
            LOGGER.log(
                level,
                '%s "%s" %s %s',
                self.address_string(),
                self.requestline,
                code,
                size,
            )

    def log_error(self, format: str, *args: object) -> None:  # noqa: A002
        # send_error invokes both log_error and log_request; keep stdlib probe errors at WARNING
        # and let log_request promote server 5xx responses to ERROR.
        LOGGER.warning("%s %s", self.address_string(), format % args)

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        if LOGGER.isEnabledFor(logging.DEBUG):
            LOGGER.debug("%s %s", self.address_string(), format % args)

    def _has_request_body(self) -> bool:
        if self.headers.get("Transfer-Encoding") is not None:
            return True
        length = self.headers.get("Content-Length")
        if length is None:
            return False
        try:
            return int(length.strip()) != 0
        except ValueError:
            return True

    def _should_close(self, status: HTTPStatus) -> bool:
        return self._has_request_body() or status in (
            HTTPStatus.UNAUTHORIZED,
            HTTPStatus.METHOD_NOT_ALLOWED,
            HTTPStatus.EXPECTATION_FAILED,
        )

    def handle_expect_100(self) -> bool:
        self._empty(HTTPStatus.EXPECTATION_FAILED)
        return False

    def _empty(
        self, status: HTTPStatus, headers: Mapping[str, str] | None = None, body: bytes = b""
    ) -> None:
        self.send_response(status)
        for name, value in (headers or {}).items():
            self.send_header(name, value)
        if body:
            self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", NO_STORE)
        self.send_header("Content-Length", str(len(body)))
        if self._should_close(status):
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if body and self.command != "HEAD":
            self.wfile.write(body)

    def _refuse(self) -> None:
        self._empty(HTTPStatus.METHOD_NOT_ALLOWED, {"Allow": "GET, HEAD"})

    do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = do_TRACE = do_CONNECT = _refuse

    def _authorized(self) -> bool:
        token = self.origin.token
        if token is None:
            return True
        header = self.headers.get("Authorization", "")
        scheme, _, supplied = header.partition(" ")
        return scheme.lower() == "bearer" and hmac.compare_digest(
            supplied.strip().encode("utf-8"), token.encode("utf-8")
        )

    def do_HEAD(self) -> None:
        self._serve()

    def do_GET(self) -> None:
        self._serve()

    def _serve(self) -> None:
        raw_path = urlsplit(self.path).path
        if raw_path == "/healthz":
            self._empty(HTTPStatus.OK, body=json.dumps({"ok": True}).encode())
            return
        if not self._authorized():
            self._empty(HTTPStatus.UNAUTHORIZED, {"WWW-Authenticate": "Bearer"})
            return
        if raw_path == KPIS_ROUTE_PATH:
            summary = self.origin.kpis.summarize(self.origin.clock())
            body = json.dumps(summary, separators=(",", ":")).encode("utf-8")
            self._empty(
                HTTPStatus.OK,
                {"X-Content-Type-Options": "nosniff"},
                body=body,
            )
            return
        try:
            path = resolve_public_file(self.origin.root, self.path)
        except (OSError, ValueError):
            path = None
        if path is None:
            self._empty(HTTPStatus.NOT_FOUND)
            return
        try:
            stream = path.open("rb")
        except OSError:
            self._empty(HTTPStatus.NOT_FOUND)
            return
        with stream:
            # The open descriptor keeps this generation even if the publisher replaces it.
            self._send_file(stream, os.fstat(stream.fileno()), path)

    def _send_file(self, stream: BinaryIO, info: os.stat_result, path: Path) -> None:
        size = info.st_size
        etag = _etag(info)
        bundle = path.suffix == ".bin" and path.parent.parent.name == "bundles"
        cache = IMMUTABLE if bundle else NO_STORE
        headers = {
            "ETag": etag,
            "Accept-Ranges": "bytes",
            "Last-Modified": formatdate(info.st_mtime, usegmt=True),
            "X-Content-Type-Options": "nosniff",
        }
        if_match = self.headers.get("If-Match")
        if if_match is not None and not _etag_matches(if_match, etag):
            self._empty(HTTPStatus.PRECONDITION_FAILED, headers)
            return
        if_none_match = self.headers.get("If-None-Match")
        if if_none_match is not None and _etag_matches(if_none_match, etag):
            self._empty(HTTPStatus.NOT_MODIFIED, {**headers, "Cache-Control": cache})
            return
        requested = parse_range(self.headers.get("Range"), size)
        if requested is False:
            self._empty(
                HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE,
                {**headers, "Content-Range": f"bytes */{size}"},
            )
            return
        start, end = requested if isinstance(requested, tuple) else (0, size - 1)
        length = end - start + 1 if size else 0
        self.send_response(HTTPStatus.PARTIAL_CONTENT if requested else HTTPStatus.OK)
        for name, value in headers.items():
            self.send_header(name, value)
        if requested:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Type", CONTENT_TYPES[path.suffix])
        self.send_header("Cache-Control", cache)
        self.send_header("Content-Length", str(length))
        if self._has_request_body():
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if self.command == "HEAD" or length == 0:
            return
        stream.seek(start)
        remaining = length
        while remaining:
            chunk = stream.read(min(COPY_CHUNK, remaining))
            if not chunk:
                # The file shrank under an open descriptor; close rather than send short.
                self.close_connection = True
                return
            self.wfile.write(chunk)
            remaining -= len(chunk)


class LiveOriginServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        address: tuple[str, int],
        root: Path,
        token: str | None,
        *,
        provider_dir: Path | None = None,
        clock: Callable[[], datetime] = lambda: datetime.now(UTC),
    ) -> None:
        self.root = root
        self.token = token
        self.clock = clock
        self.kpis = LiveKpiAggregator(root, provider_dir=provider_dir)
        super().__init__(address, LiveOriginHandler)


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--provider-dir", type=Path, default=None)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8082)
    parser.add_argument(
        "--require-token", action="store_true", help="Refuse to start without a bearer token"
    )
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO)
    try:
        token = load_token()
    except (OSError, ValueError) as error:
        LOGGER.error("Live origin token unavailable (%s)", type(error).__name__)
        raise SystemExit(1) from None
    if token is None:
        if args.require_token:
            LOGGER.error("Live origin requires a bearer token")
            raise SystemExit(1)
        LOGGER.warning("Live origin is serving without a bearer token")
    if not args.root.is_dir():
        LOGGER.error("Live origin root is not a directory")
        raise SystemExit(1)
    if args.provider_dir is not None and not args.provider_dir.is_dir():
        LOGGER.error("Live origin provider directory is not a directory")
        raise SystemExit(1)
    server = LiveOriginServer(
        (args.host, args.port), args.root, token, provider_dir=args.provider_dir
    )
    LOGGER.info("Live origin listening on %s:%s", args.host, args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
