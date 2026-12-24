from __future__ import annotations

import base64
import hashlib
from datetime import timedelta
from io import BytesIO
from pathlib import Path

import pytest
from botocore.exceptions import ClientError

import transit_ops.ingestion.storage as storage_module
from transit_ops.ingestion.storage import (
    BronzeStorageError,
    LocalBronzeStorage,
    S3BronzeStorage,
    build_s3_client,
    get_bronze_storage,
)
from transit_ops.settings import Settings


class FakeS3Client:
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], bytes] = {}
        self.last_checksum: str | None = None
        self.close_calls = 0

    def head_object(self, Bucket: str, Key: str) -> None:  # noqa: N803
        if (Bucket, Key) not in self.objects:
            raise ClientError(
                {"Error": {"Code": "404", "Message": "Not Found"}},
                "HeadObject",
            )

    def put_object(
        self,
        *,
        Bucket: str,  # noqa: N803
        Key: str,  # noqa: N803
        Body: bytes | BytesIO,  # noqa: N803
        IfNoneMatch: str | None = None,  # noqa: N803
        ContentType: str | None = None,  # noqa: N803
        ChecksumSHA256: str | None = None,  # noqa: N803
    ) -> dict[str, object]:
        del ContentType
        if IfNoneMatch == "*" and (Bucket, Key) in self.objects:
            raise ClientError({"ResponseMetadata": {"HTTPStatusCode": 412}}, "PutObject")
        data = Body if isinstance(Body, bytes) else Body.read()
        self.last_checksum = ChecksumSHA256
        actual_b64 = base64.b64encode(hashlib.sha256(data).digest()).decode("ascii")
        if ChecksumSHA256 is not None and ChecksumSHA256 != actual_b64:
            raise ClientError({"Error": {"Code": "BadDigest"}}, "PutObject")
        self.objects[(Bucket, Key)] = data
        etag = f'"{hashlib.md5(data, usedforsecurity=False).hexdigest()}"'
        response: dict[str, object] = {"ETag": etag}
        if ChecksumSHA256 is not None:
            response["ChecksumSHA256"] = actual_b64
        return response

    def get_object(self, Bucket: str, Key: str) -> dict[str, BytesIO]:  # noqa: N803
        self.last_body = BytesIO(self.objects[(Bucket, Key)])
        return {"Body": self.last_body}

    def list_objects_v2(
        self,
        *,
        Bucket: str,  # noqa: N803
        Prefix: str,  # noqa: N803
        ContinuationToken: str = "0",  # noqa: N803
    ) -> dict[str, object]:
        keys = sorted(
            key for bucket, key in self.objects if bucket == Bucket and key.startswith(Prefix)
        )
        offset = int(ContinuationToken)
        page: dict[str, object] = {"Contents": [{"Key": key} for key in keys[offset : offset + 2]]}
        if offset + 2 < len(keys):
            page["NextContinuationToken"] = str(offset + 2)
        return page

    def close(self) -> None:
        self.close_calls += 1


def _s3_settings() -> Settings:
    return Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_ENDPOINT="https://example.r2.cloudflarestorage.com",
        BRONZE_S3_BUCKET="bronze-bucket",
        BRONZE_S3_ACCESS_KEY="access",
        BRONZE_S3_SECRET_KEY="secret",
        BRONZE_S3_REGION="auto",
    )


def test_bronze_storage_scope_is_lazy(tmp_path: Path, monkeypatch) -> None:
    construction_calls = 0

    def build_client(settings):  # noqa: ANN001, ANN202
        nonlocal construction_calls
        construction_calls += 1
        return FakeS3Client()

    monkeypatch.setattr(storage_module, "build_s3_client", build_client)

    storage_module.BronzeStorageScope(_s3_settings(), project_root=tmp_path)

    assert construction_calls == 0


