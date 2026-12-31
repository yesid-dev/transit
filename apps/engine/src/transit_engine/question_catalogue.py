"""The Question catalogue: every public Record question, declared once.

Each row names a question, its parameters and their rules, the lane it runs in and the
cache and warm-up policy the proxy applies to it. The Engine routes, parses and cancels
from these rows, and `server.Engine` runs every row with one handler. The proxy reads
the public part of the catalogue from a generated file at build time:

    uv run --locked python -m transit_engine.question_catalogue

rewrites apps/data-proxy/src/question-catalogue.json and the web's copy,
apps/web/src/lib/engine/question-catalogue.json. A test fails while either is stale.

A parameter's rule is the public contract, which the proxy enforces before a question
reaches the Engine. The Engine checks again what it needs to build its call, with its
own messages, so a direct caller still gets the answers it got before.

`CAPABILITIES` is what this Engine answers, built from the same rows: each question it
answers, the parameters it accepts and the values it accepts for them, and the map
readings it draws. The Engine sends it with its cities answer, so a newer proxy decides
what to ask this Engine before it asks.
"""

import json
import re
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Any, Literal, cast
from urllib.parse import parse_qs

from transit_engine.blocks import block_shifts, block_shifts_csv
from transit_engine.coverage import missing_data, missing_data_csv
from transit_engine.declarations import public_declaration, service_zone
from transit_engine.feed_validation import feed_validation
from transit_engine.fleet_supply import VALID_STEPS, fleet_supply, fleet_supply_csv
from transit_engine.gps_integrity import gps_integrity, gps_integrity_csv
from transit_engine.health import data_health
from transit_engine.measures import (
    ALERT_COUNTS_ID,
    CORRIDOR_RANKING_DEFAULT,
    MAP_READINGS,
    SELECTIONS,
    STRETCH_MEASURES,
    VEHICLE_RANKING_DEFAULT,
    EntityKind,
    Language,
    Question,
    answer_csv,
    ask,
)
from transit_engine.ranking import DEFAULT_LIMIT, Ranking, rank, ranking_csv
from transit_engine.schedule_diff import schedule_diff, schedule_diff_csv
from transit_engine.search import schedule_index, search_index
from transit_engine.series import VALID_DAY_TYPES, SeriesGroup
from transit_engine.store import Store

type Payload = dict[str, Any] | str
type Answer = tuple[Payload, int]
type Output = Literal["json", "csv"]

PUBLIC_FILE = (
    Path(__file__).resolve().parents[3] / "data-proxy" / "src" / "question-catalogue.json"
)
# The web builds its questions from its own copy: the Engine host's warm runner is built from
# apps/web alone, so the web cannot read the proxy's.
WEB_FILE = Path(__file__).resolve().parents[3] / "web" / "src" / "lib" / "engine" / (
    "question-catalogue.json"
)
REFRESH_COMMAND = "uv run --locked python -m transit_engine.question_catalogue"
# A city's id as a question path carries it: the proxy refuses any other form before asking
# its index and live questions, and the web checks the same form before building one.
CITY_ID = "[a-z0-9][a-z0-9_-]{0,63}"


@dataclass(frozen=True)
class Rule:
    """What a parameter value must look like.

    `schedule_id` is an identifier copied from a published feed: no surrounding space and
    no control characters. `date` is YYYY-MM-DD, `line_ids` a JSON array of schedule IDs
    and `id_list` a comma-separated list of them; their rows check those further.
    """

    kind: Literal["one_of", "pattern", "integer", "schedule_id", "date", "line_ids", "id_list"]
    values: tuple[str, ...] = ()
    pattern: str | None = None
    minimum: int | None = None
    maximum: int | None = None

    def check(self, value: str) -> bool:
        if self.kind == "one_of":
            return value in self.values
        if self.kind == "schedule_id":
            return value.isprintable() and value == value.strip()
        if self.kind in ("pattern", "integer"):
            if re.fullmatch(cast(str, self.pattern), value) is None:
                return False
            return self.kind == "pattern" or (
                cast(int, self.minimum) <= int(value) <= cast(int, self.maximum)
            )
        raise TypeError(f"{self.kind} values are checked by their question")

    def public(self) -> dict[str, Any]:
        shown: dict[str, Any] = {"kind": self.kind}
        if self.values:
            shown["values"] = list(self.values)
        for name in ("pattern", "minimum", "maximum"):
            if (value := getattr(self, name)) is not None:
                shown[name] = value
        return shown


