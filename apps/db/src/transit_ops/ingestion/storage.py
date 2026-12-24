from __future__ import annotations

import base64
import logging
import os
import re
import shutil
from collections import deque
from collections.abc import Callable, Iterable, Iterator
from concurrent.futures import Future, ThreadPoolExecutor
from contextlib import AbstractContextManager, contextmanager, nullcontext, suppress
from dataclasses import dataclass
from datetime import timedelta
from email.utils import parsedate_to_datetime
from hashlib import md5
from itertools import chain, islice
from pathlib import Path, PureWindowsPath
from tempfile import NamedTemporaryFile
from typing import Any, Protocol, cast
from uuid import uuid4

from botocore.exceptions import BotoCoreError, ClientError

from transit_ops.core.models import StorageBackend
from transit_ops.s3 import ObjectStorageError as BronzeStorageError
from transit_ops.s3 import (
    build_s3_client as build_s3_client,
)
from transit_ops.s3 import (
    create_s3_client,
    normalize_s3_endpoint,
    validated_s3_target,
)
from transit_ops.settings import Settings

logger = logging.getLogger(__name__)
_S3_URL = re.compile(r"s3://([a-z0-9][a-z0-9.-]*)(?:/([a-zA-Z0-9._/-]*))?")
_DELETABLE_LIVE_BUNDLE = re.compile(
    r"^(?:[A-Za-z0-9._-]+/)*live/v2/bundles/[a-z0-9][a-z0-9_-]{0,63}/trips\.[a-f0-9]{12}\.bin$"
)
_DELETABLE_CLEAN_DAY_OBJECT = re.compile(
    r"^(?:[A-Za-z0-9._-]+/)*(?:"
    r"[a-z0-9][a-z0-9_-]{0,63}/\d{4}-\d{2}-\d{2}/v[1-9][0-9]*/[A-Za-z0-9._-]+"
    r"|rollups/v1/[a-z0-9][a-z0-9_-]{0,63}/\d{4}-\d{2}-\d{2}/v[1-9][0-9]*\.json"
    r"|stretch/v[1-9][0-9]*/[a-z0-9][a-z0-9_-]{0,63}/\d{4}-\d{2}-\d{2}/[A-Za-z0-9._-]+"
    r")$"
)


def _validate_deletable_path(storage_path: str) -> None:
    if "\\" in storage_path or not _DELETABLE_LIVE_BUNDLE.fullmatch(storage_path):
        raise ValueError(f"Refusing to delete protected storage path: {storage_path!r}")
    if any(part in {".", ".."} for part in storage_path.split("/")):
        raise ValueError(f"Refusing to delete invalid storage path: {storage_path!r}")


def _validate_deletable_clean_day_path(storage_path: str) -> None:
    if "\\" in storage_path or not _DELETABLE_CLEAN_DAY_OBJECT.fullmatch(storage_path):
        raise ValueError(f"Refusing to delete protected storage path: {storage_path!r}")
    if any(part in {".", ".."} for part in storage_path.split("/")):
        raise ValueError(f"Refusing to delete invalid storage path: {storage_path!r}")


class ObjectAlreadyExists(FileExistsError):
    def __init__(self, message: str, http_status: int | None = None) -> None:
        super().__init__(message)
        self.http_status = http_status


class ByteStream(Protocol):
    def read(self, size: int = -1) -> bytes: ...


@dataclass(frozen=True)
class ObjectLeaseHead:
    etag: str
    state: str
    age: timedelta


@dataclass(frozen=True)
class LeaseClaim:
    """The outcome of claiming an exclusive lease on one storage key."""

    acquired: bool
    # True when the claim replaced a holder whose lease had already expired.
    took_over: bool = False


class ConditionalLeaseStore(Protocol):
    def head_lease(self, key: str) -> ObjectLeaseHead | None: ...

    def put_lease(
        self,
        key: str,
        *,
        body: bytes,
        state: str,
        if_none_match: str | None = None,
        if_match: str | None = None,
    ) -> str | None: ...


