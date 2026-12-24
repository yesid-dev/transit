"""Values apps/db and apps/engine each declare, because neither package imports the other."""

import ast
from pathlib import Path

import pytest

APPS = Path(__file__).resolve().parents[2]

# name: (the apps/db module that writes with it, the apps/engine modules that read with it)
SHARED = {
    "GPS_INTEGRITY_METHOD_VERSION": ("rollups", ("gps_integrity",)),
    "NULL_ISLAND_EPSILON_DEG": ("rollups", ("gps_integrity",)),
    "MIN_JUMP_DT_SECONDS": ("rollups", ("gps_integrity",)),
    "MAX_JUMP_DT_SECONDS": ("rollups", ("gps_integrity",)),
    "MIN_JUMP_METRES": ("rollups", ("gps_integrity",)),
    "MAX_PLAUSIBLE_SPEED_KMH": ("rollups", ("gps_integrity",)),
    "MAX_DAY_EXAMPLES": ("rollups", ("gps_integrity",)),
    "_EARTH_RADIUS_M": ("rollups", ("gps_integrity",)),
    "MISSING_DATA_METHOD_VERSION": ("rollups", ("coverage",)),
    "MIN_HOUR_CAPTURE_COVERAGE": ("rollups", ("coverage",)),
    "PARTIAL_DAY_HOURS_RATIO": ("rollups", ("coverage",)),
    "MAX_POLL_AGE_SECONDS": ("poll_coverage", ("capture",)),
    "MAX_POLL_SPACING_SECONDS": ("poll_coverage", ("capture",)),
    "ENDPOINT_SUFFIX": ("poll_coverage", ("capture",)),
    "_DECLARED_TYPE": ("poll_coverage", ("capture",)),
    "_IDLE_TYPE": ("poll_coverage", ("capture",)),
    "STOP_ELIGIBILITY_VERSION": ("rollups", ("clean_manifest",)),
    "STRETCH_VERSION": ("stretch_passes", ("clean_manifest",)),
    "ROLLUPS_PREFIX": ("rollups", ("rollups",)),
    "ROLLUP_SCHEMA_VERSION": ("rollups", ("rollups",)),
    "VALIDATION_PREFIX": ("feed_validation", ("feed_validation", "sync_clean")),
    "STOP_EVENTS": ("rollups", ("clean_manifest",)),
    "TRIP_DAYS": ("rollups", ("clean_manifest",)),
    "FEED_POLLS": ("rollups", ("clean_manifest",)),
    "VEHICLE_POSITIONS": ("rollups", ("clean_manifest",)),
    "COLD_MARKER": ("rollups", ("store",)),
    "MAX_SEGMENT_RUN_MULTIPLE": ("clean_day", ("corridors",)),
}


def _constant(package: str, module: str, name: str) -> object:
    paths = sorted((APPS / package).rglob(f"{module}.py"))
    found = ", ".join(path.relative_to(APPS).as_posix() for path in paths) or "none"
    assert len(paths) == 1, f"Expected one {module}.py under apps/{package}, found: {found}"
    path = paths[0]
    values = [
        ast.literal_eval(node.value)
        for node in ast.parse(path.read_text(encoding="utf-8")).body
        if isinstance(node, ast.Assign)
        and any(isinstance(target, ast.Name) and target.id == name for target in node.targets)
    ]
    assert len(values) == 1, f"Expected one {name} assignment in {path}, found {len(values)}"
    return values[0]


@pytest.mark.parametrize("name", SHARED)
def test_constant_matches_between_builder_and_engine(name):
    builder, readers = SHARED[name]
    written = _constant("db/src/transit_ops", builder, name)
    for reader in readers:
        assert _constant("engine/src/transit_engine", reader, name) == written, reader