def one_of(*values: str) -> Rule:
    return Rule("one_of", values=values)


def pattern(expression: str) -> Rule:
    """A whole-value regular expression, written to mean the same in Python and JavaScript."""
    return Rule("pattern", pattern=expression)


SCHEDULE_ID = Rule("schedule_id")
DATE = Rule("date")
LINE_IDS = Rule("line_ids", maximum=256)
MEASURE = pattern("[a-z][a-z0-9_]*")
DIRECTION = one_of("0", "1")
HOUR = pattern("[01]?[0-9]|2[0-3]")
HOUR_TO = pattern("[01]?[0-9]|2[0-4]")
ROUTE_TYPE = pattern("[0-9]{1,4}")
DEPARTURE = pattern("[0-9]{2,6}:[0-5][0-9]:[0-5][0-9]")
TIME_BAND = one_of("all", "overnight", "morning", "midday", "afternoon", "evening")
DAY_TYPE = one_of(*sorted(VALID_DAY_TYPES))
GROUP = one_of(
    "day", "week", "hour", "day_type", "weekday_hour", "direction", "stop", "departure", "line",
    "stop_id", "segment", "line_stop", "stretch", "vehicle", "effect", "cause",
)
PERIOD_GROUP = one_of("day", "week")
KIND = one_of("line", "stop", "departure", "vehicle", "segment")
CLASS = pattern("all|(?:[0-9]+|unknown|mixed):(?:night|frequent|regular)")
LIMIT = Rule("integer", pattern="[0-9]{1,3}", minimum=1, maximum=500)
STEP = one_of(*(str(step) for step in VALID_STEPS))
FORMAT = one_of("json", "csv")
LANG = one_of("en", "fr")
FLAG = one_of("1")
INCLUDE_METHOD = one_of("0", "1")
VIEW = one_of("map")
# Every measure name the Engine answers; the public rule only checks their spelling.
MEASURE_NAMES = tuple(sorted(SELECTIONS))


@dataclass(frozen=True)
class Param:
    """One query parameter of a question.

    `default` is the value the Engine uses when the parameter is left out. `forwarded`
    is false for a parameter only the proxy reads. `engine_optional` marks a parameter
    the public route requires while the Engine still answers without it. `accepted`
    lists the values the Engine answers when they are narrower than the rule.
    """

    name: str
    rule: Rule | None = None
    required: bool = False
    default: str | None = None
    forwarded: bool = True
    engine_optional: bool = False
    accepted: tuple[str, ...] = ()

    def capability(self) -> list[str] | bool:
        """The values the Engine accepts, or true when its rule is not a list of values."""
        values = self.accepted or (self.rule.values if self.rule is not None else ())
        return list(values) if values else True

    def public(self) -> dict[str, Any]:
        shown: dict[str, Any] = {"name": self.name, "required": self.required}
        if self.rule is not None:
            shown["rule"] = self.rule.public()
        if self.default is not None:
            shown["default"] = self.default
        if not self.forwarded:
            shown["forwarded"] = False
        return shown


type Lane = Literal["record", "heavy", "catalogue"]
type Cache = Literal["record", "index", "live", "cities"]