@contextmanager
def conditional_lease(
    store: ConditionalLeaseStore, key: str, *, duration: timedelta
) -> Iterator[LeaseClaim]:
    """Hold a lease object through conditional writes, so hosts sharing storage take turns."""
    current = store.head_lease(key)
    takeover = False
    if current is None:
        if_none_match: str | None = "*"
        if_match: str | None = None
    else:
        if current.state == "held":
            if current.age < duration:
                yield LeaseClaim(acquired=False)
                return
            takeover = True
        elif current.state != "open":
            raise ValueError(f"Unexpected lease state: {key}")
        if_none_match = None
        if_match = current.etag

    acquired_etag = store.put_lease(
        key,
        body=uuid4().hex.encode(),
        state="held",
        if_none_match=if_none_match,
        if_match=if_match,
    )
    if acquired_etag is None:
        yield LeaseClaim(acquired=False)
        return

    try:
        yield LeaseClaim(acquired=True, took_over=takeover)
    finally:
        # Each write gets a different ETag. A late retry must never release a
        # different owner's lease or acquire against an earlier open version.
        store.put_lease(key, body=uuid4().hex.encode(), state="open", if_match=acquired_etag)


def _sha256_b64(sha256_hex: str) -> str:
    return base64.b64encode(bytes.fromhex(sha256_hex)).decode("ascii")


@dataclass(frozen=True)
class BronzeStorage:
    storage_backend: str

    def ensure_ready(self) -> None:
        return

    def claim_lease(
        self, key: str, *, duration: timedelta
    ) -> AbstractContextManager[LeaseClaim]:
        """Claim exclusive work on ``key`` for up to ``duration`` across every host.

        Storage that only one host writes needs no coordination and always grants it.
        """
        del key, duration
        return nullcontext(LeaseClaim(acquired=True))

    def exists_after_claim(self, storage_path: str) -> bool:
        """Whether another host wrote ``storage_path`` while a claim was pending.

        Storage that only one host writes cannot change under a granted claim, so it
        answers without reading.
        """
        del storage_path
        return False

    def exists_cheaply(self, storage_path: str) -> bool:
        """Whether an object exists, assuming it does where checking costs a request.

        Callers rewrite objects on a schedule before they expire, so only storage on
        this machine, where the check is free, is actually checked.
        """
        return self.exists(storage_path)

    def read_ordered[T, R](
        self, read: Callable[[T], R], items: Iterable[T], *, workers: int, window: int
    ) -> Iterator[R]:
        """Yield ``read(item)`` for each item in order.

        Remote storage overlaps up to ``workers`` reads with at most ``window`` results
        in flight, never a whole day of payloads; local reads run one at a time.
        """
        del workers, window
        yield from map(read, items)

    def put_if_absent(
        self, temp_path: Path, storage_path: str, *, sha256_hex: str | None = None
    ) -> str:
        raise NotImplementedError

    def put_bytes_if_absent(
        self, data: bytes, storage_path: str, *, sha256_hex: str | None = None
    ) -> str:
        raise NotImplementedError

    def put_overwrite(
        self, storage_path: str, body: bytes, *, content_type: str = "application/json"
    ) -> str:
        raise NotImplementedError

    def open_stream(self, storage_path: str) -> AbstractContextManager[ByteStream]:
        raise NotImplementedError

    def list_keys(self, prefix: str) -> Iterator[str]:
        raise NotImplementedError

    def list_prefixes(self, prefix: str) -> Iterator[str]:
        """List immediate child prefixes, using slash as the delimiter."""
        raise NotImplementedError

    def read_bytes(self, storage_path: str) -> bytes:
        raise NotImplementedError

    def exists(self, storage_path: str) -> bool:
        raise NotImplementedError

    def delete_overwritable(self, storage_path: str) -> None:
        """Remove an object written with ``put_overwrite``; a missing object is not an error."""
        raise NotImplementedError

    def delete_clean_day_object(self, storage_path: str) -> None:
        """Remove one clean-day object under a strict city/date/version allowlist."""
        raise NotImplementedError

    def describe_location(self, storage_path: str) -> str:
        raise NotImplementedError


type BronzeStorageResolver = Callable[[str], BronzeStorage]


