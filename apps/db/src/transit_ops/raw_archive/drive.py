"""Keep raw archive bundles in the owner's Google Drive, through Drive API v3.

The archive signs in as the Drive owner with an OAuth client of his own and the
non-sensitive ``drive.file`` scope, so it sees and changes only the files it
created. The standard library is enough: a refresh-token exchange, a few file
requests and resumable uploads.

Credentials come from the environment. They never appear in an error or a log
line: a failure is reported by operation and a short reason code.
"""

from __future__ import annotations

import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import ssl
import time
import webbrowser
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import parse_qs, urlencode, urlsplit

from transit_ops.raw_archive.store import MARKER_BUNDLE, MARKER_KEY, StoredBundle, StoreError

SCOPE = "https://www.googleapis.com/auth/drive.file"
AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
FILES_URL = "https://www.googleapis.com/drive/v3/files"
UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files"
FOLDER_MIME = "application/vnd.google-apps.folder"
FILE_FIELDS = "id,name,size,md5Checksum,sha256Checksum,appProperties"
ROOT_NAME = "Transit raw archive"
ENV_CLIENT_ID = "TRANSIT_DRIVE_CLIENT_ID"
ENV_CLIENT_SECRET = "TRANSIT_DRIVE_CLIENT_SECRET"
ENV_REFRESH_TOKEN = "TRANSIT_DRIVE_REFRESH_TOKEN"
# Resumable upload chunks must be multiples of 256 KiB.
CHUNK_BYTES = 64 * 256 * 1024
ATTEMPTS = 6
_RETRY_STATUSES = frozenset({429, 500, 502, 503, 504})
_RATE_LIMIT_REASONS = frozenset({"rateLimitExceeded", "userRateLimitExceeded"})
_SAFE_CODE = re.compile(r"[A-Za-z0-9_.-]{1,64}")
_DRIVE_ID = re.compile(r"[A-Za-z0-9_-]{1,256}")
_CITY = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_CREDENTIAL = re.compile(r"[A-Za-z0-9._~/+=-]{1,2048}")
_RECEIVED = re.compile(r"bytes=0-(\d+)")


@dataclass(frozen=True)
class Response:
    status: int
    headers: Mapping[str, str]  # lower-case names
    body: bytes


# method, url, headers, body, sink. With a sink, a successful body is written there.
Send = Callable[[str, str, Mapping[str, str], bytes | None, BinaryIO | None], Response]


def copy_body(response: http.client.HTTPResponse, sink: BinaryIO) -> None:
    """Copy a response body; a body cut short raises instead of looking complete."""
    while chunk := response.read(1 << 20):
        sink.write(chunk)
    if response.length:
        # read(amt) returns b"" at an early close instead of raising IncompleteRead.
        raise http.client.IncompleteRead(b"", response.length)


def https_send(
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: bytes | None,
    sink: BinaryIO | None = None,
) -> Response:
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname:
        raise ValueError("Drive requests must use https")
    connection = http.client.HTTPSConnection(
        parts.hostname, parts.port or 443, timeout=120, context=ssl.create_default_context()
    )
    try:
        target = parts.path + (f"?{parts.query}" if parts.query else "")
        connection.request(method, target, body=body, headers=dict(headers))
        response = connection.getresponse()
        names = {name.lower(): value for name, value in response.getheaders()}
        if sink is not None and 200 <= response.status < 300:
            copy_body(response, sink)
            return Response(response.status, names, b"")
        return Response(response.status, names, response.read())
    finally:
        connection.close()


@dataclass(frozen=True)
class DriveCredentials:
    client_id: str
    client_secret: str = field(repr=False)
    refresh_token: str = field(repr=False)

    @classmethod
    def from_env(cls, environ: Mapping[str, str] = os.environ) -> DriveCredentials:
        names = (ENV_CLIENT_ID, ENV_CLIENT_SECRET, ENV_REFRESH_TOKEN)
        if missing := [name for name in names if not environ.get(name, "").strip()]:
            raise ValueError(f"Required environment variables: {', '.join(missing)}")
        client_id, client_secret, refresh_token = (environ[name].strip() for name in names)
        return cls(client_id, client_secret, refresh_token)


def _reason(response: Response) -> str:
    """Google's short error reason, or the HTTP status: never the response text."""
    code: object = None
    try:
        value = json.loads(response.body)
    except ValueError:
        value = None
    if isinstance(value, dict):
        error = value.get("error")
        if isinstance(error, str):
            code = error
        elif isinstance(error, dict):
            errors = error.get("errors")
            if isinstance(errors, list) and errors and isinstance(errors[0], dict):
                code = errors[0].get("reason")
            code = code or error.get("status")
    if isinstance(code, str) and _SAFE_CODE.fullmatch(code):
        return code
    return f"http_{response.status}"