@dataclass(frozen=True)
class QuestionRow:
    """One public question.

    city: "path" questions name a city (/v2/{city}/{name}, and `city` for the Engine);
        "none" questions are the same for every city.
    lane: where the Engine queues it. A record question takes the heavy lane when it is
        a warm-up or a period scan (`heavy`), and the quick lane when `quick` says so.
        None: the Engine answers it at once, or never sees it.
    cache: how the proxy keeps answers. "record" answers are keyed by cleaning version,
        answer revision and record receipts; "index" answers are kept until they are
        older than `refresh_s` and then refreshed; "live" answers come from the live
        publication for a few seconds; "cities" is the provider catalogue.
    warm: whether the proxy's warm-up route may ask it.
    dated: it answers a period of Closed days, so its answers carry the receipts revision.
    parsing: "strict" queries refuse bad encoding, blanks and repeats; "schedule" queries
        keep the older index parsing.
    presence: the Engine's message for missing, repeated, unknown or blank parameters.
    arguments: builds the call's arguments from the parsed parameters, or raises
        ValueError with the Engine's message.
    answer: runs the question on a store and returns its payload and pending days.
    public_city: when the Engine checks that the city is public before admission:
        "always", or "on_request" when the proxy asks for it. None: `answer` decides.
    small_store: reads small files, so a one-thread connection is enough.
    detached: answers within a soft deadline and keeps running for the reader's retry.
    failure: the log label and the message of a failed answer.
    value_errors_are_400: a ValueError from `answer` is the caller's mistake.
    cancel_on_disconnect: a caller leaving stops the work.
    """

    name: str
    params: tuple[Param, ...] = ()
    city: Literal["path", "none"] = "path"
    lane: Lane | None = None
    cache: Cache = "record"
    refresh_s: int | None = None
    warm: bool = False
    dated: bool = False
    parsing: Literal["strict", "schedule"] = "strict"
    presence: str = ""
    arguments: Callable[[dict[str, str]], Any] | None = None
    answer: Callable[[Store, Any], Answer] | None = None
    public_city: Literal["always", "on_request"] | None = "always"
    small_store: bool = False
    heavy: Callable[[Any], bool] | None = None
    quick: Callable[[Any], bool] | None = None
    detached: Callable[[Any], bool] | None = None
    failure: tuple[str, str] = ("engine query", "query failed")
    value_errors_are_400: bool = False
    cancel_on_disconnect: bool = True
    _names: frozenset[str] = field(init=False, repr=False, compare=False)
    _required: frozenset[str] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        city = {"city"} if self.city == "path" else set()
        engine = [param for param in self.params if param.forwarded]
        object.__setattr__(self, "_names", frozenset(city | {param.name for param in engine}))
        object.__setattr__(
            self,
            "_required",
            frozenset(
                city
                | {param.name for param in engine if param.required and not param.engine_optional}
            ),
        )

    @property
    def path(self) -> str:
        return f"/{self.name}"

    def fields(self, raw: bytes) -> dict[str, str]:
        """Parse the Engine query string of this question, with defaults filled in."""
        if self.parsing == "schedule":
            return self._schedule_fields(raw)
        if len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw):
            raise ValueError("invalid query string")
        found = parse_qs(
            raw.decode("ascii"),
            keep_blank_values=True,
            strict_parsing=True,
            errors="strict",
            max_num_fields=len(self._names),
        )
        if not self._required <= found.keys() <= self._names or any(
            len(values) != 1 or not values[0] for values in found.values()
        ):
            raise ValueError(self.presence)
        defaults = {
            param.name: param.default
            for param in self.params
            if param.forwarded and param.default is not None
        }
        return defaults | {name: values[0] for name, values in found.items()}

    def _schedule_fields(self, raw: bytes) -> dict[str, str]:
        scoped = len(self._names) > 1
        if scoped and (len(raw) > 4096 or re.search(rb"%(?![a-fA-F0-9]{2})", raw)):
            raise ValueError("invalid query encoding or length")
        found = parse_qs(
            raw.decode("ascii"),
            strict_parsing=True,
            max_num_fields=len(self._names),
            keep_blank_values=scoped,
            errors="strict" if scoped else "replace",
        )
        if "city" not in found or any(len(values) != 1 for values in found.values()):
            raise ValueError("provide city")
        if set(found) - self._names:
            raise ValueError("unknown parameter")
        return {name: values[0] for name, values in found.items()}

    def public(self) -> dict[str, Any]:
        shown: dict[str, Any] = {
            "name": self.name,
            "city": self.city,
            "params": [param.public() for param in self.params],
            "lane": self.lane,
            "cache": {"kind": self.cache}
            | ({"refresh_s": self.refresh_s} if self.refresh_s is not None else {}),
            "warm": self.warm,
        }
        return shown

    def capability(self) -> dict[str, list[str] | bool]:
        return {param.name: param.capability() for param in self.params if param.forwarded}


def parse_date(value: str) -> date:
    parsed = date.fromisoformat(value)
    if parsed.isoformat() != value:
        raise ValueError("dates must be YYYY-MM-DD")
    return parsed