@dataclass(frozen=True)
class LocalBronzeStorage(BronzeStorage):
    root: Path

    def ensure_ready(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)

    def _validated_destination(self, storage_path: str) -> tuple[Path, list[Path]]:
        key = Path(storage_path)
        windows_key = PureWindowsPath(storage_path)
        if key.anchor or windows_key.anchor or ".." in key.parts or ".." in windows_key.parts:
            raise ValueError(f"invalid_archive_destination: {storage_path}")
        final_path = self.root / key
        root = self.root.absolute()
        if (
            final_path.absolute() == root
            or not final_path.absolute().is_relative_to(root)
            or not final_path.resolve().is_relative_to(root.resolve())
        ):
            raise ValueError(f"invalid_archive_destination: {storage_path}")
        if not root.is_dir():
            raise ValueError(f"archive_root_missing: {self.root}")
        directories = []
        for directory in final_path.absolute().parents:
            directories.append(directory)
            if directory == root:
                break
        return final_path, directories

    def _atomic_link_write(
        self, storage_path: str, write_body: Callable[[Any], None]
    ) -> str:
        final_path, directories = self._validated_destination(storage_path)
        final_path.parent.mkdir(parents=True, exist_ok=True)
        temporary = final_path.with_name(f".transit-bronze-{uuid4().hex}.tmp")
        created = linked = False
        try:
            with temporary.open("xb") as destination:
                created = True
                write_body(destination)
                destination.flush()
                os.fsync(destination.fileno())
            # Only completed, closed files become visible at the object key.
            try:
                os.link(temporary, final_path)
                linked = True
            except FileExistsError as exc:
                raise ObjectAlreadyExists(
                    f"Bronze archive path already exists: {final_path}"
                ) from exc
            if os.name != "nt":
                # Windows cannot fsync directories; file fsync above is mandatory.
                for directory in directories:
                    descriptor = os.open(directory, os.O_RDONLY | cast(Any, os).O_DIRECTORY)
                    try:
                        os.fsync(descriptor)
                    finally:
                        os.close(descriptor)
        except BaseException as failure:
            if created:
                for path in (temporary, final_path) if linked else (temporary,):
                    try:
                        path.unlink(missing_ok=True)
                    except OSError as cleanup_error:
                        failure.add_note(f"Temporary Bronze cleanup failed: {cleanup_error}")
            raise
        else:
            temporary.unlink()
        return str(final_path)

    def put_if_absent(
        self, temp_path: Path, storage_path: str, *, sha256_hex: str | None = None
    ) -> str:
        del sha256_hex

        def copy_source(destination: Any) -> None:
            with temp_path.open("rb") as source:
                shutil.copyfileobj(source, destination)

        location = self._atomic_link_write(storage_path, copy_source)
        temp_path.unlink()
        return location

    def put_bytes_if_absent(
        self, data: bytes, storage_path: str, *, sha256_hex: str | None = None
    ) -> str:
        del sha256_hex
        return self._atomic_link_write(storage_path, lambda dest: dest.write(data))

    def put_overwrite(
        self, storage_path: str, body: bytes, *, content_type: str = "application/json"
    ) -> str:
        del content_type
        target = self.root / storage_path
        target.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(dir=target.parent, delete_on_close=False) as artifact:
            artifact.write(body)
            artifact.close()
            Path(artifact.name).replace(target)
        return f'"{md5(body, usedforsecurity=False).hexdigest()}"'

    @contextmanager
    def open_stream(self, storage_path: str) -> Iterator[ByteStream]:
        with (self.root / Path(storage_path)).open("rb") as stream:
            yield stream

    def list_keys(self, prefix: str) -> Iterator[str]:
        folder = self.root / prefix.rpartition("/")[0]
        if not folder.is_dir():
            return
        yield from sorted(
            path.relative_to(self.root).as_posix()
            for path in folder.rglob("*")
            if path.is_file() and path.relative_to(self.root).as_posix().startswith(prefix)
        )

    def list_prefixes(self, prefix: str) -> Iterator[str]:
        folder = self.root / prefix.rpartition("/")[0]
        if folder.is_dir():
            for path in sorted(folder.iterdir()):
                key = path.relative_to(self.root).as_posix() + "/"
                if key.startswith(prefix) and path.is_dir():
                    yield key

    def read_bytes(self, storage_path: str) -> bytes:
        return (self.root / Path(storage_path)).read_bytes()

    def exists(self, storage_path: str) -> bool:
        return (self.root / Path(storage_path)).exists()

    def delete_overwritable(self, storage_path: str) -> None:
        _validate_deletable_path(storage_path)
        target, _ = self._validated_destination(storage_path)
        target.unlink(missing_ok=True)

    def delete_clean_day_object(self, storage_path: str) -> None:
        _validate_deletable_clean_day_path(storage_path)
        target, _ = self._validated_destination(storage_path)
        target.unlink(missing_ok=True)

    def describe_location(self, storage_path: str) -> str:
        return str(self.root / Path(storage_path))


