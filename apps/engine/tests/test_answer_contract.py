"""The Answer contract matches what the Engine answers, and the web's copy is current.

Real answers come from a fresh Engine over the synthetic store test_engine builds: every
request of the question-behaviour set, then every measure, alone and grouped, and every
ranking kind. The diagnostics' richer answers are checked where their own tests build them.
"""

import asyncio
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any, get_args
from urllib.parse import parse_qsl

import pytest
from test_engine import THURSDAY, _build_store, http
from test_question_behaviour import CITY, cases
from test_vehicle_labels import (
    _prepare_vehicle_store,
    _setup_declarations,
    _write_label_side_file,
)

from transit_engine import answer_contract
from transit_engine.answer_contract import (
    TARGET,
    BlockShiftsAnswer,
    DiagnosticEvidence,
    FleetSupplyAnswer,
    GpsIntegrityAnswer,
    MeasureAnswer,
    RankingAnswer,
    SeriesAnswer,
    SeriesEvidence,
    WindowEvidence,
    answer_for,
    public_text,
    violations,
)
from transit_engine.blocks import block_shifts
from transit_engine.gps_integrity import gps_integrity
from transit_engine.measures.model import SELECTIONS, STATES, VEHICLE_RANKING_DEFAULT
from transit_engine.question_catalogue import QUESTIONS
from transit_engine.server import Engine
from transit_engine.store import Store

GROUPS = ("day", "hour", "weekday_hour", "line", "stop_id", "direction", "departure")
KINDS = ("line", "stop", "departure", "vehicle", "segment")


@pytest.fixture(scope="module")
def store(tmp_path_factory: pytest.TempPathFactory) -> Store:
    return _build_store(tmp_path_factory.mktemp("answers"), cleaning_version=3)


def _answers(store: Store, requests: Iterator[tuple[str, str]]) -> Iterator[tuple[str, Any]]:
    for path, query in requests:
        app = Engine(store, concurrency=1, queue_size=0, queue_wait_ms=50)
        status, headers, body = asyncio.run(http(app, path, query))
        if status == 200 and headers[b"content-type"].startswith(b"application/json"):
            yield f"{path}?{query}", json.loads(body)


def _conformance(store: Store, requests: Iterator[tuple[str, str]]) -> tuple[int, list[str]]:
    checked, found = 0, list[str]()
    for request, answer in _answers(store, requests):
        path, query = request.split("?", 1)
        params = dict(parse_qsl(query, keep_blank_values=True))
        declared = answer_for(path.strip("/"), params)
        if declared is None:
            continue
        checked += 1
        measure = params.get("measure") if path == "/measure" else None
        found.extend(f"{request}: {item}" for item in violations(declared, answer, measure))
    return checked, found


def test_the_web_copy_is_current() -> None:
    assert TARGET.read_text("utf-8") == public_text(), (
        "Refresh it from apps/engine: uv run --locked python -m transit_engine.answer_contract"
    )


def test_every_question_with_a_declared_answer_is_in_the_catalogue() -> None:
    assert set(answer_contract.QUESTION_ANSWERS) <= {question.name for question in QUESTIONS}


def test_the_request_set_answers_conform(store: Store) -> None:
    requests = ((path, query) for _, path, query, headers in cases() if not headers)
    checked, found = _conformance(store, requests)
    assert checked > 100
    assert found == []


def test_every_measure_and_ranking_answer_conforms(store: Store) -> None:
    base = f"city={CITY}&from={THURSDAY}&to={THURSDAY}"

    def requests() -> Iterator[tuple[str, str]]:
        for measure, (family, _) in sorted(SELECTIONS.items()):
            yield "/measure", f"{base}&measure={measure}"
            yield "/measure", f"{base}&measure={measure}&line=A"
            # A family answers every one of its measures, so its groups cover theirs.
            for group in GROUPS if measure == family.id else ():
                yield "/measure", f"{base}&measure={measure}&group={group}"
            for kind in KINDS:
                yield "/ranking", f"{base}&measure={measure}&kind={kind}"
        yield "/measure", f"{base}&measure=alert_counts&alert_details=1"
        yield "/measure", f"{base}&measure=vehicles&vehicle=V1&group=day&include_overall=1"
        yield "/measure", f"{base}&measure=delay_distribution"
        yield "/how-we-measure", ""

    checked, found = _conformance(store, requests())
    assert checked > 150
    assert found == []


def test_a_renamed_or_unknown_key_is_a_violation(store: Store) -> None:
    [(_, answer)] = _answers(
        store, iter([("/measure", f"city={CITY}&from={THURSDAY}&to={THURSDAY}&measure=on_time")])
    )
    assert violations(MeasureAnswer, answer, "on_time") == []
    renamed = {**answer, "note": answer["coverage_note"]}
    del renamed["coverage_note"]
    assert violations(MeasureAnswer, renamed) == [
        ".note: not declared in MeasureAnswer",
        ".coverage_note: missing from MeasureAnswer",
    ]
    counts = {**answer["evidence"]["counts"], "clasified": 0}
    misspelt = {**answer, "evidence": {**answer["evidence"], "counts": counts}}
    assert violations(MeasureAnswer, misspelt, "on_time") == [
        "evidence.counts.clasified: not declared for punctuality"
    ]


def test_days_pending_lists_dates_in_measures_and_counts_days_in_diagnostics() -> None:
    assert WindowEvidence.__annotations__["days_pending"] == list[answer_contract.IsoDate]
    assert SeriesEvidence.__annotations__["days_pending"] == list[answer_contract.IsoDate]
    assert DiagnosticEvidence.__annotations__["days_pending"] is int