def line_ids(value: str) -> tuple[str, ...]:
    ids = json.loads(value)
    if not isinstance(ids, list) or not 1 <= len(ids) <= 256 or not all(
        isinstance(line, str)
        and 1 <= len(line) <= 256
        and SCHEDULE_ID.check(line)
        for line in ids
    ):
        raise ValueError("provide 1 to 256 valid line IDs")
    return tuple(sorted(set(ids)))


def _check(params: Mapping[str, str], name: str, rule: Rule, message: str) -> None:
    if (value := params.get(name)) is not None and not rule.check(value):
        raise ValueError(message)


def _output(params: Mapping[str, str], message: str) -> tuple[Output, Language]:
    if not FORMAT.check(params["format"]) or not LANG.check(params["lang"]):
        raise ValueError(message)
    return cast(Output, params["format"]), cast(Language, params["lang"])


def without_method_text(answer: dict[str, Any]) -> dict[str, Any]:
    stripped = {
        **answer,
        "info": [
            {key: value for key, value in entry.items() if key not in ("text", "csv_columns")}
            for entry in answer.get("info", ())
        ],
    }
    if "overall" in stripped:
        stripped["overall"] = without_method_text(stripped["overall"])
    if "reference" in stripped:
        stripped["reference"] = without_method_text(stripped["reference"])
    return stripped


# Record questions: one measure, or a ranking by one measure, over a window of Closed days.

type Selection = tuple[Question | Ranking, Output, Language, bool]


def _selection(params: dict[str, str], *, ranking: bool) -> Selection:
    for name in ("line", "stop", "from_stop", "to_stop"):
        _check(params, name, SCHEDULE_ID, f"{name} must be a valid schedule ID")
    for name in ("effect", "cause"):
        _check(params, name, SCHEDULE_ID, f"{name} must be a published alert value")
    _check(params, "vehicle", SCHEDULE_ID, "vehicle must be a valid vehicle ID")
    _check(params, "direction", DIRECTION, "direction must be 0 or 1")
    _check(params, "hour", HOUR, "hour must be from 0 to 23")
    for name, rule in (("hour_from", HOUR), ("hour_to", HOUR_TO), ("route_type", ROUTE_TYPE)):
        _check(params, name, rule, f"invalid {name}")
    _check(params, "day_type", DAY_TYPE, "day_type must be weekday, weekend, saturday or sunday")
    _check(params, "departure", DEPARTURE, "departure must be a GTFS service time (HH:MM:SS)")
    _check(params, "alert_details", FLAG, "alert_details must be 1")
    output, language = _output(params, "format must be json or csv and lang must be en or fr")
    include_method = params["include_method"]
    if not INCLUDE_METHOD.check(include_method) or (output == "csv" and include_method == "0"):
        raise ValueError("include_method=0 requires JSON")
    if "view" in params and (not VIEW.check(params["view"]) or output != "json"):
        raise ValueError("view=map requires JSON")
    if "include_overall" in params and (
        not FLAG.check(params["include_overall"]) or output != "json"
    ):
        raise ValueError("include_overall=1 requires JSON")
    direction = params.get("direction")
    hour = params.get("hour")
    question = Question(
        params.get(
            "measure",
            {
                "segment": CORRIDOR_RANKING_DEFAULT,
                "vehicle": VEHICLE_RANKING_DEFAULT,
            }.get(params.get("kind", ""), "on_time"),
        ),
        params["city"],
        parse_date(params["from"]),
        parse_date(params["to"]),
        params.get("line"),
        int(direction) if direction is not None else None,
        params.get("stop"),
        params.get("departure"),
        int(hour) if hour is not None else None,
        params.get("day_type"),
        ranking=ranking,
        effect=params.get("effect"),
        cause=params.get("cause"),
        vehicle=params.get("vehicle"),
        group=cast(SeriesGroup | None, params.get("group")),
        from_stop=params.get("from_stop"),
        to_stop=params.get("to_stop"),
        alert_details="alert_details" in params,
        map_view=params.get("view") == "map",
        include_overall="include_overall" in params,
        lines=line_ids(params["lines"]) if "lines" in params else (),
        route_type=int(params["route_type"]) if "route_type" in params else None,
        time_band=params.get("time_band"),
        hour_from=int(params["hour_from"]) if "hour_from" in params else None,
        hour_to=int(params["hour_to"]) if "hour_to" in params else None,
    )
    if not ranking:
        return question, output, language, include_method == "1"
    kind = params["kind"]
    if not KIND.check(kind):
        raise ValueError("kind must be line, stop, departure, vehicle or segment")
    limit = params["limit"]
    if re.fullmatch(cast(str, LIMIT.pattern), limit) is None:
        raise ValueError("limit must be a positive integer")
    selected = Ranking(question, cast(EntityKind, kind), params.get("class"), int(limit))
    return selected, output, language, include_method == "1"