def test_bronze_storage_scope_reuses_one_s3_storage_and_client(
    tmp_path: Path,
    monkeypatch,
) -> None:
    client = FakeS3Client()
    construction_calls = 0

    def build_client(settings):  # noqa: ANN001, ANN202
        nonlocal construction_calls
        construction_calls += 1
        return client

    monkeypatch.setattr(storage_module, "build_s3_client", build_client)
    scope = storage_module.BronzeStorageScope(_s3_settings(), project_root=tmp_path)

    first = scope.resolve("s3")
    second = scope.resolve("s3")

    assert first is second
    assert first.client is client
    assert second.client is client
    assert construction_calls == 1


def test_bronze_storage_scope_local_resolution_constructs_no_s3_client(
    tmp_path: Path,
    monkeypatch,
) -> None:
    monkeypatch.setattr(
        storage_module,
        "build_s3_client",
        lambda settings: pytest.fail("local resolution must not construct S3"),
    )
    scope = storage_module.BronzeStorageScope(_s3_settings(), project_root=tmp_path)

    first = scope.resolve("local")
    second = scope.resolve("local")

    assert first is second
    assert isinstance(first, LocalBronzeStorage)


def test_bronze_storage_scope_retries_failed_s3_construction(
    tmp_path: Path,
    monkeypatch,
) -> None:
    client = FakeS3Client()
    outcomes = iter([RuntimeError("constructor unavailable"), client])
    construction_calls = 0

    def build_client(settings):  # noqa: ANN001, ANN202
        nonlocal construction_calls
        construction_calls += 1
        outcome = next(outcomes)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    monkeypatch.setattr(storage_module, "build_s3_client", build_client)
    scope = storage_module.BronzeStorageScope(_s3_settings(), project_root=tmp_path)

    with pytest.raises(RuntimeError, match="constructor unavailable"):
        scope.resolve("s3")

    storage = scope.resolve("s3")

    assert storage.client is client
    assert construction_calls == 2


def test_bronze_storage_scope_close_before_resolution_is_idempotent(
    tmp_path: Path,
    monkeypatch,
) -> None:
    monkeypatch.setattr(
        storage_module,
        "build_s3_client",
        lambda settings: pytest.fail("close-before-resolution must stay lazy"),
    )
    scope = storage_module.BronzeStorageScope(_s3_settings(), project_root=tmp_path)

    scope.close()
    scope.close()


def test_bronze_storage_scope_closes_s3_client_exactly_once(
    tmp_path: Path,
    monkeypatch,
) -> None:
    client = FakeS3Client()
    monkeypatch.setattr(storage_module, "build_s3_client", lambda settings: client)
    scope = storage_module.BronzeStorageScope(_s3_settings(), project_root=tmp_path)
    scope.resolve("s3")

    scope.close()
    scope.close()

    assert client.close_calls == 1


def test_get_bronze_storage_selects_local_backend(tmp_path: Path) -> None:
    settings = Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="local",
        BRONZE_LOCAL_ROOT="./bronze",
    )

    storage = get_bronze_storage(settings, project_root=tmp_path)

    assert isinstance(storage, LocalBronzeStorage)
    assert storage.root == tmp_path / "bronze"


def test_get_bronze_storage_selects_s3_backend(tmp_path: Path) -> None:
    settings = _s3_settings()
    fake_client = FakeS3Client()

    storage = get_bronze_storage(
        settings,
        project_root=tmp_path,
        s3_client=fake_client,
    )

    assert isinstance(storage, S3BronzeStorage)
    assert storage.bucket == "bronze-bucket"
    assert storage.endpoint_url == "https://example.r2.cloudflarestorage.com"
    assert storage.describe_location("stm/trip_updates/sample.pb") == (
        "s3://bronze-bucket/stm/trip_updates/sample.pb"
    )


def test_get_bronze_storage_requires_s3_configuration(tmp_path: Path) -> None:
    settings = Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_BUCKET="bronze-bucket",
    )

    with pytest.raises(BronzeStorageError, match="S3-compatible Bronze storage requires"):
        get_bronze_storage(settings, project_root=tmp_path)