def _json(response: Response, operation: str) -> dict[str, Any]:
    try:
        value = json.loads(response.body)
    except ValueError:
        raise StoreError(operation, "invalid_response") from None
    if not isinstance(value, dict):
        raise StoreError(operation, "invalid_response")
    return value


def _bundle(value: Mapping[str, Any]) -> StoredBundle:
    properties = value.get("appProperties")
    md5 = value.get("md5Checksum")
    sha256 = value.get("sha256Checksum")
    try:
        size = int(value.get("size", -1))
    except (TypeError, ValueError):
        size = -1
    return StoredBundle(
        str(value.get("id", "")),
        str(value.get("name", "")),
        size,
        md5 if isinstance(md5, str) else None,
        sha256 if isinstance(sha256, str) else None,
        {str(k): str(v) for k, v in properties.items()} if isinstance(properties, dict) else {},
    )


def _marked(kind: str, **properties: str) -> str:
    terms = [f"appProperties has {{ key='{MARKER_KEY}' and value='{kind}' }}"]
    terms += [f"appProperties has {{ key='{k}' and value='{v}' }}" for k, v in properties.items()]
    return " and ".join([*terms, "trashed = false"])


class DriveArchiveStore:
    """Bundles in ``Transit raw archive/<city>/`` of the owner's Drive."""

    def __init__(
        self,
        credentials: DriveCredentials,
        *,
        upload_bytes_per_second: int | None = None,
        root_name: str = ROOT_NAME,
        send: Send = https_send,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
        chunk_bytes: int = CHUNK_BYTES,
        attempts: int = ATTEMPTS,
    ) -> None:
        if chunk_bytes <= 0 or chunk_bytes % (256 * 1024):
            raise ValueError("Upload chunks must be a positive multiple of 256 KiB")
        self._credentials = credentials
        self._rate = upload_bytes_per_second
        self._root_name = root_name
        self._send = send
        self._sleep = sleep
        self._clock = clock
        self._chunk_bytes = chunk_bytes
        self._attempts = attempts
        self._token: str | None = None
        self._token_expires = 0.0
        self._folders: dict[str, str] = {}

    def _pause(self, attempt: int) -> None:
        self._sleep(min(2.0**attempt, 32.0))

    def _access_token(self) -> str:
        if self._token is not None and self._clock() < self._token_expires:
            return self._token
        form = urlencode(
            {
                "client_id": self._credentials.client_id,
                "client_secret": self._credentials.client_secret,
                "refresh_token": self._credentials.refresh_token,
                "grant_type": "refresh_token",
            }
        ).encode()
        response = self._request(
            "token",
            "POST",
            TOKEN_URL,
            body=form,
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            authorized=False,
        )
        value = _json(response, "token")
        token = value.get("access_token")
        lifetime = value.get("expires_in")
        if not isinstance(token, str) or not token:
            raise StoreError("token", "no_access_token")
        seconds = lifetime if isinstance(lifetime, int) else 3600
        self._token = token
        self._token_expires = self._clock() + max(60, seconds - 300)
        return token

    def _request(
        self,
        operation: str,
        method: str,
        url: str,
        *,
        body: bytes | None = None,
        headers: Mapping[str, str] | None = None,
        authorized: bool = True,
        sink: BinaryIO | None = None,
        attempts: int | None = None,
    ) -> Response:
        last = "network"
        refreshed = False
        for attempt in range(self._attempts if attempts is None else attempts):
            if attempt:
                self._pause(attempt)
            request_headers = dict(headers or {})
            if authorized:
                request_headers["Authorization"] = f"Bearer {self._access_token()}"
            if sink is not None:
                sink.seek(0)
                sink.truncate()
            try:
                response = self._send(method, url, request_headers, body, sink)
            except (OSError, http.client.HTTPException):
                last = "network"
                continue
            if 200 <= response.status < 300:
                return response
            last = _reason(response)
            if response.status == 401 and authorized and not refreshed:
                self._token = None
                refreshed = True
                continue
            if response.status in _RETRY_STATUSES or (
                response.status == 403 and last in _RATE_LIMIT_REASONS
            ):
                continue
            break
        raise StoreError(operation, last)

    def _find(self, query: str) -> list[dict[str, Any]]:
        found: list[dict[str, Any]] = []
        page: str | None = None
        while True:
            params = {
                "q": query,
                "fields": f"nextPageToken,files({FILE_FIELDS})",
                "pageSize": "1000",
                "spaces": "drive",
            }
            if page:
                params["pageToken"] = page
            value = _json(self._request("list", "GET", f"{FILES_URL}?{urlencode(params)}"), "list")
            files = value.get("files")
            if isinstance(files, list):
                found.extend(f for f in files if isinstance(f, dict))
            token = value.get("nextPageToken")
            if not isinstance(token, str) or not token:
                return found
            page = token

    def _folder(self, kind: str, name: str, parent: str | None, **properties: str) -> str:
        query = _marked(kind, **properties)
        if parent is not None:
            query += f" and '{parent}' in parents"
        metadata: dict[str, Any] = {
            "name": name,
            "mimeType": FOLDER_MIME,
            "appProperties": {MARKER_KEY: kind, **properties},
        }
        if parent is not None:
            metadata["parents"] = [parent]
        folder = ""
        for attempt in range(self._attempts):
            if attempt:
                self._pause(attempt)
            found = self._find(query)
            if len(found) > 1:
                raise StoreError("folder", "duplicate_folder")
            if found:
                folder = str(found[0].get("id", ""))
                break
            try:
                # One attempt only: a create whose answer was lost may still have
                # succeeded, so look again before creating another.
                response = self._request(
                    "folder",
                    "POST",
                    f"{FILES_URL}?fields=id",
                    body=json.dumps(metadata).encode(),
                    headers={"Content-Type": "application/json; charset=UTF-8"},
                    attempts=1,
                )
            except StoreError:
                if attempt == self._attempts - 1:
                    raise
                continue
            folder = str(_json(response, "folder").get("id", ""))
            break
        if not _DRIVE_ID.fullmatch(folder):
            raise StoreError("folder", "invalid_id")
        return folder

    def _city_folder(self, city: str) -> str:
        if not _CITY.fullmatch(city):
            raise ValueError(f"Invalid city identifier: {city!r}")
        if city not in self._folders:
            if "" not in self._folders:
                self._folders[""] = self._folder("root", self._root_name, None)
            self._folders[city] = self._folder("city", city, self._folders[""], city=city)
        return self._folders[city]

    def list_bundles(self) -> list[StoredBundle]:
        return [_bundle(value) for value in self._find(_marked(MARKER_BUNDLE))]

    def upload(
        self, path: Path, *, city: str, name: str, properties: Mapping[str, str]
    ) -> StoredBundle:
        parent = self._city_folder(city)
        size = path.stat().st_size
        if size <= 0:
            raise StoreError("upload", "empty_file")
        metadata = {
            "name": name,
            "parents": [parent],
            "mimeType": "application/octet-stream",
            "appProperties": {**properties, MARKER_KEY: MARKER_BUNDLE},
        }
        started = self._request(
            "upload",
            "POST",
            f"{UPLOAD_URL}?{urlencode({'uploadType': 'resumable', 'fields': FILE_FIELDS})}",
            body=json.dumps(metadata).encode(),
            headers={
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Type": "application/octet-stream",
                "X-Upload-Content-Length": str(size),
            },
        )
        session = started.headers.get("location")
        if not session or not session.startswith(UPLOAD_URL):
            raise StoreError("upload", "no_session")
        return self._send_content(session, path, size)

    def _send_content(self, session: str, path: Path, size: int) -> StoredBundle:
        """Send the file in chunks; after a failure or a stall ask the session what it holds.

        Every attempt that moves no byte forward counts as a failure and waits, so a
        session that never advances ends after ``attempts`` instead of looping.
        """
        offset = progress = sent = failures = 0
        began = self._clock()
        ask = False
        with path.open("rb") as handle:
            while True:
                chunk = b""
                if ask:
                    headers = {"Content-Range": f"bytes */{size}", "Content-Length": "0"}
                else:
                    handle.seek(offset)
                    chunk = handle.read(self._chunk_bytes)
                    last = offset + len(chunk) - 1
                    headers = {
                        "Content-Range": f"bytes {offset}-{last}/{size}",
                        "Content-Length": str(len(chunk)),
                    }
                try:
                    response: Response | None = self._send("PUT", session, headers, chunk, None)
                except (OSError, http.client.HTTPException):
                    response = None
                reason = "network" if response is None else _reason(response)
                if response is not None and response.status in (200, 201):
                    return _bundle(_json(response, "upload"))
                if response is not None and response.status in (404, 410):
                    raise StoreError("upload", "session_expired")
                if response is not None and response.status == 308:
                    match = _RECEIVED.fullmatch(response.headers.get("range", ""))
                    received = int(match[1]) + 1 if match else 0
                    if received > size:
                        raise StoreError("upload", "invalid_range")
                    if not ask:
                        sent += len(chunk)
                        self._throttle(sent, began)
                    offset = received
                    advanced = received > progress
                    if advanced:
                        progress, failures = received, 0
                    if received < size and (advanced or ask):
                        ask = False
                        continue
                    # No byte moved, or every byte arrived yet the upload is not done.
                    reason = "upload_stalled"
                elif response is not None and not (
                    response.status in _RETRY_STATUSES
                    or (response.status == 403 and reason in _RATE_LIMIT_REASONS)
                ):
                    raise StoreError("upload", reason)
                failures += 1
                if failures >= self._attempts:
                    raise StoreError("upload", reason)
                self._pause(failures)
                ask = True

    def _throttle(self, sent: int, began: float) -> None:
        if self._rate:
            wait = sent / self._rate - (self._clock() - began)
            if wait > 0:
                self._sleep(wait)

    def download(self, bundle: StoredBundle, destination: Path) -> None:
        if not _DRIVE_ID.fullmatch(bundle.file_id):
            raise StoreError("download", "invalid_id")
        with destination.open("xb") as sink:
            self._request("download", "GET", f"{FILES_URL}/{bundle.file_id}?alt=media", sink=sink)