# Questions that scan every reading of the period: seconds of engine time for each week asked.
_HEAVY_MEASURES = frozenset((
    "crowding",
    "vehicle_days_in_service",
    "vehicle_field_completeness",
    "vehicle_reporting_gaps_per_100_hours",
    "vehicle_unfinished_trips",
    "waiting_and_gaps",
    *STRETCH_MEASURES,
))


def is_heavy(question: Question | Ranking) -> bool:
    """A period scan, which takes the heavy lane instead of the record lane."""
    if isinstance(question, Ranking):
        return question.kind == "vehicle" or is_heavy(question.question)
    return question.measure in _HEAVY_MEASURES or (
        question.measure == "vehicles" and question.vehicle is not None
    )


def _quick(selection: Selection) -> bool:
    # Alert questions read the compact advisory history. Long exports and rankings can
    # read additional data and stay on the record lane.
    question, output, _, _ = selection
    return (
        isinstance(question, Question)
        and output == "json"
        and (question.end - question.start).days < 31
        and SELECTIONS[question.measure][0].id == ALERT_COUNTS_ID
    )


def _stretch(selection: Selection) -> bool:
    question = selection[0]
    return isinstance(question, Question) and question.measure in STRETCH_MEASURES


def _measure(store: Store, selection: Selection) -> Answer:
    question, output, language, include_method = selection
    answer = ask(store, cast(Question, question))
    if not include_method:
        answer = without_method_text(answer)
    payload = answer_csv(answer, language) if output == "csv" else answer
    return payload, len(answer["evidence"]["days_pending"])


def _ranking(store: Store, selection: Selection) -> Answer:
    ranking, output, language, include_method = selection
    ranking = cast(Ranking, ranking)
    answer = rank(store, ranking, with_reference=output == "json")
    answer["excluded_count"] = len(answer["excluded"])
    answer["excluded"] = answer["excluded"][: ranking.limit]
    if not include_method:
        answer = without_method_text(answer)
    payload = ranking_csv(answer, language) if output == "csv" else answer
    return payload, len(answer["evidence"]["days_pending"])


# Schedule indexes: small published files for one city.


def _index_arguments(params: dict[str, str]) -> tuple[str, frozenset[str] | None]:
    return params["city"], frozenset(line_ids(params["lines"])) if "lines" in params else None


def _schedule(index: Literal["search", "maps", "corridors"]) -> Callable[[Store, Any], Answer]:
    def answer(store: Store, arguments: tuple[str, frozenset[str] | None]) -> Answer:
        city, lines = arguments
        declaration, _ = public_declaration(city)
        today = datetime.now(UTC).astimezone(service_zone(declaration)).date()
        # From today: a city's first day has an index ahead of its clean day.
        schedule = schedule_index(store, city, today, index=index)
        if schedule is not None and lines is not None:
            shapes = schedule["route_shapes"]
            schedule["route_shapes"] = {
                line: shapes[line] for line in sorted(lines) if line in shapes
            }
        return {"schedule": schedule}, 0

    return answer


def _search(store: Store, arguments: tuple[str, None]) -> Answer:
    return search_index(store, arguments[0]), 0


def _feed_validation(params: dict[str, str]) -> tuple[str, date | None]:
    return params["city"], parse_date(params["date"]) if "date" in params else None


def _feed_answer(store: Store, arguments: tuple[str, date | None]) -> Answer:
    city, day = arguments
    return {"city": city, "validation": feed_validation(store, city, day)}, 0


# Diagnostics: one city over a window or one day.


def _health(params: dict[str, str]) -> tuple[str, date, date]:
    return params["city"], parse_date(params["from"]), parse_date(params["to"])


def _health_answer(store: Store, arguments: tuple[str, date, date]) -> Answer:
    answer = data_health(store, *arguments)
    days_pending = sum(
        day["status"] not in {"present", "not_measured"} for day in answer["days"]
    )
    return answer, days_pending


