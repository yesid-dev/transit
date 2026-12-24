import subprocess
import sys
from pathlib import Path

import duckdb
import pytest

from transit_engine.revision import compute_answer_revision


def test_answer_revision_tracks_duckdb_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = compute_answer_revision(tmp_path, tmp_path)
    monkeypatch.setattr(duckdb, "__version__", "0.0.0-test")
    assert compute_answer_revision(tmp_path, tmp_path) != original


def test_answer_revision_is_stable_across_runs_and_tracks_query_sources(tmp_path: Path) -> None:
    source = tmp_path / "transit_engine"
    declarations = tmp_path / "providers"
    source.mkdir()
    declarations.mkdir()
    measure = source / "measures.py"
    measure.write_bytes(b"HEADWAY = 30\n")
    provider = declarations / "demo.yaml"
    provider.write_bytes(b"stage: public\nlive_source_lag_seconds: 20\n")

    def revision() -> bytes:
        return subprocess.check_output(
            [
                sys.executable,
                "-c",
                "import sys; from pathlib import Path; "
                "from transit_engine.revision import compute_answer_revision; "
                "print(compute_answer_revision(Path(sys.argv[1]), Path(sys.argv[2])))",
                str(source),
                str(declarations),
            ]
        ).strip()

    original = revision()
    measure.write_bytes(b"HEADWAY = 30\r\n")
    assert revision() == original
    measure.write_bytes(b"HEADWAY = 60\n")
    changed = revision()
    assert changed != original
    provider.write_bytes(b"stage: public\nlive_source_lag_seconds: 40\n")
    assert revision() != changed


def _declarations(tmp_path: Path) -> tuple[Path, Path]:
    source = tmp_path / "transit_engine"
    declarations = tmp_path / "providers"
    source.mkdir()
    declarations.mkdir()
    (source / "measures.py").write_bytes(b"HEADWAY = 30\n")
    (declarations / "default-city.txt").write_bytes(b"demo\n")
    (declarations / "demo.yaml").write_bytes(b"stage: public\ntimezone: America/Toronto\n")
    (declarations / "private.yaml").write_bytes(b"stage: capturing\ntimezone: America/Toronto\n")
    return source, declarations


def test_editing_a_capturing_declaration_keeps_the_answer_revision(tmp_path: Path) -> None:
    source, declarations = _declarations(tmp_path)
    original = compute_answer_revision(source, declarations)

    private = declarations / "private.yaml"
    private.write_bytes(
        b"stage: capturing\ntimezone: America/Vancouver\nlive_source_lag_seconds: 90\n"
    )
    assert compute_answer_revision(source, declarations) == original
    (declarations / "another.yaml").write_bytes(b"stage: capturing\n")
    assert compute_answer_revision(source, declarations) == original
    private.unlink()
    assert compute_answer_revision(source, declarations) == original


def test_editing_a_public_declaration_rotates_the_answer_revision(tmp_path: Path) -> None:
    source, declarations = _declarations(tmp_path)
    original = compute_answer_revision(source, declarations)

    public = declarations / "demo.yaml"
    public.write_bytes(b"stage: public\ntimezone: America/Montreal\n")
    edited = compute_answer_revision(source, declarations)
    assert edited != original
    public.write_bytes(b"stage: public\r\ntimezone: America/Montreal\r\n")
    assert compute_answer_revision(source, declarations) == edited


def test_a_city_entering_or_leaving_public_rotates_the_answer_revision(tmp_path: Path) -> None:
    source, declarations = _declarations(tmp_path)
    original = compute_answer_revision(source, declarations)

    private = declarations / "private.yaml"
    private.write_bytes(b"stage: public\ntimezone: America/Toronto\n")
    promoted = compute_answer_revision(source, declarations)
    assert promoted != original
    private.write_bytes(b"stage: capturing\ntimezone: America/Toronto\n")
    assert compute_answer_revision(source, declarations) == original


def test_an_unreadable_declaration_still_rotates_the_answer_revision(tmp_path: Path) -> None:
    source, declarations = _declarations(tmp_path)
    original = compute_answer_revision(source, declarations)

    broken = declarations / "private.yaml"
    broken.write_bytes(b"stage: [capturing\n")
    assert compute_answer_revision(source, declarations) != original
    broken.write_bytes(b"\xff\xfe not utf-8\n")
    assert compute_answer_revision(source, declarations) != original
