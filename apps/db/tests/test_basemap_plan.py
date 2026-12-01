from pathlib import Path
from typing import Any

import pytest
import yaml

from transit_ops.providers.basemap_plan import basemap_plan
from transit_ops.providers.registry import ProviderRegistry

PROVIDERS = Path(__file__).parents[1] / "config" / "providers"


def _declare(directory: Path, name: str, *, public: bool) -> None:
    # Synthetic cities built from a public declaration: 2 file.
    template: dict[str, Any] = yaml.safe_load((PROVIDERS / "sto.yaml").read_text(encoding="utf-8"))
    template["id"] = name
    template["stage"] = "public" if public else "capturing"
    template["map"]["basemap_url"] = f"/data/v1/{name}/static/basemap/{name}.pmtiles"
    (directory / f"{name}.yaml").write_text(yaml.safe_dump(template), encoding="utf-8")


@pytest.fixture
def registry(tmp_path: Path) -> ProviderRegistry:
    _declare(tmp_path, "alpha", public=True)
    _declare(tmp_path, "beta", public=False)
    _declare(tmp_path, "delta", public=True)
    return ProviderRegistry(tmp_path)


def test_scheduled_refresh_skips_private_cities(registry: ProviderRegistry) -> None:
    assert [job["provider"] for job in basemap_plan(registry)] == ["alpha", "delta"]


def test_private_city_publishes_to_clean_storage_when_named(registry: ProviderRegistry) -> None:
    (job,) = basemap_plan(registry, "beta")
    assert job["provider"] == "beta"
    assert job["key"] == "v1/beta/static/basemap/beta.pmtiles"
    assert basemap_plan(registry, "beta", plan_only=True) == [job]


def test_declared_cities_keep_a_valid_plan() -> None:
    registry = ProviderRegistry.from_project_root()
    assert basemap_plan(registry)
    for city in registry.list_provider_ids():
        assert basemap_plan(registry, city, plan_only=True)