type Period = tuple[str, date, date, Literal["day", "week"], Output, Language]


def _period(params: dict[str, str]) -> Period:
    group = params["group"]
    if not PERIOD_GROUP.check(group):
        raise ValueError("group must be day or week")
    output, language = _output(params, "format must be json or csv and lang must be en or fr")
    return (
        params["city"],
        parse_date(params["from"]),
        parse_date(params["to"]),
        cast(Literal["day", "week"], group),
        output,
        language,
    )


def _missing_answer(store: Store, arguments: Period) -> Answer:
    city, start, end, group, output, language = arguments
    found = missing_data(store, city, start, end)
    payload = missing_data_csv(found, language, group=group) if output == "csv" else found
    return payload, int(found["evidence"]["days_pending"])


def _gps_answer(store: Store, arguments: Period) -> Answer:
    city, start, end, group, output, language = arguments
    found = gps_integrity(store, city, start, end)
    payload = gps_integrity_csv(found, language, group=group) if output == "csv" else found
    return payload, int(found["evidence"]["days_pending"])


type Blocks = tuple[str, date, str | None, str | None, str | None, Output, Language]


def _blocks(params: dict[str, str]) -> Blocks:
    selectors = [key for key in ("block", "vehicle", "line") if key in params]
    if len(selectors) != 1:
        raise ValueError("provide exactly one of block, vehicle or line")
    for key in selectors:
        if len(params[key]) > 256:
            raise ValueError(f"{key} is too long")
    if not FORMAT.check(params["format"]):
        raise ValueError("format must be json or csv")
    if not LANG.check(params["lang"]):
        raise ValueError("lang must be en or fr")
    return (
        params["city"],
        parse_date(params["date"]),
        params.get("block"),
        params.get("vehicle"),
        params.get("line"),
        cast(Output, params["format"]),
        cast(Language, params["lang"]),
    )


def _blocks_answer(store: Store, arguments: Blocks) -> Answer:
    city, day, block, vehicle, line, output, language = arguments
    answer = block_shifts(store, city, day, block=block, vehicle=vehicle, line=line)
    payload = block_shifts_csv(answer, language) if output == "csv" else answer
    return payload, int(answer["evidence"]["days_pending"])


type Supply = tuple[str, date, int, Output, Language]


def _supply(params: dict[str, str]) -> Supply:
    step = params["step"]
    if not step.isdigit() or int(step) not in VALID_STEPS:
        raise ValueError("step must be 15 or 60")
    if not FORMAT.check(params["format"]):
        raise ValueError("format must be json or csv")
    if not LANG.check(params["lang"]):
        raise ValueError("lang must be en or fr")
    return (
        params["city"],
        parse_date(params["date"]),
        int(step),
        cast(Output, params["format"]),
        cast(Language, params["lang"]),
    )


def _supply_answer(store: Store, arguments: Supply) -> Answer:
    city, day, step, output, language = arguments
    answer = fleet_supply(store, city, day, step=step)
    payload = fleet_supply_csv(answer, language) if output == "csv" else answer
    return payload, int(answer["evidence"]["days_pending"])


type Diff = tuple[str, date, date, str | None, int | None, Output, Language]


def _diff(params: dict[str, str]) -> Diff:
    _check(params, "line", SCHEDULE_ID, "line must be a valid schedule ID")
    _check(params, "direction", DIRECTION, "direction must be 0 or 1")
    if "direction" in params and "line" not in params:
        raise ValueError("direction requires line")
    output, language = _output(params, "format must be json or csv and lang must be en or fr")
    direction = params.get("direction")
    return (
        params["city"],
        parse_date(params["before"]),
        parse_date(params["after"]),
        params.get("line"),
        int(direction) if direction is not None else None,
        output,
        language,
    )


def _diff_answer(store: Store, arguments: Diff) -> Answer:
    city, before, after, line, direction, output, language = arguments
    answer = schedule_diff(store, city, before, after, line=line, direction=direction)
    payload = schedule_diff_csv(answer, language) if output == "csv" else answer
    return payload, int(answer["evidence"]["days_pending"])


