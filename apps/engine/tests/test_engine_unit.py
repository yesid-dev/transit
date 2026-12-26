import re
from pathlib import Path

from transit_engine.partials import DEFAULT_PARTIALS_MAX_MIB

UNIT = Path(__file__).parents[1] / "ops" / "linux" / "transit-engine.service"
SYNC_UNIT = Path(__file__).parents[1] / "ops" / "linux" / "transit-engine-sync.service"
SYNC_TIMER = Path(__file__).parents[1] / "ops" / "linux" / "transit-engine-sync.timer"
WARM_UNIT = Path(__file__).parents[1] / "ops" / "linux" / "transit-engine-warm.service"
# The catalogue and alert lanes query with 256 MiB each; Python itself needs about as much.
SMALL_LANE_MIB = 256
PYTHON_MIB = 256


def _settings() -> tuple[dict[str, str], dict[str, str]]:
    environment: dict[str, str] = {}
    service: dict[str, str] = {}
    for line in UNIT.read_text(encoding="utf-8").splitlines():
        key, sep, value = line.partition("=")
        if not sep or line.startswith("#"):
            continue
        if key == "Environment":
            for item in value.split():
                name, _, setting = item.partition("=")
                environment[name] = setting
        else:
            service[key] = value
    return environment, service


def _mib(limit: str) -> int:
    match = re.fullmatch(r"(\d+)([MG])", limit)
    assert match, f"limit {limit!r} is not in M or G"
    return int(match[1]) * (1024 if match[2] == "G" else 1)


def test_every_lane_can_use_its_memory_inside_the_unit_limit() -> None:
    environment, service = _settings()
    record_mib = int(environment["ENGINE_CONCURRENCY"]) * int(
        environment["ENGINE_QUERY_MEMORY_MIB"]
    )
    heavy_mib = int(environment["ENGINE_HEAVY_CONCURRENCY"]) * int(
        environment["ENGINE_HEAVY_QUERY_MEMORY_MIB"]
    )
    partials_mib = int(environment.get("ENGINE_PARTIALS_MAX_MIB", DEFAULT_PARTIALS_MAX_MIB))
    questions_mib = record_mib + heavy_mib + 2 * SMALL_LANE_MIB
    # The feed checks can leave the host 8 GiB.
    assert questions_mib <= 8 * 1024
    assert questions_mib + PYTHON_MIB + partials_mib <= _mib(service["MemoryMax"])


def test_ordinary_questions_use_the_cores_the_unit_may_take() -> None:
    environment, service = _settings()
    threads = int(environment["ENGINE_QUERY_THREADS"])
    cores = int(service["CPUQuota"].removesuffix("%")) // 100
    assert int(environment["ENGINE_CONCURRENCY"]) * threads == cores == 3
    assert int(environment["ENGINE_HEAVY_CONCURRENCY"]) == 1
    assert int(environment["ENGINE_HEAVY_QUERY_THREADS"]) == 2
    # engine.env on the host owns these two and would win over the unit.
    assert not {"ENGINE_QUEUE_SIZE", "ENGINE_QUEUE_WAIT_MS"} & environment.keys()


def test_unit_enables_overridable_warm_preemption_and_cpu_ceiling() -> None:
    environment, service = _settings()
    assert environment["ENGINE_WARM_PREEMPT"] == "1"
    assert service["CPUQuota"] == "300%"
    assert service["CPUWeight"] == "25"
    assert service["Nice"] == "10"
    assert service["MemoryMax"] == "10G"

    unit_lines = UNIT.read_text(encoding="utf-8").splitlines()
    preempt_idx = unit_lines.index("Environment=ENGINE_WARM_PREEMPT=1")
    env_file_idx = unit_lines.index("EnvironmentFile=/etc/transit-engine/engine.env")
    assert preempt_idx < env_file_idx


def test_unit_configures_bounded_spill_directory_and_memory_limit() -> None:
    environment, service = _settings()
    assert service["CacheDirectory"] == "transit-engine-tmp"
    assert service["CacheDirectoryMode"] == "0700"
    assert environment["ENGINE_TEMP_DIR"] == "%C/transit-engine-tmp"
    assert int(environment["ENGINE_MAX_TEMP_MIB"]) == 2048
    assert int(environment["ENGINE_QUERY_MEMORY_MIB"]) == 1536
    assert int(environment["ENGINE_HEAVY_QUERY_MEMORY_MIB"]) == 3072
    assert service["MemoryMax"] == "10G"


def test_units_configure_cold_r2_fallback_and_overridable_hot_mirror_caps() -> None:
    environment, _ = _settings()
    assert environment["ENGINE_COLD_R2_ROOT"] == "s3://transit-clean"
    assert environment["ENGINE_STRETCH_R2_ROOT"] == "s3://transit-clean"
    unit_lines = UNIT.read_text(encoding="utf-8").splitlines()
    assert "EnvironmentFile=/etc/transit-engine/r2.env" in unit_lines

    sync_lines = SYNC_UNIT.read_text(encoding="utf-8").splitlines()
    defaults_idx = sync_lines.index(
        "Environment=ENGINE_HOT_DAYS_MAX=180 ENGINE_HOT_CITY_MAX_MIB=12288 "
        "ENGINE_HOT_TOTAL_MAX_MIB=65536"
    )
    env_file_idx = sync_lines.index("EnvironmentFile=/etc/transit-engine/engine.env")
    assert defaults_idx < env_file_idx
    assert "PrivateTmp=yes" in sync_lines


def test_sync_and_warm_units_set_12_city_defaults_staggering_and_guardrails() -> None:
    sync_lines = SYNC_UNIT.read_text(encoding="utf-8").splitlines()
    for line in (
        "MemoryAccounting=yes",
        "MemoryMax=384M",
        "CPUWeight=10",
        "CPUQuota=50%",
        "Nice=15",
        "IOWeight=10",
    ):
        assert line in sync_lines

    timer_text = SYNC_TIMER.read_text(encoding="utf-8")
    assert "RandomizedDelaySec=5min" in timer_text

    warm_lines = WARM_UNIT.read_text(encoding="utf-8").splitlines()
    warm_defaults_idx = warm_lines.index(
        "Environment=ENGINE_WARM_MAX_MINUTES=25 ENGINE_WARM_PACING_MS=150 "
        "ENGINE_WARM_MAX_LINES_PER_CITY=25"
    )
    warm_env_file_idx = warm_lines.index("EnvironmentFile=/etc/transit-engine/engine.env")
    assert warm_defaults_idx < warm_env_file_idx
    for line in (
        "MemoryAccounting=yes",
        "MemoryMax=256M",
        "CPUWeight=10",
        "CPUQuota=50%",
        "IOWeight=10",
        "Nice=15",
    ):
        assert line in warm_lines


def test_no_unit_sets_a_soft_memory_limit() -> None:
    # The host has no swap: a soft limit cannot reclaim a heap, so it throttles an
    # overshoot into a hang. The hard limit stops the unit instead, which is seen.
    for unit in (UNIT, SYNC_UNIT, WARM_UNIT):
        assert "MemoryHigh=" not in unit.read_text(encoding="utf-8")
        assert "MemoryMax=" in unit.read_text(encoding="utf-8")


def test_engine_stays_at_default_oom_score() -> None:
    # Batch builds run at OOMScoreAdjust=500, above the engine's maximum RSS share (~435 at
    # 10G/23G). Keeping the engine at 0 avoids protecting a 10G heap ahead of core host daemons.
    _, service = _settings()
    assert int(service.get("OOMScoreAdjust", "0")) == 0