def test_build_s3_client_rejects_bucket_in_endpoint_path() -> None:
    settings = Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_ENDPOINT="https://example.r2.cloudflarestorage.com/transit-raw",
        BRONZE_S3_BUCKET="transit-raw",
        BRONZE_S3_ACCESS_KEY="access",
        BRONZE_S3_SECRET_KEY="secret",
        BRONZE_S3_REGION="auto",
    )

    with pytest.raises(BronzeStorageError, match="account-level endpoint only"):
        build_s3_client(settings)


def test_build_s3_client_rejects_bucket_with_path_segments() -> None:
    settings = Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_ENDPOINT="https://example.r2.cloudflarestorage.com",
        BRONZE_S3_BUCKET="transit-raw/extra",
        BRONZE_S3_ACCESS_KEY="access",
        BRONZE_S3_SECRET_KEY="secret",
        BRONZE_S3_REGION="auto",
    )

    with pytest.raises(BronzeStorageError, match="must be only the bucket name"):
        get_bronze_storage(settings, project_root=Path.cwd(), s3_client=FakeS3Client())


def test_build_s3_client_uses_r2_friendly_config() -> None:
    settings = Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_ENDPOINT="https://example.r2.cloudflarestorage.com/",
        BRONZE_S3_BUCKET="transit-raw",
        BRONZE_S3_ACCESS_KEY="access",
        BRONZE_S3_SECRET_KEY="secret",
        BRONZE_S3_REGION="auto",
    )

    client = build_s3_client(settings)

    assert client.meta.endpoint_url == "https://example.r2.cloudflarestorage.com"
    assert client.meta.region_name == "auto"
    assert client.meta.config.signature_version == "s3v4"
    assert client.meta.config.s3 == {"addressing_style": "path"}


@pytest.fixture(params=["local", "s3"])
def store(request, tmp_path):
    if request.param == "local":
        (tmp_path / "bronze").mkdir()
        return LocalBronzeStorage("local", tmp_path / "bronze")
    return S3BronzeStorage("s3", "bucket", "https://example.invalid", FakeS3Client())


def test_put_if_absent_refuses_an_existing_key(store, tmp_path, monkeypatch):
    if isinstance(store, S3BronzeStorage):
        monkeypatch.setattr(
            store.client, "head_object", lambda **kw: pytest.fail("unexpected HEAD")
        )
    source = tmp_path / "source"
    source.write_bytes(b"first")
    digest = hashlib.sha256(b"first").hexdigest()
    assert store.put_if_absent(source, "a/key", sha256_hex=digest) == store.describe_location(
        "a/key"
    )
    assert not source.exists()
    if isinstance(store, S3BronzeStorage):
        assert store.client.last_checksum == base64.b64encode(bytes.fromhex(digest)).decode("ascii")
    source.write_bytes(b"second")
    with pytest.raises(storage_module.ObjectAlreadyExists) as error:
        store.put_if_absent(source, "a/key")
    assert error.value.http_status == (412 if isinstance(store, S3BronzeStorage) else None)
    assert store.read_bytes("a/key") == b"first"
    assert source.read_bytes() == b"second"
    if isinstance(store, S3BronzeStorage):
        for status in (409, 500):

            def refuse(status=status, **kwargs):
                raise ClientError(
                    {
                        "Error": {"Code": str(status)},
                        "ResponseMetadata": {"HTTPStatusCode": status},
                    },
                    "PutObject",
                )

            monkeypatch.setattr(store.client, "put_object", refuse)
            expected = storage_module.ObjectAlreadyExists if status == 409 else BronzeStorageError
            with pytest.raises(expected, match=str(status)) as error:
                store.put_if_absent(source, "another")
            if status == 409:
                assert error.value.http_status == 409
            assert source.read_bytes() == b"second"


def test_put_bytes_if_absent_and_put_overwrite(store):
    digest = hashlib.sha256(b"payload").hexdigest()
    assert store.put_bytes_if_absent(b"payload", "raw/a.pb", sha256_hex=digest) == (
        store.describe_location("raw/a.pb")
    )
    assert store.read_bytes("raw/a.pb") == b"payload"
    with pytest.raises(storage_module.ObjectAlreadyExists):
        store.put_bytes_if_absent(b"other", "raw/a.pb")
    etag1 = store.put_overwrite("live/city.json", b'{"v":1}', content_type="application/json")
    etag2 = store.put_overwrite("live/city.json", b'{"v":2}', content_type="application/json")
    assert etag1 and etag2 and etag1 != etag2
    assert store.read_bytes("live/city.json") == b'{"v":2}'