def test_fleet_supply_steps_are_the_catalogue_steps() -> None:
    [question] = [question for question in QUESTIONS if question.name == "fleet-supply"]
    [step] = [param for param in question.params if param.name == "step"]
    steps = get_args(FleetSupplyAnswer.__annotations__["step_minutes"])
    assert step.rule is not None
    assert [str(value) for value in steps] == list(step.rule.values or ())


def test_the_export_is_closed_json_schema() -> None:
    contract = json.loads(Path(TARGET).read_text("utf-8"))
    for name, node in contract["$defs"].items():
        if "enum" in node:
            continue
        assert node["additionalProperties"] is False, name
        assert set(node["required"]) <= set(node["properties"]), name
    assert contract["$defs"]["WindowEvidence"]["properties"]["days_pending"] == {
        "type": "array",
        "items": {"type": "string"},
    }
    assert contract["$defs"]["DiagnosticEvidence"]["properties"]["days_pending"] == {
        "type": "integer",
    }


def test_every_ranking_exclusion_reason_has_a_state_in_the_contract() -> None:
    contract = json.loads(Path(TARGET).read_text("utf-8"))
    defs = contract["$defs"]

    def enum_values(node: dict[str, Any]) -> set[str]:
        if "$ref" in node:
            return enum_values(defs[node["$ref"].split("/")[-1]])
        if "enum" in node:
            return set(node["enum"])
        if "anyOf" in node:
            return set().union(*(enum_values(option) for option in node["anyOf"]))
        return set()

    exclusion_reasons = enum_values(defs["ExcludedRow"]["properties"]["reason"])
    ranking_states = enum_values(defs["RankingAnswer"]["properties"]["state"])
    assert exclusion_reasons <= set(STATES)
    assert exclusion_reasons <= ranking_states
    assert set(contract["states"]) == set(STATES)


def test_labelled_city_answers_conform_to_the_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Every optional vehicle display label field is emitted on a labelled city and conforms."""
    _setup_declarations(tmp_path, monkeypatch)
    day = THURSDAY
    labels = {"uuid-1": "2204", "uuid-2": "2602"}

    blocked_root = tmp_path / "blocked"
    store = _prepare_vehicle_store(blocked_root, "demo", day, long_first_vehicle=True)
    _write_label_side_file(blocked_root, "demo", day, labels, version=store.cleaning_version)

    base = f"city=demo&from={day}&to={day}"
    answers = dict(
        _answers(
            store,
            iter(
                [
                    ("/measure", f"{base}&measure=vehicles&vehicle=uuid-1"),
                    (
                        "/measure",
                        f"{base}&measure=vehicles&vehicle=uuid-1&group=day&include_overall=1",
                    ),
                    ("/measure", f"{base}&measure=vehicle_days_in_service&group=vehicle"),
                    ("/ranking", f"{base}&measure={VEHICLE_RANKING_DEFAULT}&kind=vehicle"),
                ]
            ),
        )
    )
    single = answers[f"/measure?{base}&measure=vehicles&vehicle=uuid-1"]
    series = answers[f"/measure?{base}&measure=vehicles&vehicle=uuid-1&group=day&include_overall=1"]
    fleet = answers[f"/measure?{base}&measure=vehicle_days_in_service&group=vehicle"]
    ranking = answers[f"/ranking?{base}&measure={VEHICLE_RANKING_DEFAULT}&kind=vehicle"]

    assert single["label"] == "2204"
    assert series["label"] == "2204"
    assert series["overall"]["label"] == "2204"
    assert {c["key"]["vehicle"]: c["label"] for c in fleet["cells"]} == labels
    assert ranking["rows"] and all("label" in row for row in ranking["rows"])
    assert ranking["excluded"] and all("label" in row for row in ranking["excluded"])

    assert violations(MeasureAnswer, single, "vehicles") == []
    assert violations(SeriesAnswer, series, "vehicles") == []
    assert violations(SeriesAnswer, fleet, "vehicle_days_in_service") == []
    assert violations(RankingAnswer, ranking) == []

    by_block = block_shifts(store, "demo", day, block="B1")
    by_line_blocks = block_shifts(store, "demo", day, line="L1")
    assert by_block["trips"][0]["vehicle_label"] == "2204"
    assert by_block["trips"][1]["swapped_from_vehicle_label"] == "2204"
    assert [v["label"] for v in by_block["vehicles"]] == ["2204", "2602"]
    assert by_line_blocks["candidates"][0]["partner_labels"] == labels
    assert violations(BlockShiftsAnswer, by_block) == []
    assert violations(BlockShiftsAnswer, by_line_blocks) == []

    unblocked_root = tmp_path / "unblocked"
    unblocked_store = _prepare_vehicle_store(unblocked_root, "demo", day, include_blocks=False)
    _write_label_side_file(
        unblocked_root, "demo", day, labels, version=unblocked_store.cleaning_version
    )
    by_line_vehicles = block_shifts(unblocked_store, "demo", day, line="L1")
    assert {c["id"]: c["label"] for c in by_line_vehicles["candidates"]} == labels
    assert violations(BlockShiftsAnswer, by_line_vehicles) == []

    gps = gps_integrity(store, "demo", day, day)
    assert gps["examples"][0]["vehicle_label"] == "2204"
    assert violations(GpsIntegrityAnswer, gps) == []
