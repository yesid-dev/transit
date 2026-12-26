"""Pin what every Record question answers over HTTP, valid or not.

The baseline in fixtures/question-behaviour.json was recorded from the Engine before
its questions were declared in one catalogue. Each case sends one request to a fresh
Engine whose answer functions are replaced by recorders, then compares the status,
headers, body, the call the question made and the lane it took. Set
TRANSIT_RECORD_QUESTION_BEHAVIOUR=1 to record the baseline again after an intended
change, and review the diff. The answer revision header is left out: it fingerprints the
Engine source, so it changes with every Engine release by design.
"""

import asyncio
import importlib
import json
import os
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest
from test_engine import http

from transit_engine.lanes import QueryLane, Ticket
from transit_engine.server import Engine
from transit_engine.store import Store

BASELINE = Path(__file__).parent / "fixtures" / "question-behaviour.json"
RECORD = os.environ.get("TRANSIT_RECORD_QUESTION_BEHAVIOUR") == "1"
CITY = "stm"
FROM, TO = "2026-01-05", "2026-01-06"
LONG_TO = "2026-02-20"
KEPT_HEADERS = (
    b"content-type",
    b"cache-control",
    b"retry-after",
    b"www-authenticate",
    b"x-engine-queued",
    b"x-transit-cleaning-version",
    b"x-transit-days-pending",
    b"x-transit-record-receipts",
)

ID_VALUES = ("A1", "%20A1", "A%0A1", "A%C2%A0B", "a+b", "x" * 257)
SAMPLES: dict[str, tuple[str, ...]] = {
    "line": ID_VALUES,
    "stop": ID_VALUES,
    "from_stop": ID_VALUES,
    "to_stop": ID_VALUES,
    "vehicle": ID_VALUES,
    "block": ID_VALUES,
    "effect": ("NO_SERVICE", "%20x"),
    "cause": ("STRIKE", "x%0A"),
    "direction": ("0", "1", "2"),
    "hour": ("0", "09", "23", "24", "x"),
    "hour_from": ("0", "23", "24"),
    "hour_to": ("0", "24", "25"),
    "route_type": ("3", "03", "12345"),
    "time_band": ("morning", "all", "noon"),
    "day_type": ("weekday", "weekend", "sunday", "holiday"),
    "departure": ("08:00:00", "123:00:00", "8:00:00", "08:60:00"),
    "alert_details": ("1", "0"),
    "include_overall": ("1", "0"),
    "include_method": ("0", "1", "2"),
    "view": ("map", "list"),
    "format": ("json", "csv", "xml"),
    "lang": ("en", "fr", "de"),
    "group": ("day", "week", "hour", "stop", "segment", "bogus"),
    "measure": ("on_time", "late", "crowding", "alert_counts", "bogus"),
    "kind": ("line", "vehicle", "segment", "bogus"),
    "class": ("all", "3:night", "bogus"),
    "limit": ("1", "100", "500", "501", "0", "x"),
    "lines": ("%5B%22A%22%5D", "%5B%22B%22%2C%22A%22%2C%22A%22%5D", "%5B%5D", "%5B1%5D", "nope"),
    "date": ("2026-01-05", "2026-1-5", "2026-02-30"),
    "step": ("15", "60", "060", "30", "x"),
    "before": ("2026-01-05", "2026-13-01"),
    "after": ("2026-01-12", "x"),
    "from": (FROM, "2026-1-5", "2026-01-07"),
    "to": (TO, "2026-02-30", "2025-12-31"),
    "zzz": ("1",),
}