def _record_questions() -> tuple[QuestionRow, ...]:
    window = (Param("from", DATE, required=True), Param("to", DATE, required=True))
    cuts = (
        Param("line", SCHEDULE_ID),
        Param("direction", DIRECTION),
        Param("hour", HOUR),
        Param("time_band", TIME_BAND),
        Param("hour_from", HOUR),
        Param("hour_to", HOUR_TO),
        Param("day_type", DAY_TYPE),
        Param("route_type", ROUTE_TYPE),
        Param("effect", SCHEDULE_ID),
        Param("cause", SCHEDULE_ID),
        Param("format", FORMAT, default="json"),
        Param("lang", LANG, default="en"),
        Param("from_stop", SCHEDULE_ID),
        Param("to_stop", SCHEDULE_ID),
        Param("include_method", INCLUDE_METHOD, default="1"),
    )
    return (
        _record(
            "measure",
            (
                *window,
                Param("measure", MEASURE, required=True, accepted=MEASURE_NAMES),
                *cuts,
                Param("lines", LINE_IDS),
                Param("stop", SCHEDULE_ID),
                Param("departure", DEPARTURE),
                Param("vehicle", SCHEDULE_ID),
                Param("group", GROUP),
                Param("alert_details", FLAG),
                Param("view", VIEW),
                Param("include_overall", FLAG),
            ),
            answer=_measure,
            quick=_quick,
            detached=_stretch,
        ),
        _record(
            "ranking",
            (
                *window,
                # A direct Engine caller may leave it out for the kind's default measure.
                Param(
                    "measure", MEASURE, required=True, engine_optional=True,
                    accepted=MEASURE_NAMES,
                ),
                Param("kind", KIND, required=True),
                *cuts,
                Param("class", CLASS),
                Param("limit", LIMIT, default=str(DEFAULT_LIMIT)),
            ),
            answer=_ranking,
        ),
    )


def _record(name: str, params: tuple[Param, ...], **policy: Any) -> QuestionRow:
    ranking = name == "ranking"
    required = sorted(
        {"city"} | {p.name for p in params if p.required and not p.engine_optional}
    )
    return QuestionRow(
        name,
        params,
        lane="record",
        warm=True,
        dated=True,
        presence=f"provide {', '.join(required)} and use each parameter once",
        arguments=lambda fields: _selection(fields, ranking=ranking),
        public_city="on_request",
        heavy=lambda selection: is_heavy(selection[0]),
        **policy,
    )


def _index(
    name: str, answer: Callable[[Store, Any], Answer], *params: Param, warm: bool = False
) -> QuestionRow:
    return QuestionRow(
        name,
        params,
        warm=warm,
        lane="catalogue",
        cache="index",
        # Timetables and vehicle IDs can change when the mirror updates without a code revision.
        refresh_s=60 * 60,
        parsing="schedule",
        arguments=_index_arguments,
        answer=answer,
        public_city=None,
        small_store=True,
    )


def _diagnostic(
    name: str,
    params: tuple[Param, ...],
    presence: str,
    arguments: Callable[[dict[str, str]], Any],
    answer: Callable[[Store, Any], Answer],
    failure: str,
    **policy: Any,
) -> QuestionRow:
    return QuestionRow(
        name,
        params,
        lane=policy.pop("lane", "record"),
        dated=True,
        presence=presence,
        arguments=arguments,
        answer=answer,
        failure=(failure, f"{failure} failed"),
        value_errors_are_400=True,
        **policy,
    )


