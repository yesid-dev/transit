import asyncio
import json
from datetime import date
from hashlib import md5
from pathlib import Path
from typing import BinaryIO

import pytest
from test_engine import http

from transit_engine.feed_validation import feed_validation
from transit_engine.server import Engine
from transit_engine.store import Store
from transit_engine.sync_clean import R2, REMOTE, RcloneFailed, sync_validation

LATEST = "validation/v1/stm/latest.json"
DATED = "validation/v1/stm/2026-12-04.json"


def _audit(day: str, status: str = "ok") -> bytes:
    return json.dumps(
        {"schema_version": 1, "city": "stm", "service_date": day, "schedule": {"status": status}}
    ).encode()


def _store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Store:
    def refuse(self: Store) -> None:
        raise AssertionError("a feed audit must not open a database connection")

    monkeypatch.setattr(Store, "connect", refuse)
    return Store(tmp_path.as_posix(), 12)


def _publish(tmp_path: Path, key: str, body: bytes) -> None:
    target = tmp_path / key
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(body)


def test_feed_audit_is_read_from_the_mirror_without_a_database(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = _store(tmp_path, monkeypatch)
    assert feed_validation(store, "stm") is None

    _publish(tmp_path, LATEST, _audit("2026-12-05"))
    _publish(tmp_path, DATED, _audit("2026-12-04"))

    latest = feed_validation(store, "stm")
    assert latest is not None and latest["service_date"] == "2026-12-05"
    dated = feed_validation(store, "stm", date(2026, 12, 4))
    assert dated is not None and dated["service_date"] == "2026-12-04"
    assert feed_validation(store, "stm", date(2026, 12, 3)) is None
    assert feed_validation(store, "octranspo") is None


def test_feed_validation_endpoint_answers_null_until_an_audit_is_published(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = Engine(_store(tmp_path, monkeypatch), concurrency=1, queue_size=2, queue_wait_ms=1000)

    status, headers, body = asyncio.run(http(engine, "/feed-validation", "city=stm"))
    assert status == 200
    assert json.loads(body) == {"city": "stm", "validation": None}
    # The proxy keeps an answer only when it names the cleaning version it came from.
    assert headers[b"x-transit-cleaning-version"] == b"12"
    assert headers[b"cache-control"] == b"no-store"

    _publish(tmp_path, LATEST, _audit("2026-12-05"))
    _publish(tmp_path, DATED, _audit("2026-12-04", "failed"))
    status, _, body = asyncio.run(http(engine, "/feed-validation", "city=stm"))
    assert status == 200
    assert json.loads(body) == {"city": "stm", "validation": json.loads(_audit("2026-12-05"))}
    status, _, body = asyncio.run(http(engine, "/feed-validation", "city=stm&date=2026-12-04"))
    assert status == 200
    assert json.loads(body)["validation"]["schedule"] == {"status": "failed"}
    status, _, body = asyncio.run(http(engine, "/feed-validation", "city=stm&date=2026-12-01"))
    assert (status, json.loads(body)["validation"]) == (200, None)


@pytest.mark.parametrize(
    "query",
    [
        "",
        "date=2026-12-04",
        "city=stm&date=2026-2-4",
        "city=stm&date=2026-02-30",
        "city=stm&date=",
        "city=stm&date=2026-12-04&date=2026-12-05",
        "city=stm&day=2026-12-04",
        "city=not-a-city",
        "city=../stm",
    ],
)
def test_feed_validation_endpoint_refuses_invalid_cities_and_dates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, query: str
) -> None:
    engine = Engine(_store(tmp_path, monkeypatch), concurrency=1, queue_size=2, queue_wait_ms=1000)
    _publish(tmp_path, LATEST, _audit("2026-12-05"))

    status, _, body = asyncio.run(http(engine, "/feed-validation", query))

    assert status == 400
    assert set(json.loads(body)) == {"message"}


def test_an_unreadable_audit_is_an_error_not_an_absent_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    engine = Engine(_store(tmp_path, monkeypatch), concurrency=1, queue_size=2, queue_wait_ms=1000)
    _publish(tmp_path, LATEST, b'["not", "an", "audit"]')

    status, _, body = asyncio.run(http(engine, "/feed-validation", "city=stm"))

    assert (status, json.loads(body)) == (500, {"message": "feed validation failed"})


class AuditBucket(R2):
    def __init__(self, objects: dict[str, bytes]) -> None:
        self.objects = objects
        self.downloads: list[str] = []
        self.listed_md5 = True

    def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
        assert args[:2] == ("lsjson", f"{REMOTE}/validation/v1") and "--hash" in args
        if not self.objects:
            raise RcloneFailed("lsjson", 3)
        return json.dumps(
            [
                {
                    "Path": key.removeprefix("validation/v1/"),
                    "Size": len(body),
                    **(
                        {"Hashes": {"md5": md5(body, usedforsecurity=False).hexdigest()}}
                        if self.listed_md5
                        else {}
                    ),
                }
                for key, body in self.objects.items()
            ]
        ).encode()

    def download(self, key: str, stream: BinaryIO) -> None:
        self.downloads.append(key)
        stream.write(self.objects[key])


def test_mirror_copies_an_audit_again_when_it_is_replaced_in_place(tmp_path: Path) -> None:
    remote = AuditBucket(
        {
            LATEST: _audit("2026-12-04"),
            DATED: _audit("2026-12-04"),
            "validation/v1/stm/notes.txt": b"not an audit",
            "validation/v1/stm/2026-12-04/v1.json": b"{}",
        }
    )

    sync_validation(remote, tmp_path, 0, check=True)
    assert remote.downloads == [] and not (tmp_path / LATEST).exists()

    sync_validation(remote, tmp_path, 0)
    assert sorted(remote.downloads) == [DATED, LATEST]
    assert (tmp_path / LATEST).read_bytes() == _audit("2026-12-04")
    assert not (tmp_path / "validation/v1/stm/notes.txt").exists()

    remote.downloads.clear()
    sync_validation(remote, tmp_path, 0)
    assert remote.downloads == []

    # The next day's audit has the same size as yesterday's: only its bytes differ.
    remote.objects[LATEST] = _audit("2026-12-05")
    assert len(remote.objects[LATEST]) == len(_audit("2026-12-04"))
    sync_validation(remote, tmp_path, 0)
    assert remote.downloads == [LATEST]
    assert (tmp_path / LATEST).read_bytes() == _audit("2026-12-05")
    assert (tmp_path / DATED).read_bytes() == _audit("2026-12-04")
    assert not list(tmp_path.rglob("*.part"))


def test_mirror_tolerates_no_audits_and_an_audit_changing_mid_copy(tmp_path: Path) -> None:
    sync_validation(AuditBucket({}), tmp_path, 0)
    assert list(tmp_path.iterdir()) == []

    class Failing(AuditBucket):
        def run(self, *args: str, output: BinaryIO | int = -1) -> bytes:
            raise RcloneFailed("lsjson", 1)

    with pytest.raises(RuntimeError, match="rclone exit 1"):
        sync_validation(Failing({}), tmp_path, 0)

    class Changing(AuditBucket):
        def download(self, key: str, stream: BinaryIO) -> None:
            stream.write(self.objects[key] + (b" " if key == LATEST else b""))

    sync_validation(
        Changing({LATEST: _audit("2026-12-05"), DATED: _audit("2026-12-04")}), tmp_path, 0
    )
    assert not (tmp_path / LATEST).exists()
    assert (tmp_path / DATED).read_bytes() == _audit("2026-12-04")

    # Without a listed checksum a copy cannot be trusted as current, so it is taken again.
    unhashed = AuditBucket({DATED: _audit("2026-12-04")})
    unhashed.listed_md5 = False
    sync_validation(unhashed, tmp_path, 0)
    assert unhashed.downloads == [DATED]