BASES: dict[str, str] = {
    "/measure": f"city={CITY}&from={FROM}&to={TO}&measure=on_time",
    "/ranking": f"city={CITY}&from={FROM}&to={TO}&kind=line&measure=on_time",
    "/data-health": f"city={CITY}&from={FROM}&to={TO}",
    "/missing-data": f"city={CITY}&from={FROM}&to={TO}",
    "/gps-integrity": f"city={CITY}&from={FROM}&to={TO}",
    "/blocks": f"city={CITY}&date={FROM}&block=B1",
    "/fleet-supply": f"city={CITY}&date={FROM}",
    "/schedule-diff": f"city={CITY}&before={FROM}&after=2026-01-12",
    "/feed-validation": f"city={CITY}",
    "/search-index": f"city={CITY}",
    "/schedule-index": f"city={CITY}",
    "/schedule-map": f"city={CITY}&lines=%5B%22A%22%5D",
    "/corridor-map": f"city={CITY}",
    "/cities": "",
    "/how-we-measure": "",
}
PARAMETERS: dict[str, tuple[str, ...]] = {
    "/measure": (
        "line", "direction", "from_stop", "to_stop", "hour", "time_band", "hour_from",
        "hour_to", "day_type", "route_type", "effect", "cause", "format", "lang",
        "include_method", "stop", "departure", "vehicle", "group", "alert_details", "view",
        "include_overall", "lines", "measure", "from", "to", "kind", "zzz",
    ),
    "/ranking": (
        "line", "direction", "hour", "day_type", "route_type", "format", "lang",
        "include_method", "measure", "kind", "class", "limit", "from", "to", "stop", "zzz",
    ),
    "/data-health": ("from", "to", "group", "zzz"),
    "/missing-data": ("from", "to", "group", "format", "lang", "zzz"),
    "/gps-integrity": ("from", "to", "group", "format", "lang", "zzz"),
    "/blocks": ("date", "block", "vehicle", "line", "format", "lang", "zzz"),
    "/fleet-supply": ("date", "step", "format", "lang", "zzz"),
    "/schedule-diff": ("before", "after", "line", "direction", "format", "lang", "zzz"),
    "/feed-validation": ("date", "zzz"),
    "/search-index": ("lines", "zzz"),
    "/schedule-index": ("lines", "zzz"),
    "/schedule-map": ("lines", "zzz"),
    "/corridor-map": ("lines", "zzz"),
    "/cities": ("zzz",),
    "/how-we-measure": ("zzz",),
}
COMBINATIONS: dict[str, tuple[str, ...]] = {
    "/measure": (
        "format=csv&include_method=0",
        "format=csv&lang=fr",
        "view=map&format=csv",
        "include_overall=1&format=csv",
        "departure=08:00:00",
        "line=1&direction=0&departure=08:00:00",
        "measure=alert_counts&alert_details=1",
        f"measure=alert_counts&to={LONG_TO}",
        "measure=alert_counts&format=csv",
        "measure=vehicles&vehicle=V1",
        "measure=vehicles",
        "measure=stretch_timing",
        "measure=stretch_timing&view=map&group=stretch",
        "measure=mean_time_lost&view=map&group=segment",
        "lines=%5B%22A%22%5D&line=A",
        "hour_from=6",
        "hour_from=6&hour_to=6",
        "hour_from=22&hour_to=7",
        "hour=9&time_band=morning",
        "include_method=0",
        "include_method=0&format=csv&view=list",
        "format=xml&include_method=2&view=list",
        "group=week&format=csv",
    ),
    "/ranking": (
        "kind=vehicle",
        "kind=segment",
        "kind=vehicle&measure=on_time&limit=5",
        "format=csv&lang=fr",
        "format=csv&include_method=0",
        "include_method=0",
        "kind=line&class=all",
        "kind=bogus&from=bad",
    ),
    "/missing-data": ("format=csv&group=week", "format=csv&lang=fr"),
    "/gps-integrity": ("format=csv&group=week", "format=csv&lang=fr"),
    "/blocks": (
        "vehicle=V1",
        "line=L1",
        "block=&vehicle=V1",
        "format=csv&lang=fr",
        "format=xml&vehicle=V2",
    ),
    "/fleet-supply": ("step=15&format=csv&lang=fr",),
    "/schedule-diff": (
        "direction=1",
        "line=L1&direction=1",
        "line=L1&format=csv",
        "format=xml&direction=1",
    ),
    "/feed-validation": ("date=2026-01-05", "date=bad"),
    "/schedule-map": ("lines=%5B%22B%22%2C%22A%22%5D",),
}
EXTRA: tuple[tuple[str, str], ...] = (
    ("/ranking", f"city={CITY}&from={FROM}&to={TO}&kind=vehicle"),
    ("/ranking", f"city={CITY}&from={FROM}&to={TO}&kind=segment"),
    ("/ranking", f"city={CITY}&from={FROM}&to={TO}&kind=vehicle&measure=vehicle_days_in_service"),
    ("/ranking", f"city={CITY}&from={FROM}&to={TO}&kind=line&measure=crowding"),
    ("/measure", f"city={CITY}&from={FROM}&to={TO}&measure=on_time&group=day&format=csv&lang=fr"),
    ("/blocks", f"city={CITY}&date={FROM}&block=B1&vehicle=V1"),
    ("/blocks", f"city={CITY}&date={FROM}"),
    ("/schedule-diff", f"city={CITY}&before=2026-01-12&after={FROM}"),
)
MALFORMED = ("&", "&&", "a", "=1", "a=1=2", "%ZZ", "%E9", "é=1", "x=" + "a" * 4100)


