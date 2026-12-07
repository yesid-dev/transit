"""Shared pytest fixtures and StoreIO test doubles for the Engine suite."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path
from typing import cast

import duckdb
import pytest

from transit_engine.store import Store, StoreIO


class DummyConnection:
    """Minimal context-manager stand-in when a remote StoreIO handles all IO without DuckDB."""

    def __enter__(self) -> DummyConnection:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def close(self) -> None:
        pass


class FakeStoreIO(StoreIO):
    """Configurable StoreIO adapter for tests: fake remote buckets, record IO, or forbid DuckDB."""

    def __init__(
        self,
        *,
        forbid_connect: str | None = None,
        dummy_connect: bool = False,
        remote_prefix: str | None = None,
        remote_sizes: dict[str, int] | None = None,
        local_mirror: Path | None = None,
    ) -> None:
        self.forbid_connect = forbid_connect
        self.dummy_connect = dummy_connect
        self.remote_prefix = remote_prefix.rstrip("/") if remote_prefix is not None else None
        self.remote_sizes = remote_sizes
        self.local_mirror = local_mirror
        self.globs: list[str] = []
        self.heads: list[str] = []
        self.reads: list[str] = []
        self.probed: list[str] = []

    def _matches_remote(self, path: str) -> bool:
        if self.remote_prefix is None:
            return False
        return path == self.remote_prefix or path.startswith(f"{self.remote_prefix}/")

    def _mirror_path(self, path: str) -> Path:
        assert self.remote_prefix is not None and self.local_mirror is not None
        rel = path.removeprefix(self.remote_prefix).lstrip("/")
        return self.local_mirror / rel if rel else self.local_mirror

    def connect(self, store: Store) -> duckdb.DuckDBPyConnection:
        if self.forbid_connect is not None:
            raise AssertionError(self.forbid_connect)
        if self.dummy_connect:
            return cast(duckdb.DuckDBPyConnection, DummyConnection())
        return super().connect(store)

    def list_glob(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        directory: str,
        pattern: str,
    ) -> list[str]:
        if self._matches_remote(directory):
            self.globs.append(directory)
            if self.remote_sizes is not None:
                if directory == self.remote_prefix:
                    return list(self.remote_sizes)
                prefix = f"{directory.rstrip('/')}/"
                return [path for path in self.remote_sizes if path.startswith(prefix)]
            if self.local_mirror is not None:
                local = self._mirror_path(directory)
                if not local.is_dir():
                    return []
                return [f"{directory}/{item.name}" for item in sorted(local.glob(pattern))]
        return super().list_glob(store, conn, directory, pattern)

    def read_bytes(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> bytes | None:
        self.reads.append(path)
        if self._matches_remote(path) and self.local_mirror is not None:
            if present is not None and path not in present:
                return None
            local = self._mirror_path(path)
            if not local.is_file():
                raise duckdb.HTTPException(f'HTTP Error: Unable to connect to URL "{path}" (404)')
            return local.read_bytes()
        return super().read_bytes(store, conn, path, present=present)

    def file_size(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        path: str,
        *,
        present: set[str] | None = None,
    ) -> int | None:
        if self._matches_remote(path):
            self.heads.append(path)
            if present is not None and path not in present:
                return None
            if self.remote_sizes is not None:
                return self.remote_sizes.get(path)
            if self.local_mirror is not None:
                local = self._mirror_path(path)
                return local.stat().st_size if local.is_file() else None
        return super().file_size(store, conn, path, present=present)

    def probe_directory(
        self,
        store: Store,
        conn: duckdb.DuckDBPyConnection | None,
        directory: str,
    ) -> tuple[bytes | None, set[str] | None]:
        self.probed.append(directory)
        return super().probe_directory(store, conn, directory)


@pytest.fixture
def make_store_io() -> Callable[..., FakeStoreIO]:
    """Factory fixture returning FakeStoreIO adapters for Store seam tests."""

    def factory(
        *,
        forbid_connect: str | None = None,
        dummy_connect: bool = False,
        remote_prefix: str | None = None,
        remote_sizes: dict[str, int] | None = None,
        local_mirror: Path | None = None,
    ) -> FakeStoreIO:
        return FakeStoreIO(
            forbid_connect=forbid_connect,
            dummy_connect=dummy_connect,
            remote_prefix=remote_prefix,
            remote_sizes=remote_sizes,
            local_mirror=local_mirror,
        )

    return factory
