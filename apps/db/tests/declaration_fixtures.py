"""Minimal valid declaration: 2 documents for tests that need a city but no real one."""

from typing import Any

from transit_ops.providers.declaration import Declaration

_GAP_LABELS = {"en": {"short": "No live data"}, "fr": {"short": "Sans données en direct"}}


def declaration_payload(**fields: Any) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "declaration": 2,
        "id": "demo",
        "name": "Demo Transit",
        "labels": {
            "en": {"city": "Demo", "operator": "Demo Transit"},
            "fr": {"city": "Demo", "operator": "Demo Transit"},
        },
        "timezone": "America/Toronto",
        "default_locale": "en",
        "feed_languages": ["en"],
        "stage": "candidate",
        "licence": {
            "name": "Demo licence",
            "terms_url": "https://example.invalid/terms",
            "review": "pending",
        },
        "attribution": {"en": "Demo Transit"},
        "feeds": [{"family": "schedule", "url": "https://example.invalid/gtfs.zip"}],
    }
    payload.update(fields)
    if payload.get("lines_without_live_data"):
        payload["lines_without_live_data"] = [
            {"labels": _GAP_LABELS, **gap} for gap in payload["lines_without_live_data"]
        ]
    return payload


def build_declaration(*, stage: str = "candidate", **fields: Any) -> Declaration:
    """A city with a schedule feed; keyword fields replace top-level keys.

    A capturing or public ``stage`` is applied after validation, so a test need not
    declare the bounds, map and reviewed licence those stages require.
    """
    declaration = Declaration.model_validate(declaration_payload(**fields))
    return declaration if stage == "candidate" else declaration.model_copy(update={"stage": stage})