@dataclass(frozen=True)
class S3BronzeStorage(BronzeStorage):
    bucket: str
    endpoint_url: str
    client: Any

    def claim_lease(
        self, key: str, *, duration: timedelta
    ) -> AbstractContextManager[LeaseClaim]:
        return conditional_lease(self, key, duration=duration)

    def exists_after_claim(self, storage_path: str) -> bool:
        return self.exists(storage_path)

    def exists_cheaply(self, storage_path: str) -> bool:
        del storage_path
        return True

    def read_ordered[T, R](
        self, read: Callable[[T], R], items: Iterable[T], *, workers: int, window: int
    ) -> Iterator[R]:
        pending = iter(items)
        if workers <= 1:
            yield from map(read, pending)
            return
        first = list(islice(pending, 2))
        if len(first) < 2:
            # A pool for a single read only adds a thread.
            yield from map(read, first)
            return
        in_flight: deque[Future[R]] = deque()
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for item in chain(first, pending):
                in_flight.append(pool.submit(read, item))
                if len(in_flight) >= window:
                    yield in_flight.popleft().result()
            while in_flight:
                yield in_flight.popleft().result()

    def _put_create_only(
        self, storage_path: str, body: object, *, sha256_hex: str | None = None
    ) -> str:
        params: dict[str, object] = {
            "Bucket": self.bucket,
            "Key": storage_path,
            "Body": body,
            "IfNoneMatch": "*",
        }
        expected_b64 = _sha256_b64(sha256_hex) if sha256_hex is not None else None
        if expected_b64 is not None:
            params["ChecksumSHA256"] = expected_b64
        try:
            response = self.client.put_object(**params)
        except (BotoCoreError, ClientError, OSError) as exc:
            status = (
                exc.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
                if isinstance(exc, ClientError)
                else None
            )
            message = (
                f"Failed to upload Bronze artifact to {self.describe_location(storage_path)} "
                f"via endpoint {self.endpoint_url}: {exc}"
            )
            if status in (409, 412):
                raise ObjectAlreadyExists(f"{message} (HTTP {status})", status) from exc
            raise BronzeStorageError(message) from exc
        if (
            expected_b64 is not None
            and isinstance(response, dict)
            and (returned := response.get("ChecksumSHA256")) is not None
            and returned != expected_b64
        ):
            raise BronzeStorageError(
                f"Uploaded object checksum mismatch at {self.describe_location(storage_path)}"
            )
        return self.describe_location(storage_path)

    def put_if_absent(
        self, temp_path: Path, storage_path: str, *, sha256_hex: str | None = None
    ) -> str:
        with temp_path.open("rb") as handle:
            location = self._put_create_only(storage_path, handle, sha256_hex=sha256_hex)
        temp_path.unlink(missing_ok=True)
        return location

    def put_bytes_if_absent(
        self, data: bytes, storage_path: str, *, sha256_hex: str | None = None
    ) -> str:
        return self._put_create_only(storage_path, data, sha256_hex=sha256_hex)

    def put_overwrite(
        self, storage_path: str, body: bytes, *, content_type: str = "application/json"
    ) -> str:
        result = self.client.put_object(
            Bucket=self.bucket,
            Key=storage_path,
            Body=body,
            ContentType=content_type,
        )
        etag = result.get("ETag")
        if not isinstance(etag, str) or not etag:
            raise ValueError("Live storage did not return an ETag")
        return etag

    def head_lease(self, key: str) -> ObjectLeaseHead | None:
        try:
            current = self.client.head_object(Bucket=self.bucket, Key=key)
        except ClientError as error:
            if error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404:
                return None
            raise
        server_time = parsedate_to_datetime(current["ResponseMetadata"]["HTTPHeaders"]["date"])
        return ObjectLeaseHead(
            etag=str(current["ETag"]),
            state=str(current["Metadata"]["state"]),
            age=server_time - current["LastModified"],
        )

    def put_lease(
        self,
        key: str,
        *,
        body: bytes,
        state: str,
        if_none_match: str | None = None,
        if_match: str | None = None,
    ) -> str | None:
        params: dict[str, object] = {
            "Bucket": self.bucket,
            "Key": key,
            "Body": body,
            "Metadata": {"state": state},
        }
        if if_none_match is not None:
            params["IfNoneMatch"] = if_none_match
        if if_match is not None:
            params["IfMatch"] = if_match
        try:
            acquired = self.client.put_object(**params)
        except ClientError as error:
            if error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 412:
                return None
            raise
        return str(acquired["ETag"])

    @contextmanager
    def open_stream(self, storage_path: str) -> Iterator[ByteStream]:
        try:
            body = self.client.get_object(Bucket=self.bucket, Key=storage_path)["Body"]
        except (BotoCoreError, ClientError, OSError) as exc:
            raise BronzeStorageError(
                "Failed to download Bronze artifact from "
                f"{self.describe_location(storage_path)} via endpoint {self.endpoint_url}: {exc}"
            ) from exc
        try:
            yield body
        finally:
            body.close()

    def list_keys(self, prefix: str) -> Iterator[str]:
        yield from sorted(self._list(prefix, {}, "Contents", "Key"))

    def list_prefixes(self, prefix: str) -> Iterator[str]:
        yield from self._list(prefix, {"Delimiter": "/"}, "CommonPrefixes", "Prefix")

    def _list(
        self, prefix: str, request: dict[str, str], collection: str, field: str
    ) -> Iterator[str]:
        try:
            while True:
                page = self.client.list_objects_v2(Bucket=self.bucket, Prefix=prefix, **request)
                yield from (item[field] for item in page.get(collection, []))
                token = page.get("NextContinuationToken")
                if token is None:
                    break
                request["ContinuationToken"] = token
        except (BotoCoreError, ClientError, OSError) as exc:
            raise BronzeStorageError(
                f"Failed to list Bronze artifacts at {self.describe_location(prefix)} "
                f"via endpoint {self.endpoint_url}: {exc}"
            ) from exc

    def read_bytes(self, storage_path: str) -> bytes:
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=storage_path)
            body = response["Body"]
            try:
                payload = cast(bytes, body.read())
            except BaseException:
                with suppress(Exception):
                    if hasattr(body, "close"):
                        body.close()
                raise
            if hasattr(body, "close"):
                body.close()
            return payload
        except (BotoCoreError, ClientError, OSError) as exc:
            raise BronzeStorageError(
                "Failed to download Bronze artifact from "
                f"{self.describe_location(storage_path)} via endpoint {self.endpoint_url}: {exc}"
            ) from exc

    def exists(self, storage_path: str) -> bool:
        try:
            self.client.head_object(Bucket=self.bucket, Key=storage_path)
        except ClientError as exc:
            error_code = str(exc.response.get("Error", {}).get("Code", ""))
            if error_code in {"404", "NoSuchKey", "NotFound"}:
                return False
            raise BronzeStorageError(
                "Failed to check Bronze artifact existence at "
                f"{self.describe_location(storage_path)} via endpoint {self.endpoint_url}: {exc}"
            ) from exc
        except BotoCoreError as exc:
            raise BronzeStorageError(
                "Failed to check Bronze artifact existence at "
                f"{self.describe_location(storage_path)} via endpoint {self.endpoint_url}: {exc}"
            ) from exc
        return True

    def delete_overwritable(self, storage_path: str) -> None:
        _validate_deletable_path(storage_path)
        self.client.delete_object(Bucket=self.bucket, Key=storage_path)

    def delete_clean_day_object(self, storage_path: str) -> None:
        _validate_deletable_clean_day_path(storage_path)
        self.client.delete_object(Bucket=self.bucket, Key=storage_path)

    def describe_location(self, storage_path: str) -> str:
        return f"s3://{self.bucket}/{storage_path}"


