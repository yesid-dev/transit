"""Values apps/db and apps/engine each declare, because neither package imports the other."""

import ast
from pathlib import Path

APPS = Path(__file__).resolve().parents[2]


def _constant(source: str, name: str) -> object:
    path = APPS / source
    values = [
        ast.literal_eval(node.value)
        for node in ast.parse(path.read_text(encoding="utf-8")).body
        if isinstance(node, ast.Assign)
        and any(isinstance(target, ast.Name) and target.id == name for target in node.targets)
    ]
    assert len(values) == 1, f"Expected one {name} assignment in {source}, found {len(values)}"
    return values[0]


def test_stop_eligibility_version_matches_between_builder_and_engine():
    built = _constant("db/src/transit_ops/rollups.py", "STOP_ELIGIBILITY_VERSION")
    read = _constant("engine/src/transit_engine/clean_manifest.py", "STOP_ELIGIBILITY_VERSION")
    assert built == read
