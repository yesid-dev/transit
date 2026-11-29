from __future__ import annotations

import pytest
import typer.rich_utils as _rich_utils


@pytest.fixture(autouse=True)
def _deterministic_cli_rendering(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(_rich_utils, "COLOR_SYSTEM", None, raising=False)
    monkeypatch.setattr(_rich_utils, "FORCE_TERMINAL", False, raising=False)
    monkeypatch.setattr(_rich_utils, "MAX_WIDTH", 200, raising=False)


@pytest.fixture(autouse=True)
def _hermetic_database_url(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DATABASE_URL", raising=False)