def _questions() -> tuple[QuestionRow, ...]:
    window = (Param("from", DATE, required=True), Param("to", DATE, required=True))
    period = "provide city, from and to, and use each parameter once"
    output = (Param("format", FORMAT, default="json"), Param("lang", LANG, default="en"))
    return (
        *_record_questions(),
        _diagnostic(
            "data-health", window, period, _health, _health_answer, "data health", warm=True
        ),
        _diagnostic(
            "missing-data",
            # The proxy names this row's day-or-week rule after its other checks.
            (*window, Param("group", GROUP, default="day"), *output),
            period,
            _period,
            _missing_answer,
            "missing data",
            warm=True,
        ),
        _diagnostic(
            "gps-integrity",
            (*window, Param("group", PERIOD_GROUP, default="day"), *output),
            period,
            _period,
            _gps_answer,
            "gps integrity",
            # Period scan over vehicle positions uses the heavy lane so record queries stay fast.
            lane="heavy",
            warm=True,
        ),
        _diagnostic(
            "blocks",
            (
                Param("date", DATE, required=True),
                Param("block", SCHEDULE_ID),
                Param("vehicle", SCHEDULE_ID),
                Param("line", SCHEDULE_ID),
                *output,
            ),
            "provide city, date and one of block, vehicle or line",
            _blocks,
            _blocks_answer,
            "block shifts",
        ),
        _diagnostic(
            "fleet-supply",
            (Param("date", DATE, required=True), Param("step", STEP, default="60"), *output),
            "provide city and date, and use each parameter once",
            _supply,
            _supply_answer,
            "fleet supply",
        ),
        _diagnostic(
            "schedule-diff",
            (
                Param("before", DATE, required=True),
                Param("after", DATE, required=True),
                Param("line", SCHEDULE_ID),
                Param("direction", DIRECTION),
                *output,
            ),
            "provide city, before and after, and use each parameter once",
            _diff,
            _diff_answer,
            "schedule diff",
        ),
        _index("search-index", _search, Param("cache", one_of("only"), forwarded=False), warm=True),
        _index("schedule-index", _schedule("search"), warm=True),
        _index("schedule-map", _schedule("maps"), Param("lines", LINE_IDS)),
        _index("corridor-map", _schedule("corridors")),
        QuestionRow(
            "feed-validation",
            (Param("date", DATE),),
            lane="catalogue",
            cache="index",
            # A feed audit is replaced in place when its city is audited again, so it is
            # checked sooner than the schedule indexes.
            refresh_s=10 * 60,
            presence="provide city and an optional date, and use each parameter once",
            arguments=_feed_validation,
            answer=_feed_answer,
            small_store=True,
            failure=("feed validation", "feed validation failed"),
        ),
        # Live questions are answered by the proxy from the live publication.
        QuestionRow("live", cache="live", public_city=None),
        QuestionRow(
            "live-trips",
            (Param("line", SCHEDULE_ID), Param("stop", SCHEDULE_ID), Param("trip", SCHEDULE_ID)),
            cache="live",
            public_city=None,
        ),
        QuestionRow(
            "live-arrivals",
            (
                Param("stops", Rule("id_list", maximum=10), required=True),
                Param("lines", Rule("id_list", maximum=20)),
                Param("limit", LIMIT, default="12"),
            ),
            cache="live",
            public_city=None,
        ),
        QuestionRow("cities", city="none", cache="cities", warm=True, public_city=None),
        QuestionRow(
            "how-we-measure",
            # Both languages are in the answer; the proxy accepts and drops `lang`.
            (Param("lang", LANG, forwarded=False),),
            city="none",
            warm=True,
            public_city=None,
            cancel_on_disconnect=False,
        ),
    )


QUESTIONS: tuple[QuestionRow, ...] = _questions()
# The questions the Engine runs with its one handler, by path.
ENGINE_QUESTIONS: dict[str, QuestionRow] = {
    row.path: row for row in QUESTIONS if row.answer is not None
}
# Paths whose work stops when the caller disconnects. /cities has no row handler but
# reads the mirror, so it stops too.
CANCELLED_ON_DISCONNECT = frozenset(
    row.path for row in QUESTIONS if row.cancel_on_disconnect and row.cache != "live"
)
# Paths whose answers carry the published record receipts revision.
RECEIPT_PATHS = frozenset(row.path for row in QUESTIONS if row.dated)
# What this Engine answers. Live questions are answered by the proxy alone.
CAPABILITIES: dict[str, Any] = {
    "questions": {row.name: row.capability() for row in QUESTIONS if row.cache != "live"},
    "map_readings": sorted([measure, group] for measure, group in MAP_READINGS),
}


def public_catalogue() -> dict[str, Any]:
    """The part of the catalogue the proxy reads at build time."""
    return {
        "generated_by": REFRESH_COMMAND,
        "city_id": CITY_ID,
        "questions": [row.public() for row in QUESTIONS],
    }


def public_text() -> str:
    return json.dumps(public_catalogue(), indent=2) + "\n"


def main() -> None:
    for target in [Path(sys.argv[1])] if len(sys.argv) > 1 else [PUBLIC_FILE, WEB_FILE]:
        target.write_text(public_text(), "utf-8", newline="\n")
        print(f"wrote {target}")


if __name__ == "__main__":
    main()
