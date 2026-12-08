"""The Engine's catalogue declares the city id form; pin the copies that cannot import it."""

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[3]
FORM = json.loads(
    (ROOT / "apps/web/src/lib/engine/question-catalogue.json").read_text(encoding="utf-8")
)["city_id"]

# file: how many times it spells the catalogue form out
COPIES = {
    "apps/engine/src/transit_engine/question_catalogue.py": 1,
    "apps/engine/src/transit_engine/store.py": 1,
    "apps/db/src/transit_ops/ingestion/storage.py": 4,
    "apps/db/src/transit_ops/live/publication.py": 1,
    "apps/db/ops/linux/private-clean-day.sh": 1,
    "apps/db/ops/linux/update-capture.sh": 1,
    "apps/db/ops/linux/update-live.sh": 1,
    ".github/scripts/post-deploy-layout.mjs": 1,
    ".github/scripts/smoke-engine.mjs": 1,
}

# Wider than the catalogue form: none has a length limit, and the plain [a-z0-9_-]+ rule also
# takes a leading "-" or "_". Delete each row when its rule is tightened:
# - apps/db: with the next back-end release that touches provider declarations.
# - build-map-posters.ts: with the next re-render of all map posters, because each poster
#   receipt pins the hash of that script.
WIDER = (
    (
        "apps/web/scripts/build-map-posters.ts",
        "!/^[a-z0-9][a-z0-9_-]*$/u.test(receipt.provider_id)",
    ),
    (
        "apps/web/scripts/build-map-posters.ts",
        "!/^[a-z0-9][a-z0-9_-]*$/u.test(providerId)",
    ),
    (
        "apps/db/src/transit_ops/core/models.py",
        'provider_id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]*$")',
    ),
    (
        "apps/db/src/transit_ops/providers/declaration.py",
        'id: Annotated[str, Field(pattern=r"^[a-z0-9][a-z0-9_-]*$")]',
    ),
    (
        "apps/db/src/transit_ops/providers/declaration.py",
        're.fullmatch(r"[a-z0-9_-]+", provider_id)',
    ),
)


@pytest.mark.parametrize("name", COPIES)
def test_copy_spells_the_catalogue_form(name):
    assert (ROOT / name).read_text(encoding="utf-8").count(FORM) == COPIES[name]


@pytest.mark.parametrize(("name", "rule"), WIDER)
def test_wider_rule_changes_only_on_purpose(name, rule):
    assert rule in (ROOT / name).read_text(encoding="utf-8")


def test_every_declared_city_fits_the_catalogue_form():
    cities = [path.stem for path in (ROOT / "apps/db/config/providers").glob("*.yaml")]
    assert cities, "No provider declarations found"
    assert [city for city in cities if not re.fullmatch(FORM, city)] == []