def cases() -> Iterator[tuple[str, str, str, tuple[tuple[bytes, bytes], ...]]]:
    """Yield (name, path, query, headers) for every question, valid and not."""
    yield "unknown route", "/nowhere", "", ()
    yield "root", "/", "", ()
    for path, base in BASES.items():
        names = [part.split("=", 1)[0] for part in base.split("&") if part]
        yield f"{path} base", path, base, ()
        yield f"{path} warm", path, base, ((b"x-transit-warm", b"1"),)
        yield f"{path} public city", path, base, ((b"x-transit-require-public-city", b"1"),)
        if "city" in names:
            hidden = base.replace(f"city={CITY}", "city=nowhere")
            yield f"{path} unknown city", path, hidden, ()
            yield f"{path} unknown city public", path, hidden, (
                (b"x-transit-require-public-city", b"1"),
            )
        for name in names:
            parts = [part for part in base.split("&") if part.split("=", 1)[0] != name]
            yield f"{path} without {name}", path, "&".join(parts), ()
            yield f"{path} empty {name}", path, "&".join([*parts, f"{name}="]), ()
            if base:
                original = next(part for part in base.split("&") if part.startswith(f"{name}="))
                yield f"{path} repeated {name}", path, f"{base}&{original}", ()
        for name in PARAMETERS[path]:
            for value in SAMPLES[name]:
                parts = [part for part in base.split("&") if part.split("=", 1)[0] != name]
                query = "&".join([*parts, f"{name}={value}"]) if parts else f"{name}={value}"
                yield f"{path} {name}={value[:24]}", path, query, ()
        for extra in COMBINATIONS.get(path, ()):
            overrides = dict(part.split("=", 1) for part in extra.split("&"))
            parts = [part for part in base.split("&") if part.split("=", 1)[0] not in overrides]
            query = "&".join([*parts, extra])
            yield f"{path} with {extra[:40]}", path, query, ()
            yield f"{path} warm with {extra[:40]}", path, query, ((b"x-transit-warm", b"1"),)
        for extra_path, extra_query in EXTRA:
            if extra_path == path:
                yield f"{path} extra {extra_query[len(base) // 2:][:48]}", path, extra_query, ()
                yield f"{path} extra warm {extra_query[len(base) // 2:][:48]}", path, extra_query, (
                    (b"x-transit-warm", b"1"),
                )
        for bad in MALFORMED:
            query = f"{base}&{bad}" if base else bad
            yield f"{path} malformed {bad[:12]}", path, query, ()


CALLEES = (
    "ask",
    "answer_csv",
    "rank",
    "ranking_csv",
    "data_health",
    "missing_data",
    "missing_data_csv",
    "gps_integrity",
    "gps_integrity_csv",
    "block_shifts",
    "block_shifts_csv",
    "fleet_supply",
    "fleet_supply_csv",
    "schedule_diff",
    "schedule_diff_csv",
    "feed_validation",
    "schedule_index",
    "search_index",
    "methods",
    "city_catalog",
    "stretch_stamp",
)


def _info() -> list[dict[str, Any]]:
    return [{"id": "method", "text": "prose", "csv_columns": ["a"]}]


def _fakes(calls: list[Any], stores: dict[int, str]) -> dict[str, Callable[..., Any]]:
    def store_name(store: Any) -> str:
        return stores.get(id(store), "other")

    def note(name: str, *args: Any, **kwargs: Any) -> None:
        shown = [store_name(arg) if isinstance(arg, Store) else repr(arg) for arg in args]
        calls.append([name, shown, {key: repr(value) for key, value in sorted(kwargs.items())}])

    def ask(store: Store, question: Any) -> dict[str, Any]:
        note("ask", store, question)
        return {"measure": question.measure, "info": _info(), "evidence": {"days_pending": [1]}}

    def rank(store: Store, ranking: Any, *, with_reference: bool) -> dict[str, Any]:
        note("rank", store, ranking, with_reference=with_reference)
        return {"info": _info(), "excluded": list(range(150)), "evidence": {"days_pending": []}}

    def csv(name: str) -> Callable[..., str]:
        def render(answer: Any, language: Any, **kwargs: Any) -> str:
            note(name, language, **kwargs)
            return f"{name},{language},{sorted(kwargs.items())}\r\n{json.dumps(answer)[:80]}\r\n"

        return render

    def evidence(name: str, pending: Any = 2) -> Callable[..., dict[str, Any]]:
        def answer(*args: Any, **kwargs: Any) -> dict[str, Any]:
            note(name, *args, **kwargs)
            return {"callee": name, "evidence": {"days_pending": pending}}

        return answer

    def data_health(*args: Any) -> dict[str, Any]:
        note("data_health", *args)
        return {"days": [{"status": "present"}, {"status": "missing"}, {"status": "partial"}]}

    def feed_validation(*args: Any) -> dict[str, Any]:
        note("feed_validation", *args)
        return {"audit": "fixture"}

    def schedule_index(store: Store, city: str, today: Any, *, index: str) -> dict[str, Any]:
        note("schedule_index", store, city, index=index)
        return {"route_shapes": {"A": [1], "B": [2]}, "index": index}

    def search_index(store: Store, city: str) -> dict[str, Any]:
        note("search_index", store, city)
        return {"search": city}

    def methods() -> list[dict[str, Any]]:
        note("methods")
        return [{"id": "method"}]

    def city_catalog() -> dict[str, Any]:
        return {"providers": []}

    def stretch_stamp(store: Store, city: str) -> tuple[str, str, str]:
        return ("today", "receipts", "mirror")

    return {
        "ask": ask,
        "answer_csv": csv("answer_csv"),
        "rank": rank,
        "ranking_csv": csv("ranking_csv"),
        "data_health": data_health,
        "missing_data": evidence("missing_data"),
        "missing_data_csv": csv("missing_data_csv"),
        "gps_integrity": evidence("gps_integrity"),
        "gps_integrity_csv": csv("gps_integrity_csv"),
        "block_shifts": evidence("block_shifts"),
        "block_shifts_csv": csv("block_shifts_csv"),
        "fleet_supply": evidence("fleet_supply"),
        "fleet_supply_csv": csv("fleet_supply_csv"),
        "schedule_diff": evidence("schedule_diff"),
        "schedule_diff_csv": csv("schedule_diff_csv"),
        "feed_validation": feed_validation,
        "schedule_index": schedule_index,
        "search_index": search_index,
        "methods": methods,
        "city_catalog": city_catalog,
        "stretch_stamp": stretch_stamp,
    }


