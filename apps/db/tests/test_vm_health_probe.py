import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest

from transit_ops import vm_health_probe
from transit_ops.vm_health_probe import GIB, decide, probe

NOW = datetime(2026, 12, 9, 12, 0, tzinfo=UTC)


def _health(
    *,
    free_gib: float = 80,
    snapshot_age: int = 60,
    unpacked: int = 0,
    failed_units: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "status": "ok",
        "boot_id": "b",
        "disk": {"total_bytes": 200 * GIB, "free_bytes": int(free_gib * GIB), "used_bytes": 1},
        "host_snapshot": {
            "generated_at_utc": (NOW - timedelta(seconds=snapshot_age)).isoformat(),
            "spool_unpacked_over_2h": {
                "count": unpacked,
                "oldest_completed_age_seconds": 9000 if unpacked else None,
                "cities": ["stm"] if unpacked else [],
            },
            "failed_units": failed_units or [],
        },
    }


def _actions(health: dict[str, Any] | None, **kwargs: Any) -> dict[str, str]:
    return {d.slug: d.action for d in decide(health, NOW, **kwargs)}


@pytest.mark.parametrize(
    ("free_gib", "warn", "critical"),
    [
        (80, "resolve", "resolve"),
        (58, "resolve", "resolve"),
        (57.9, "hold", "resolve"),
        (55, "hold", "resolve"),
        (54.9, "fire", "resolve"),
        (45, "fire", "resolve"),
        (44.9, "fire", "hold"),
        (42, "fire", "hold"),
        (41.9, "fire", "fire"),
    ],
)
def test_disk_alerts_fire_and_resolve_with_hysteresis(
    free_gib: float, warn: str, critical: str
) -> None:
    actions = _actions(_health(free_gib=free_gib))
    assert (actions["vm-disk-warn"], actions["vm-disk-critical"]) == (warn, critical)
    assert actions["vm-host-health"] == "resolve"


def test_cooldowns_escalate_critical_disk_at_once() -> None:
    cooldowns = {d.slug: d.cooldown_seconds for d in decide(_health(), NOW)}
    assert cooldowns == {
        "vm-disk-warn": 21600,
        "vm-disk-critical": 0,
        "vm-host-health": 10800,
        "raw-archive": 21600,
        "engine-busy": 10800,
    }


def test_unreachable_engine_fires_host_health_and_holds_disk() -> None:
    decisions = {d.slug: d for d in decide(None, NOW, failure="URLError")}
    assert decisions["vm-disk-warn"].action == "hold"
    assert decisions["vm-disk-critical"].action == "hold"
    assert decisions["vm-host-health"].action == "fire"
    assert "unreachable after 2 attempts (URLError)" in decisions["vm-host-health"].body


@pytest.mark.parametrize(
    ("health", "problem"),
    [
        (_health(snapshot_age=901), "host snapshot is stale (901 s old)"),
        (_health(unpacked=2), "2 completed raw spool hours unpacked over 2 h (stm; oldest"),
        (
            _health(failed_units=["transit-capture@stm.service"]),
            "failed units: transit-capture@stm.service",
        ),
        (
            _health(
                failed_units=[
                    "transit-schedule-capture@stm.service",
                    "transit-schedule-capture@sto.service",
                ]
            ),
            "failed units: transit-schedule-capture@stm.service, transit-schedule-capture@sto",
        ),
        (_health(failed_units=["transit-x.service; rm -rf"]), "failed units: ?"),
        ({**_health(), "host_snapshot": None, "host_snapshot_error": "missing"}, "(missing)"),
        ({**_health(), "disk": None}, "disk usage unknown"),
    ],
)
def test_host_health_problems_fire_one_alert(health: dict[str, Any], problem: str) -> None:
    decision = {d.slug: d for d in decide(health, NOW)}["vm-host-health"]
    assert decision.action == "fire"
    assert problem in decision.body