def is_remote_location(location: str) -> bool:
    """Whether a storage location names shared object storage rather than a local directory."""
    return location.startswith("s3://")


def storage_for_location(
    location: str, role: str, *, max_pool_connections: int = 10
) -> tuple[BronzeStorage, str]:
    """Open local directory or s3://bucket[/prefix] storage from CLEAN_<ROLE>_S3_* env vars."""
    if not is_remote_location(location):
        return LocalBronzeStorage(storage_backend="local", root=Path(location)), ""
    parsed = _S3_URL.fullmatch(location)
    if not parsed or any(part in {".", ".."} for part in (parsed[2] or "").split("/")):
        raise ValueError(f"Expected {role.lower()} S3 URL in s3://bucket[/prefix] form")
    bucket, prefix = parsed[1], (parsed[2] or "").strip("/")
    env = f"CLEAN_{role}_S3_"
    names = [env + key for key in ("ENDPOINT", "ACCESS_KEY_ID", "SECRET_ACCESS_KEY")]
    if missing := [name for name in names if not os.environ.get(name)]:
        raise ValueError(f"Required environment variables: {', '.join(missing)}")
    endpoint_raw, access_key, secret_key = (os.environ[name] for name in names)
    endpoint = normalize_s3_endpoint(endpoint_raw, label=names[0])
    client = create_s3_client(
        endpoint=endpoint,
        bucket=bucket,
        access_key=access_key,
        secret_key=secret_key,
        region=os.environ.get(env + "REGION", "auto"),
        session_token=os.environ.get(env + "SESSION_TOKEN"),
        max_pool_connections=max_pool_connections,
    )
    return S3BronzeStorage("s3", bucket, endpoint, client), f"{prefix}/" if prefix else ""


