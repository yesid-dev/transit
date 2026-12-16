import hashlib
import http.client
import io
import json
import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any, BinaryIO
from urllib.parse import parse_qs, urlsplit

import pytest

from transit_ops.raw_archive.drive import (
    FILES_URL,
    TOKEN_URL,
    UPLOAD_URL,
    DriveArchiveStore,
    DriveCredentials,
    Response,
    copy_body,
    write_credentials,
)
from transit_ops.raw_archive.store import StoreError

CREDENTIALS = DriveCredentials("client.apps.googleusercontent.com", "client-secret", "refresh-1")
CHUNK = 256 * 1024
_TERM = re.compile(r"appProperties has \{ key='([^']+)' and value='([^']+)' \}")


def _json(value: object, status: int = 200, headers: Mapping[str, str] | None = None) -> Response:
    return Response(status, dict(headers or {}), json.dumps(value).encode())


class FakeDrive:
    """Just enough of Drive API v3 for the archive: token, list, folders, uploads."""

    def __init__(self) -> None:
        self.files: dict[str, dict[str, Any]] = {}
        self.content: dict[str, bytes] = {}
        self.sessions: dict[str, tuple[dict[str, Any], int, bytearray]] = {}
        self.drop_chunk_at: int | None = None
        self.refresh_ok = True
        self.token_requests = 0
        self.ids = 0
        # Chunk answers to give instead of storing the chunk, in order.
        self.chunk_answers: list[Response] = []
        self.lose_folder_answer = False

    def _new_id(self) -> str:
        self.ids += 1
        return f"id{self.ids}"

    def __call__(
        self,
        method: str,
        url: str,
        headers: Mapping[str, str],
        body: bytes | None,
        sink: BinaryIO | None,
    ) -> Response:
        parts = urlsplit(url)
        query = {k: v[0] for k, v in parse_qs(parts.query).items()}
        if url == TOKEN_URL:
            self.token_requests += 1
            if not self.refresh_ok:
                return _json({"error": "invalid_grant", "error_description": "Token revoked"}, 400)
            return _json({"access_token": "access-1", "expires_in": 3599})
        if "upload_id" in query:
            return self._chunk(query["upload_id"], headers, body or b"")
        assert headers["Authorization"] == "Bearer access-1"
        if method == "GET" and url.startswith(FILES_URL + "?"):
            return self._list(query)
        if method == "GET" and query.get("alt") == "media":
            assert sink is not None
            sink.write(self.content[parts.path.rsplit("/", 1)[1]])
            return Response(200, {}, b"")
        metadata = json.loads(body or b"{}")
        if method == "POST" and url.startswith(FILES_URL):
            file_id = self._new_id()
            self.files[file_id] = {"id": file_id, **metadata}
            if self.lose_folder_answer:
                self.lose_folder_answer = False
                raise TimeoutError("the folder was created but the answer was lost")
            return _json({"id": file_id})
        if method == "POST" and url.startswith(UPLOAD_URL):
            assert query["uploadType"] == "resumable"
            session = self._new_id()
            self.sessions[session] = (
                metadata,
                int(headers["X-Upload-Content-Length"]),
                bytearray(),
            )
            return Response(200, {"location": f"{UPLOAD_URL}?upload_id={session}"}, b"")
        raise AssertionError(f"unexpected request {method} {url}")

    def _list(self, query: Mapping[str, str]) -> Response:
        wanted = dict(_TERM.findall(query["q"]))
        parent = re.search(r"'([^']+)' in parents", query["q"])
        matches = [
            f
            for f in self.files.values()
            if all(f.get("appProperties", {}).get(k) == v for k, v in wanted.items())
            and (parent is None or parent[1] in f.get("parents", []))
        ]
        # Two per page, so every listing has to follow nextPageToken.
        start = int(query.get("pageToken", "0"))
        page: dict[str, Any] = {"files": matches[start : start + 2]}
        if start + 2 < len(matches):
            page["nextPageToken"] = str(start + 2)
        return _json(page)

    def _chunk(self, session: str, headers: Mapping[str, str], body: bytes) -> Response:
        metadata, total, received = self.sessions[session]
        content_range = headers["Content-Range"]
        if content_range != f"bytes */{total}" and self.chunk_answers:
            return self.chunk_answers.pop(0)
        if content_range != f"bytes */{total}":
            first = int(re.fullmatch(r"bytes (\d+)-\d+/\d+", content_range)[1])  # type: ignore[index]
            assert first == len(received)
            if first == self.drop_chunk_at:
                self.drop_chunk_at = None
                # Half the chunk arrives, then the connection drops.
                received.extend(body[: len(body) // 2])
                raise ConnectionResetError("connection reset by peer")
            received.extend(body)
        if len(received) < total:
            headers = {"range": f"bytes=0-{len(received) - 1}"} if received else {}
            return Response(308, headers, b"")
        del self.sessions[session]
        data = bytes(received)
        file_id = self._new_id()
        self.files[file_id] = {
            "id": file_id,
            **metadata,
            "size": str(len(data)),
            "md5Checksum": hashlib.md5(data, usedforsecurity=False).hexdigest(),
            "sha256Checksum": hashlib.sha256(data).hexdigest(),
        }
        self.content[file_id] = data
        return _json(self.files[file_id])


def _store(drive: FakeDrive) -> DriveArchiveStore:
    return DriveArchiveStore(CREDENTIALS, send=drive, sleep=lambda _: None, chunk_bytes=CHUNK)


def test_upload_resumes_after_a_dropped_chunk_and_lists_and_downloads(tmp_path: Path) -> None:
    drive = FakeDrive()
    drive.drop_chunk_at = CHUNK
    store = _store(drive)
    data = bytes(range(256)) * (CHUNK * 3 // 256 - 100)
    bundle = tmp_path / "stm_2026-12-08.tar"
    bundle.write_bytes(data)

    stored = store.upload(bundle, city="stm", name=bundle.name, properties={"city": "stm"})

    assert (stored.size, stored.sha256) == (len(data), hashlib.sha256(data).hexdigest())
    assert stored.properties == {"city": "stm", "transit_raw_archive": "bundle-v1"}
    for n in range(3):
        name = f"octranspo_2026-12-0{n + 1}.tar"
        (tmp_path / name).write_bytes(name.encode())
        store.upload(tmp_path / name, city="octranspo", name=name, properties={})

    listed = store.list_bundles()
    assert sorted(b.name for b in listed) == [
        "octranspo_2026-12-01.tar",
        "octranspo_2026-12-02.tar",
        "octranspo_2026-12-03.tar",
        "stm_2026-12-08.tar",
    ]
    folders = [f for f in drive.files.values() if "size" not in f]
    assert sorted(f["name"] for f in folders) == ["Transit raw archive", "octranspo", "stm"]
    store.download(stored, tmp_path / "copy")
    assert (tmp_path / "copy").read_bytes() == data
    # One access token served every request.
    assert drive.token_requests == 1


def test_a_revoked_refresh_token_names_the_reason_and_never_a_secret(tmp_path: Path) -> None:
    drive = FakeDrive()
    drive.refresh_ok = False

    with pytest.raises(StoreError) as raised:
        _store(drive).list_bundles()

    assert raised.value.code == "invalid_grant"
    message = str(raised.value)
    assert all(secret not in message for secret in ("client-secret", "refresh-1", "revoked"))
    assert "client-secret" not in repr(CREDENTIALS)


def test_credentials_file_is_never_replaced(tmp_path: Path) -> None:
    path = tmp_path / "archive.env"
    write_credentials(path, CREDENTIALS)
    assert path.read_text(encoding="ascii").splitlines() == [
        "TRANSIT_DRIVE_CLIENT_ID=client.apps.googleusercontent.com",
        "TRANSIT_DRIVE_CLIENT_SECRET=client-secret",
        "TRANSIT_DRIVE_REFRESH_TOKEN=refresh-1",
    ]
    with pytest.raises(FileExistsError):
        write_credentials(path, CREDENTIALS)
    assert (
        DriveCredentials.from_env(
            dict(line.split("=", 1) for line in path.read_text(encoding="ascii").splitlines())
        )
        == CREDENTIALS
    )


def _upload(store: DriveArchiveStore, tmp_path: Path, size: int) -> object:
    path = tmp_path / "stm_2026-12-08.tar"
    path.write_bytes(b"x" * size)
    return store.upload(path, city="stm", name=path.name, properties={})


def test_an_upload_that_never_advances_stops_after_its_attempts(tmp_path: Path) -> None:
    drive = FakeDrive()
    pauses: list[float] = []
    store = DriveArchiveStore(CREDENTIALS, send=drive, sleep=pauses.append, chunk_bytes=CHUNK)
    # The session keeps answering "incomplete" without taking a byte.
    drive.chunk_answers = [Response(308, {}, b"")] * 50

    with pytest.raises(StoreError) as raised:
        _upload(store, tmp_path, CHUNK * 2)

    assert raised.value.code == "upload_stalled"
    assert len(pauses) == 5 and len(drive.chunk_answers) > 40
    assert not any("size" in f for f in drive.files.values())


def test_rate_limited_chunks_back_off_and_resume(tmp_path: Path) -> None:
    drive = FakeDrive()
    pauses: list[float] = []
    store = DriveArchiveStore(CREDENTIALS, send=drive, sleep=pauses.append, chunk_bytes=CHUNK)
    limited = _json({"error": {"errors": [{"reason": "userRateLimitExceeded"}]}}, 403)
    drive.chunk_answers = [limited, limited]

    stored = _upload(store, tmp_path, CHUNK * 2)

    assert stored.size == CHUNK * 2  # type: ignore[attr-defined]
    assert pauses == [2.0, 4.0]


def test_a_folder_created_with_a_lost_answer_is_found_not_duplicated(tmp_path: Path) -> None:
    drive = FakeDrive()
    drive.lose_folder_answer = True
    store = _store(drive)

    _upload(store, tmp_path, 10)
    # A later run, with nothing cached, still finds exactly one of each folder.
    (tmp_path / "next").mkdir()
    _upload(_store(drive), tmp_path / "next", 10)

    folders = [f for f in drive.files.values() if "size" not in f]
    assert sorted(f["name"] for f in folders) == ["Transit raw archive", "stm"]


def test_a_body_cut_short_is_an_error_not_a_complete_download() -> None:
    class Socket:
        def __init__(self, data: bytes) -> None:
            self.data = data

        def makefile(self, mode: str) -> io.BytesIO:
            return io.BytesIO(self.data)

    response = http.client.HTTPResponse(
        Socket(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhello")  # type: ignore[arg-type]
    )
    response.begin()

    with pytest.raises(http.client.IncompleteRead):
        copy_body(response, io.BytesIO())