def _archive_status(**changes: Any) -> dict[str, Any]:
    status: dict[str, Any] = {
        "checked_at_utc": (NOW - timedelta(hours=3)).isoformat(),
        "days_missing": 1,
        "oldest_missing": {"city": "stm", "utc_date": "2026-12-08"},
        "conflict_count": 0,
        "conflicts": [],
        "days_before_first_day": 0,
        "first_day": None,
        "failed_day_count": 0,
    }
    return {**status, **changes}


def _archive_action(status: dict[str, Any] | None, error: str | None = None) -> Any:
    health = _health()
    health["host_snapshot"]["raw_archive"] = status
    if error:
        health["host_snapshot"]["raw_archive_error"] = error
    return {d.slug: d for d in decide(health, NOW)}["raw-archive"]


@pytest.mark.parametrize(
    ("changes", "problem"),
    [
        (
            {"oldest_missing": {"city": "stm", "utc_date": "2026-12-05"}, "days_missing": 4},
            "4 closed days are not archived; the oldest, stm 2026-12-05, closed 3 days ago",
        ),
        ({"checked_at_utc": (NOW - timedelta(hours=37)).isoformat()}, "for 37 h"),
        (
            {"conflict_count": 1, "conflicts": [{"city": "sto", "utc_date": "2026-12-01"}]},
            "1 days differ between R2 and the archive (first: sto 2026-12-01)",
        ),
        ({"checked_at_utc": "yesterday"}, "no valid check time"),
        (
            {
                "days_before_first_day": 70,
                "oldest_before_first_day": {"city": "stm", "utc_date": "2026-10-09"},
            },
            "70 older days wait for the backfill; the oldest, stm 2026-10-09, closed 60 days ago",
        ),
    ],
)
def test_raw_archive_alert_fires_when_behind_stale_or_in_conflict(
    changes: dict[str, Any], problem: str
) -> None:
    decision = _archive_action(_archive_status(**changes))
    assert decision.action == "fire"
    assert problem in decision.body


def test_raw_archive_alert_resolves_on_time_and_holds_where_not_installed() -> None:
    # A day that closed 12 hours ago is within the allowance.
    assert _archive_action(_archive_status()).action == "resolve"
    # Days held back for the backfill are fine while far from R2's 90 days.
    waiting = {
        "days_before_first_day": 5,
        "oldest_before_first_day": {"city": "sto", "utc_date": "2026-11-25"},
    }
    assert _archive_action(_archive_status(**waiting)).action == "resolve"
    assert _archive_action(None, "missing").action == "fire"
    assert {d.slug: d.action for d in decide(_health(), NOW)}["raw-archive"] == "hold"
    assert {d.slug: d.action for d in decide(None, NOW)}["raw-archive"] == "hold"


def _busy(admitted: object, refused: object, window: object = 900) -> Any:
    health = _health()
    health["busy"] = {"window_seconds": window, "admitted": admitted, "refused": refused}
    return {d.slug: d for d in decide(health, NOW)}["engine-busy"]


@pytest.mark.parametrize(
    ("admitted", "refused", "action"),
    [
        # The surge: most of people's questions turned away.
        (300, 9000, "fire"),
        (270, 30, "fire"),
        # Too few refusals to mean overload, however large their share.
        (0, 29, "hold"),
        (270, 29, "hold"),
        (300, 30, "hold"),
        (500, 9, "resolve"),
        (2000, 39, "resolve"),
        (0, 0, "resolve"),
    ],
)
def test_engine_busy_alert_fires_on_a_share_of_refusals_with_hysteresis(
    admitted: int, refused: int, action: str
) -> None:
    assert _busy(admitted, refused).action == action


def test_engine_busy_alert_names_the_counts_and_holds_without_them() -> None:
    surge = _busy(300, 9000)
    assert "9000 of 9300 questions from people turned away as busy in the last 15 min (97%)" in (
        surge.body
    )
    assert surge.title == "[alert] Record Engine is turning visitors away (busy)"
    assert "in the last 45 s" in _busy(10, 0, window=45).body
    # An Engine released before the count, an unreachable VM, or an unreadable count.
    assert _actions(_health())["engine-busy"] == "hold"
    assert _actions(None)["engine-busy"] == "hold"
    for broken in (("1", 2), (1, -2), (True, 0)):
        assert _busy(*broken).action == "hold"


