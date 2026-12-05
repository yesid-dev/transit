import re
from pathlib import Path

UNIT = Path(__file__).parents[1] / "ops" / "linux" / "transit-engine.service"
SYNC_UNIT = Path(__file__).parents[1] / "ops" / "linux" / "transit-engine-sync.service"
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
    concurrency = int(environment["ENGINE_CONCURRENCY"])
    query_mib = int(environment["ENGINE_QUERY_MEMORY_MIB"])
    # The record and heavy lanes each run ENGINE_CONCURRENCY queries.
    needed = 2 * concurrency * query_mib + 2 * SMALL_LANE_MIB + PYTHON_MIB
    assert needed <= _mib(service["MemoryHigh"]) <= _mib(service["MemoryMax"])


def test_unit_configures_bounded_spill_directory_and_headroom() -> None:
    environment, service = _settings()
    assert service["CacheDirectory"] == "transit-engine-tmp"
    assert service["CacheDirectoryMode"] == "0700"
    assert environment["ENGINE_TEMP_DIR"] == "%C/transit-engine-tmp"
    assert int(environment["ENGINE_MAX_TEMP_MIB"]) == 2048
    assert int(environment["ENGINE_QUERY_MEMORY_MIB"]) == 4096
    assert service["MemoryHigh"] == "9G"
    assert service["MemoryMax"] == "10G"


def test_units_configure_cold_r2_fallback_and_overridable_hot_mirror_caps() -> None:
    environment, _ = _settings()
    assert environment["ENGINE_COLD_R2_ROOT"] == "s3://transit-clean"
    assert environment["ENGINE_STRETCH_R2_ROOT"] == "s3://transit-clean"
    unit_lines = UNIT.read_text(encoding="utf-8").splitlines()
    assert "EnvironmentFile=-/etc/transit-engine/r2.env" in unit_lines

    sync_lines = SYNC_UNIT.read_text(encoding="utf-8").splitlines()
    defaults_idx = sync_lines.index(
        "Environment=ENGINE_HOT_DAYS_MAX=180 ENGINE_HOT_CITY_MAX_MIB=12288"
    )
    env_file_idx = sync_lines.index("EnvironmentFile=/etc/transit-engine/engine.env")
    assert defaults_idx < env_file_idx