def test_open_stream_reads_object_and_closes_handle(store):
    store.put_bytes_if_absent(b"0123456789", "key")
    with store.open_stream("key") as stream:
        assert b"".join(iter(lambda: stream.read(2), b"")) == b"0123456789"
        assert stream.read() == b""
    if isinstance(store, S3BronzeStorage):
        assert store.client.last_body.closed
    with pytest.raises(RuntimeError), store.open_stream("key"):
        raise RuntimeError("caller failed")
    if isinstance(store, S3BronzeStorage):
        assert store.client.last_body.closed


def test_s3_stream_and_listing_wrap_request_failures(store, monkeypatch):
    if isinstance(store, LocalBronzeStorage):
        with pytest.raises(FileNotFoundError), store.open_stream("absent"):
            pytest.fail("missing object entered")
        return

    def refuse(**kwargs):
        raise ClientError({"Error": {"Code": "AccessDenied"}}, "Request")

    monkeypatch.setattr(store.client, "get_object", refuse)
    monkeypatch.setattr(store.client, "list_objects_v2", refuse)
    with pytest.raises(BronzeStorageError, match="s3://bucket/absent"), store.open_stream("absent"):
        pytest.fail("failed request entered")
    with pytest.raises(BronzeStorageError, match="https://example.invalid"):
        list(store.list_keys("a/"))


def test_list_keys_returns_every_key_under_a_prefix(store):
    keys = [
        "a/b/2026-11-12.c2.pack.xz",
        "a/other",
        "a/b/2026-11-13.c1.pack.xz",
        "a/b/2026-11-12.c1.pack.xz",
        "z/last",
    ]
    for key in keys:
        store.put_bytes_if_absent(b"payload", key)
    assert list(store.list_keys("")) == sorted(keys)
    assert list(store.list_keys("a/b/2026-11-12.")) == [keys[3], keys[0]]
    assert list(store.list_keys("absent")) == []


def test_s3_lists_day_prefixes_across_pages_without_listing_objects():
    class PaginatedPrefixes:
        def list_objects_v2(self, *, Bucket, Prefix, Delimiter, ContinuationToken=None):
            assert Bucket == "bucket"
            assert Prefix == "city/trip_updates/captured_at_utc="
            assert Delimiter == "/"
            if ContinuationToken is None:
                return {
                    "CommonPrefixes": [{"Prefix": Prefix + "2026-11-24/"}],
                    "NextContinuationToken": "next",
                }
            assert ContinuationToken == "next"
            return {"CommonPrefixes": [{"Prefix": Prefix + "2026-11-25/"}]}

    prefix = "city/trip_updates/captured_at_utc="
    storage = S3BronzeStorage("s3", "bucket", "https://example.invalid", PaginatedPrefixes())
    assert list(storage.list_prefixes(prefix)) == [
        prefix + day for day in ("2026-11-24/", "2026-11-25/")
    ]


def test_local_list_keys_reads_only_the_folder_of_the_prefix(tmp_path, monkeypatch):
    store = LocalBronzeStorage("local", tmp_path / "bronze")
    store.ensure_ready()
    key = "a/b/2026-11-12.c1.pack.xz"
    for storage_path in (key, "z/other"):
        store.put_bytes_if_absent(b"payload", storage_path)
    rglob = Path.rglob

    def guarded_walk(path, pattern):
        assert path.is_relative_to(store.root / "a/b"), "walk visited outside a/b"
        yield from rglob(path, pattern)

    monkeypatch.setattr(Path, "rglob", guarded_walk)
    assert list(store.list_keys("a/b/2026-11-12.")) == [key]