def resolve_local_bronze_root(settings: Settings, *, project_root: Path) -> Path:
    configured_root = Path(settings.BRONZE_LOCAL_ROOT)
    if configured_root.is_absolute():
        return configured_root
    return project_root / configured_root


def get_bronze_storage(
    settings: Settings,
    *,
    project_root: Path,
    storage_backend: str | None = None,
    s3_client: object = None,
) -> BronzeStorage:
    resolved_backend = StorageBackend(storage_backend or settings.BRONZE_STORAGE_BACKEND)
    if resolved_backend == StorageBackend.LOCAL:
        return LocalBronzeStorage(
            storage_backend=resolved_backend.value,
            root=resolve_local_bronze_root(settings, project_root=project_root),
        )
    if resolved_backend == StorageBackend.S3:
        endpoint_url, bucket_name = validated_s3_target(settings)
        return S3BronzeStorage(
            storage_backend=resolved_backend.value,
            bucket=bucket_name,
            endpoint_url=endpoint_url,
            client=s3_client if s3_client is not None else build_s3_client(settings),
        )
    raise ValueError(f"Unsupported BRONZE_STORAGE_BACKEND '{resolved_backend.value}'.")


class BronzeStorageScope:
    """Worker-lifetime owner for lazy Bronze storage and S3 client reuse."""

    def __init__(self, settings: Settings, *, project_root: Path) -> None:
        self._settings = settings
        self._project_root = project_root
        self._storage_by_backend: dict[StorageBackend, BronzeStorage] = {}
        self._s3_client: object | None = None
        self._closed = False

    def resolve(self, storage_backend: str) -> BronzeStorage:
        if self._closed:
            raise RuntimeError("Bronze storage scope is closed.")

        resolved_backend = StorageBackend(storage_backend)
        cached_storage = self._storage_by_backend.get(resolved_backend)
        if cached_storage is not None:
            return cached_storage

        s3_client = None
        if resolved_backend == StorageBackend.S3:
            s3_client = self._s3_client
            if s3_client is None:
                s3_client = build_s3_client(self._settings)
                self._s3_client = s3_client

        storage = get_bronze_storage(
            self._settings,
            project_root=self._project_root,
            storage_backend=resolved_backend.value,
            s3_client=s3_client,
        )
        self._storage_by_backend[resolved_backend] = storage
        return storage

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True

        close = getattr(self._s3_client, "close", None)
        if callable(close):
            close()