def test_one_transient_schedule_capture_failure_is_not_a_host_problem() -> None:
    health = _health(snapshot_age=900, failed_units=["transit-schedule-capture@stm.service"])
    assert _actions(health)["vm-host-health"] == "resolve"


def test_probe_retries_once_after_a_pause_and_names_only_the_error_class() -> None:
    calls: list[tuple[str, str]] = []
    pauses: list[float] = []

    def failing(url: str, token: str) -> dict[str, Any]:
        calls.append((url, token))
        raise OSError(f"cannot reach {url} with {token}")

    health, failure = probe("https://origin/ops-healthz", "t0k", fetch=failing, sleep=pauses.append)
    assert (health, failure) == (None, "OSError")
    assert len(calls) == 2 and pauses == [5.0]

    answers = iter([TimeoutError(), {"status": "ok"}])

    def flaky(url: str, token: str) -> dict[str, Any]:
        answer = next(answers)
        if isinstance(answer, Exception):
            raise answer
        return answer

    assert probe("u", "t", fetch=flaky, sleep=pauses.append) == ({"status": "ok"}, None)


def test_cli_skips_with_a_notice_when_the_origin_is_unset(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.delenv("ENGINE_ORIGIN", raising=False)
    decisions = tmp_path / "vm.json"
    assert vm_health_probe.main(["--decisions", str(decisions)]) == 0
    assert json.loads(decisions.read_text(encoding="utf-8")) == []
    assert "::notice::" in capsys.readouterr().out


def test_cli_probes_the_origin_directly_and_writes_every_decision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    seen: list[tuple[str, str]] = []

    def fetch(url: str, token: str) -> dict[str, Any]:
        seen.append((url, token))
        return _health(free_gib=50)

    monkeypatch.setenv("ENGINE_ORIGIN", "https://engine-origin.example/")
    monkeypatch.setenv("ENGINE_ACCESS_TOKEN", "secret-token")
    monkeypatch.setattr(vm_health_probe, "fetch_health", fetch)
    monkeypatch.setattr(vm_health_probe, "datetime", _FrozenDatetime)
    decisions = tmp_path / "vm.json"

    assert vm_health_probe.main(["--decisions", str(decisions)]) == 0

    assert seen == [("https://engine-origin.example/ops-healthz", "secret-token")]
    written = {d["slug"]: d for d in json.loads(decisions.read_text(encoding="utf-8"))}
    assert written["vm-disk-warn"]["action"] == "fire"
    assert written["vm-disk-warn"]["cooldown_seconds"] == 21600
    assert written["vm-host-health"]["action"] == "resolve"
    assert "secret-token" not in capsys.readouterr().out


def test_fetch_health_refuses_non_https_urls_and_redirects() -> None:
    from http.server import BaseHTTPRequestHandler, HTTPServer
    from threading import Thread
    from urllib.error import HTTPError

    with pytest.raises(ValueError, match="https"):
        vm_health_probe.fetch_health("http://engine-origin.example/ops-healthz", "secret")
    with pytest.raises(ValueError, match="https"):
        vm_health_probe.fetch_health("file:///etc/passwd", "secret")

    seen_paths: list[str] = []

    class RedirectingHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            seen_paths.append(self.path)
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{server.server_port}/stolen")
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            return

    server = HTTPServer(("127.0.0.1", 0), RedirectingHandler)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with pytest.raises(HTTPError) as error:
            vm_health_probe.fetch_health(
                f"http://127.0.0.1:{server.server_port}/ops-healthz", "secret"
            )
        assert error.value.code == 302
        assert seen_paths == ["/ops-healthz"]
    finally:
        server.shutdown()
        server.server_close()


class _FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz: Any = None) -> "_FrozenDatetime":
        return cls.fromtimestamp(NOW.timestamp(), tz)