def _modules() -> list[Any]:
    modules = [importlib.import_module("transit_engine.server")]
    try:
        modules.append(importlib.import_module("transit_engine.question_catalogue"))
    except ModuleNotFoundError:
        pass
    return modules


async def _ask(
    store: Store,
    path: str,
    query: str,
    headers: tuple[tuple[bytes, bytes], ...],
    calls: list[Any],
    stores: dict[int, str],
) -> dict[str, Any]:
    engine = Engine(store, concurrency=1, queue_size=2, queue_wait_ms=1000)
    stores.clear()
    stores.update({id(engine.store): "full", id(engine.small_store): "small"})
    lanes: list[str] = []
    for name in ("record", "heavy", "catalogue", "quick"):
        lane: QueryLane = getattr(engine, name)

        def acquire(
            ticket: Ticket | None = None,
            *,
            wait: bool = True,
            _lane: QueryLane = lane,
            _name: str = name,
        ) -> Any:
            lanes.append(f"{_name}:{'wait' if wait else 'nowait'}")
            return QueryLane.acquire(_lane, ticket, wait=wait)

        lane.acquire = acquire  # type: ignore[method-assign]
    # Publish a receipts revision so dated answers carry it.
    status, _, _ = await http(engine, "/cities")
    assert status == 200
    calls.clear()
    lanes.clear()
    status, response_headers, body = await http(engine, path, query, headers=headers)
    return {
        "status": status,
        "headers": {
            name.decode(): response_headers[name].decode()
            for name in KEPT_HEADERS
            if name in response_headers
        },
        "body": body.decode(),
        "calls": list(calls),
        "lanes": lanes,
    }


def test_every_question_behaves_as_recorded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[Any] = []
    stores: dict[int, str] = {}
    for name, fake in _fakes(calls, stores).items():
        for module in _modules():
            if hasattr(module, name):
                monkeypatch.setattr(module, name, fake)
    store = Store(tmp_path.as_posix(), 12)

    async def run() -> dict[str, Any]:
        results: dict[str, Any] = {}
        for name, path, query, headers in cases():
            assert name not in results, name
            results[name] = {
                "request": [
                    path,
                    query if len(query) < 200 else f"{query[:60]}... ({len(query)} characters)",
                    [[k.decode(), v.decode()] for k, v in headers],
                ],
                **await _ask(store, path, query, headers, calls, stores),
            }
        return results

    observed = asyncio.run(run())
    if RECORD:
        rows = [
            f"{json.dumps(name)}: {json.dumps(observed[name], sort_keys=True)}"
            for name in sorted(observed)
        ]
        BASELINE.write_text("{\n" + ",\n".join(rows) + "\n}\n", "utf-8", newline="\n")
    recorded = json.loads(BASELINE.read_text("utf-8"))
    assert sorted(observed) == sorted(recorded)
    mismatches = [name for name in recorded if observed[name] != recorded[name]]
    assert not mismatches, (
        f"{len(mismatches)} of {len(recorded)} questions changed, first: {mismatches[0]}\n"
        f"recorded: {recorded[mismatches[0]]}\nobserved: {observed[mismatches[0]]}"
    )