def test_put_if_absent_leaves_no_partial_object_when_the_copy_fails(tmp_path, monkeypatch):
    store = LocalBronzeStorage("local", tmp_path / "bronze")
    store.root.mkdir()
    source = tmp_path / "source"
    source.write_bytes(b"complete")

    def fail_copy(source_handle, destination):
        destination.write(b"partial")
        raise OSError("copy failed")

    monkeypatch.setattr(storage_module.shutil, "copyfileobj", fail_copy)
    with pytest.raises(OSError, match="copy failed"):
        store.put_if_absent(source, "a/key")
    assert not store.exists("a/key")
    assert source.read_bytes() == b"complete"


def _parity_backends(tmp_path: Path) -> list[storage_module.BronzeStorage]:
    local = LocalBronzeStorage(storage_backend="local", root=tmp_path)
    remote = S3BronzeStorage("s3", "bucket", "https://example.invalid", FakeS3Client())
    for backend in (local, remote):
        backend.put_bytes_if_absent(b"present", "city/present.bin")
    return [local, remote]


def test_ordered_reads_match_across_backends(tmp_path: Path) -> None:
    keys = [f"city/{index:02d}.bin" for index in range(25)]
    results = []
    for backend in _parity_backends(tmp_path):
        for key in keys:
            backend.put_bytes_if_absent(key.encode(), key)
        for workers in (1, 4):
            results.append(
                list(backend.read_ordered(backend.read_bytes, keys, workers=workers, window=3))
            )
        assert list(backend.read_ordered(backend.read_bytes, [], workers=4, window=3)) == []
        assert list(backend.read_ordered(backend.read_bytes, keys[:1], workers=4, window=3)) == [
            keys[0].encode()
        ]
    assert all(result == [key.encode() for key in keys] for result in results)


def test_remote_ordered_reads_overlap_but_never_exceed_the_window() -> None:
    import threading

    remote = S3BronzeStorage("s3", "bucket", "https://example.invalid", FakeS3Client())
    lock = threading.Lock()
    in_flight = peak = 0
    release = threading.Event()

    def read(item: int) -> int:
        nonlocal in_flight, peak
        with lock:
            in_flight += 1
            peak = max(peak, in_flight)
            if in_flight >= 2:
                release.set()
        release.wait(timeout=5)
        with lock:
            in_flight -= 1
        return item * 2

    assert list(remote.read_ordered(read, range(12), workers=3, window=4)) == [
        item * 2 for item in range(12)
    ]
    assert 2 <= peak <= 3


def test_ordered_read_failure_propagates_on_both_backends(tmp_path: Path) -> None:
    for backend in _parity_backends(tmp_path):

        def read(item: int) -> int:
            if item == 3:
                raise ValueError("unreadable")
            return item

        with pytest.raises(ValueError, match="unreadable"):
            list(backend.read_ordered(read, range(6), workers=4, window=2))


def test_existence_shortcuts_follow_where_checking_costs_a_request(tmp_path: Path) -> None:
    local, remote = _parity_backends(tmp_path)
    # Local storage checks for real; remote storage assumes rather than paying a HEAD.
    assert local.exists_cheaply("city/present.bin") is True
    assert local.exists_cheaply("city/absent.bin") is False
    assert remote.exists_cheaply("city/absent.bin") is True
    # Only shared storage can gain an object while a claim is pending.
    assert local.exists_after_claim("city/present.bin") is False
    assert remote.exists_after_claim("city/present.bin") is True
    assert remote.exists_after_claim("city/absent.bin") is False


def test_single_host_storage_grants_leases_without_writing(tmp_path: Path) -> None:
    local = LocalBronzeStorage(storage_backend="local", root=tmp_path)
    with local.claim_lease("locks/clean-days/city/2026-06-01", duration=timedelta(hours=3)) as (
        claim
    ):
        assert claim == storage_module.LeaseClaim(acquired=True)
    assert list(tmp_path.rglob("*")) == []


def test_remote_location_is_recognised_without_opening_storage() -> None:
    assert storage_module.is_remote_location("s3://bucket/prefix") is True
    assert storage_module.is_remote_location("C:/data/raw") is False
    assert storage_module.is_remote_location("/srv/raw") is False
