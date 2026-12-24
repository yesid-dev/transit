import json
from pathlib import Path

import pytest
import yaml

from transit_ops.providers.declaration import Declaration, load_declaration
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.settings import Settings

FIXTURES = Path(__file__).parent / "fixtures" / "providers"


def write_provider(directory, name="fixture_city", **changes):
    payload = yaml.safe_load((FIXTURES / "fixture_city.yaml").read_text(encoding="utf-8"))
    payload["id"] = name
    payload.update(changes)
    path = directory / f"{name}.yaml"
    path.write_text(yaml.safe_dump(payload), encoding="utf-8")
    return path


def test_registry_loads_declaration_v2_files(tmp_path):
    path = write_provider(tmp_path)
    write_provider(tmp_path, name="second_city")
    registry = ProviderRegistry(tmp_path, Settings(_env_file=None))
    assert registry.list_provider_ids() == ["fixture_city", "second_city"]
    assert registry.list_active_provider_ids() == []
    assert registry.list_public_provider_ids() == []
    actual = registry.get_provider("fixture_city")
    assert isinstance(actual, Declaration)
    assert load_declaration(path) == actual
    assert (actual.is_active, actual.is_public) == (False, False)
    assert list(actual.endpoints) == [
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
        "service_alerts",
    ]


@pytest.mark.parametrize(
    "changes,match",
    [
        ({"declaration": 3}, "declaration"),
        ({"declaration": None}, "declaration"),
        ({"id": "another"}, "id must equal"),
        ({"feeds": "private-payload"}, "feeds"),
        ({"provider": {"credential": "private-payload"}}, "unknown key"),
    ],
)
def test_registry_rejects_mixed_or_invalid_declarations(tmp_path, changes, match):
    path = write_provider(tmp_path, **changes)
    if changes == {"declaration": None}:
        path.write_text(path.read_text().replace("declaration: null\n", ""), encoding="utf-8")
    with pytest.raises(ValueError, match=match) as error:
        load_declaration(path)
    assert "private-payload" not in str(error.value)
    assert path.name in str(error.value)


def test_registry_refuses_legacy_files_and_sanitizes_yaml(tmp_path):
    legacy = tmp_path / "other.yaml"
    legacy.write_text("provider:\n  provider_id: other\n", encoding="utf-8")
    with pytest.raises(ValueError, match="declaration"):
        load_declaration(legacy)
    legacy.write_text("id: [private-payload", encoding="utf-8")
    with pytest.raises(ValueError, match="other.yaml: file") as error:
        load_declaration(legacy)
    assert "private-payload" not in str(error.value)


def test_declaration_keeps_show_provider_values(tmp_path, monkeypatch):
    from typer.testing import CliRunner

    from transit_ops import cli

    settings = Settings(_env_file=None)
    monkeypatch.setattr(cli, "get_settings", lambda: settings)
    monkeypatch.setattr(cli, "_provider_registry", lambda _: ProviderRegistry(tmp_path, settings))
    write_provider(
        tmp_path,
        stage="public",
        reading_population="vehicle_evidence",
        overrides={"bounds": [-81, 41, -72, 49]},
        licence={"name": "Open", "terms_url": "https://example.org/licence", "review": "accepted"},
        map={
            "basemap_url": "map.json",
            "posters_url": "posters.json",
            "basemap_bounds": [-82, 40, -71, 50],
        },
    )
    result = CliRunner().invoke(cli.app, ["show-provider", "fixture_city"])
    assert result.exit_code == 0
    shown = json.loads(result.stdout)
    assert shown["provider"]["provider_id"] == "fixture_city"
    assert shown["provider"]["is_active"] is True
    assert shown["public"]["enabled"] is True