def client_from_json(path: Path) -> tuple[str, str]:
    """The client ID and secret from the JSON file Google offers for a Desktop app client."""
    value = json.loads(path.read_text(encoding="utf-8"))
    installed = value.get("installed") if isinstance(value, dict) else None
    if not isinstance(installed, dict):
        raise ValueError("Expected the JSON of an OAuth client of type Desktop app")
    client_id, client_secret = installed.get("client_id"), installed.get("client_secret")
    if not isinstance(client_id, str) or not isinstance(client_secret, str):
        raise ValueError("The client JSON has no client_id and client_secret")
    return client_id, client_secret


def authorize(
    client_id: str,
    client_secret: str,
    *,
    timeout_seconds: float = 300,
    open_browser: Callable[[str], object] = webbrowser.open,
    send: Send = https_send,
    echo: Callable[[str], None] = print,
) -> DriveCredentials:
    """Ask the Drive owner for consent in a browser on this machine (loopback flow, PKCE)."""
    verifier = secrets.token_urlsafe(64)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
    state = secrets.token_urlsafe(24)
    received: dict[str, str] = {}

    class Redirect(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 (http.server's handler name)
            query = parse_qs(urlsplit(self.path).query)
            if query.get("state") == [state]:
                received.update({key: values[0] for key, values in query.items()})
            self.send_response(200)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"Transit raw archive: done. You can close this tab.")

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    with HTTPServer(("127.0.0.1", 0), Redirect) as server:
        redirect = f"http://127.0.0.1:{server.server_address[1]}"
        address = (
            AUTH_URL
            + "?"
            + urlencode(
                {
                    "client_id": client_id,
                    "redirect_uri": redirect,
                    "response_type": "code",
                    "scope": SCOPE,
                    "access_type": "offline",
                    "prompt": "consent",
                    "code_challenge": challenge.rstrip(b"=").decode(),
                    "code_challenge_method": "S256",
                    "state": state,
                }
            )
        )
        echo(f"Open this address, sign in as the Drive owner and allow access:\n{address}")
        open_browser(address)
        server.timeout = 1
        deadline = time.monotonic() + timeout_seconds
        while not received and time.monotonic() < deadline:
            server.handle_request()
    if "code" not in received:
        error = received.get("error", "")
        raise StoreError("authorize", error if _SAFE_CODE.fullmatch(error) else "no_consent")
    form = urlencode(
        {
            "code": received["code"],
            "client_id": client_id,
            "client_secret": client_secret,
            "redirect_uri": redirect,
            "grant_type": "authorization_code",
            "code_verifier": verifier,
        }
    ).encode()
    response = send(
        "POST", TOKEN_URL, {"Content-Type": "application/x-www-form-urlencoded"}, form, None
    )
    if response.status != 200:
        raise StoreError("authorize", _reason(response))
    value = _json(response, "authorize")
    if SCOPE not in str(value.get("scope", "")).split():
        raise StoreError("authorize", "scope_not_granted")
    refresh_token = value.get("refresh_token")
    if not isinstance(refresh_token, str) or not refresh_token:
        raise StoreError("authorize", "no_refresh_token")
    return DriveCredentials(client_id, client_secret, refresh_token)


def write_credentials(path: Path, credentials: DriveCredentials) -> None:
    """Write an env file readable only by its owner; never replace an existing one."""
    values = (
        (ENV_CLIENT_ID, credentials.client_id),
        (ENV_CLIENT_SECRET, credentials.client_secret),
        (ENV_REFRESH_TOKEN, credentials.refresh_token),
    )
    if not all(_CREDENTIAL.fullmatch(value) for _, value in values):
        raise ValueError("A credential has characters an env file cannot hold unquoted")
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="ascii", newline="\n") as handle:
        handle.write("".join(f"{name}={value}\n" for name, value in values))
