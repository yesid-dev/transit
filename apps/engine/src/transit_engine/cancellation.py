"""Stop DuckDB work owned by a disconnected request."""

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from threading import Lock
from typing import Any, Self, cast

import duckdb


class QueryAbandoned(Exception):
    pass


class QueryCancellation:
    def __init__(self) -> None:
        self._lock = Lock()
        self._stopped = False
        self._connections: set[duckdb.DuckDBPyConnection] = set()

    def stop(self) -> None:
        with self._lock:
            self._stopped = True
            for conn in self._connections:
                conn.interrupt()

    @property
    def stopped(self) -> bool:
        with self._lock:
            return self._stopped

    def check(self) -> None:
        with self._lock:
            if self._stopped:
                raise QueryAbandoned

    @contextmanager
    def track(self, conn: duckdb.DuckDBPyConnection) -> Iterator[None]:
        with self._lock:
            if self._stopped:
                raise QueryAbandoned
            self._connections.add(conn)
        try:
            yield
        finally:
            with self._lock:
                self._connections.remove(conn)


class _CheckedConnection:
    def __init__(
        self, connection: duckdb.DuckDBPyConnection, cancellation: QueryCancellation
    ) -> None:
        self._connection = connection
        self._cancellation = cancellation

    def execute(self, query: duckdb.Statement | str, parameters: object | None = None) -> Self:
        # DuckDB can clear an interrupt issued while the connection was idle.
        self._cancellation.check()
        self._connection.execute(query, parameters)
        return self

    def __getattr__(self, name: str) -> Any:
        return getattr(self._connection, name)


current_query: ContextVar[QueryCancellation | None] = ContextVar("current_query", default=None)


def check_query() -> None:
    if (cancellation := current_query.get()) is not None:
        cancellation.check()


@contextmanager
def track_connection(conn: duckdb.DuckDBPyConnection) -> Iterator[duckdb.DuckDBPyConnection]:
    with conn:
        cancellation = current_query.get()
        if cancellation is None:
            yield conn
        else:
            with cancellation.track(conn):
                # The proxy preserves the connection methods used by engine callers.
                yield cast(duckdb.DuckDBPyConnection, _CheckedConnection(conn, cancellation))
