from pathlib import Path

import pytest
import yaml
from declaration_fixtures import build_declaration, declaration_payload
from pydantic import ValidationError
from typer.testing import CliRunner

from transit_ops.cli import app
from transit_ops.providers.declaration import Declaration, load_declaration
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.settings import Settings

runner = CliRunner()
PUBLIC = [
    "barrie",
    "brampton",
    "burlington",
    "calgary",
    "comoxvalley",
    "cornwall",
    "drt",
    "edmonton",
    "exo",
    "exo_citcrc",
    "exo_citla",
    "exo_citpi",
    "exo_citso",
    "exo_citsv",
    "exo_citvr",
    "exo_lrrs",
    "exo_mrclasso",
    "exo_mrclm",
    "exo_omitsju",
    "fraservalley",
    "gotransit",
    "grt",
    "guelph",
    "halifax",
    "hsr",
    "kamloops",
    "kelowna",
    "kingston",
    "london",
    "miway",
    "monttremblant",
    "nanaimo",
    "octranspo",
    "princegeorge",
    "roam",
    "rtl",
    "saskatoon",
    "squamish",
    "stm",
    "sto",
    "sts",
    "thunderbay",
    "translink",
    "ttc",
    "upexpress",
    "victoria",
    "whistler",
]
CAPTURING = [
    "belleville",
    "linter",
    "medicinehat",
    "montcalm",
    "mrchsl",
    "northbay",
    "ontarionorthland",
    "pierredesaurel",
    "rouynnoranda",
    "saguenay",
    "sjsr",
    "stl",
    "sudbury",
    "woodbuffalo",
]
DECLARED = sorted(PUBLIC + CAPTURING)
STM_STATIC_URL = (
    "https://beta.stm.info/getContentAsset/38dcb679-4237-4c02-b6f4-5f8434665e5c/"
    "dfc3d011-8f63-43f6-9ed8-4b444333a1d0/GTFS_STM.zip?language=fr"
)
STM_GIS_URL = (
    "https://beta.stm.info/getContentAsset/3023ab97-ecd3-4b5e-ab25-16c90fe0bdd1/"
    "dfc3d011-8f63-43f6-9ed8-4b444333a1d0/stm_sig.zip?language=fr"
)


def test_oc_bounds_include_published_eastern_stops_and_route_geometry() -> None:
    config = load_declaration(Path(__file__).parents[1] / "config/providers/octranspo.yaml")
    assert config.bounds is not None
    west, south, east, north = config.bounds
    for lon, lat in [(-75.34342, 45.44076), (-75.342938, 45.331639), (-75.34429, 45.518043)]:
        assert west <= lon <= east and south <= lat <= north
    assert config.is_public


def _provider_payload(*, gis: bool = True, realtime: bool = True) -> dict[str, object]:
    feeds: list[dict[str, object]] = [{"family": "schedule", "url": "https://example.test/gtfs"}]
    if gis:
        feeds.append(
            {"family": "geometry", "format": "stm-gis-zip", "url": "https://example.test/gis"}
        )
    if realtime:
        auth = {"header": "apiKey", "secret_env": "STM_API_KEY"}
        feeds += [
            {"family": "trip_updates", "url": "https://example.test/tu", "auth": auth},
            {"family": "vehicle_positions", "url": "https://example.test/vp", "auth": auth},
        ]
    return declaration_payload(
        id="test", stage="capturing", overrides={"bounds": [-80, 43, -79, 44]}, feeds=feeds
    )


def _validate(payload: dict[str, object]) -> Declaration:
    return Declaration.model_validate(payload)


def test_gtfs_only_declaration_validates_without_gis() -> None:
    declaration = _validate(_provider_payload(gis=False))
    assert set(declaration.endpoints) == {
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
    }
    assert "gis_static" not in declaration.endpoints


def test_static_only_declaration_validates() -> None:
    declaration = _validate(_provider_payload(gis=False, realtime=False))
    assert set(declaration.endpoints) == {"static_schedule"}


@pytest.mark.parametrize("realtime", [False, True])
def test_declaration_accepts_generic_service_alerts_feed(realtime: bool) -> None:
    payload = _provider_payload(gis=False, realtime=realtime)
    feeds = payload["feeds"]
    assert isinstance(feeds, list)
    feeds.append({"family": "alerts", "url": "https://example.test/alerts.pb"})

    declaration = _validate(payload)

    alerts = declaration.endpoints["service_alerts"]
    assert alerts.source_format.value == "gtfs_rt_service_alerts"
    assert alerts.interval_seconds == 300
    assert set(declaration.endpoints) == {
        "static_schedule",
        *(["trip_updates", "vehicle_positions"] if realtime else []),
        "service_alerts",
    }


def test_declaration_missing_static_schedule_still_rejected() -> None:
    payload = _provider_payload(gis=False, realtime=False)
    payload["feeds"] = [{"family": "alerts", "url": "https://example.test/alerts.pb"}]

    with pytest.raises(ValidationError, match="a schedule entry is required"):
        _validate(payload)


def test_only_static_schedule_is_universally_required() -> None:
    for optional_family in ("trip_updates", "vehicle_positions"):
        payload = _provider_payload(gis=False)
        feeds = payload["feeds"]
        assert isinstance(feeds, list)
        payload["feeds"] = [feed for feed in feeds if feed["family"] != optional_family]
        declaration = _validate(payload)
        assert optional_family not in declaration.endpoints


def test_manifest_loading() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    provider = registry.get_provider("stm")
    static_url = provider.endpoints["static_schedule"].resolved_url(settings)
    gis_url = provider.endpoints["gis_static"].resolved_url(settings)

    assert registry.list_provider_ids() == sorted(registry.list_provider_ids())
    assert set(DECLARED).issubset(registry.list_provider_ids())
    # Capturing cities are active (their feeds are recorded) but not public.
    assert set(DECLARED).issubset(registry.list_active_provider_ids())
    assert registry.list_public_provider_ids() == PUBLIC
    separators = registry.get_provider("octranspo").name_separators
    assert separators is not None
    assert separators.model_dump(mode="json") == {
        "ends": "<>",
        "languages": "~",
        "language_order": ["en", "fr"],
    }
    assert registry.get_provider("stm").name_separators is None
    assert registry.get_provider("sto").name_separators is None
    assert provider.id == "stm"
    assert static_url == STM_STATIC_URL
    assert "static_schedule_current_fallback" not in provider.endpoints
    assert gis_url == STM_GIS_URL


def test_stm_manifest_has_live_current_static_gis_and_no_current_fallback() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )
    provider = registry.get_provider("stm")

    assert set(provider.endpoints) == {
        "static_schedule",
        "gis_static",
        "trip_updates",
        "vehicle_positions",
        "i3_alerts",
    }
    assert "static_schedule_current_fallback" not in provider.endpoints
    assert provider.endpoints["gis_static"].feed_kind.value == "gis_static"
    assert provider.endpoints["gis_static"].source_format.value == "stm_gis_zip"
    assert provider.default_locale == "fr"
    assert provider.currency == "CAD"
    assert provider.bounds is not None
    assert provider.bounds[0] == -74.1
    assert provider.endpoints["i3_alerts"].source_format.value == "api_i3_json"
    assert (
        provider.endpoints["i3_alerts"].resolved_url(settings)
        == "https://api.stm.info/pub/od/i3/v2/messages/etatservice"
    )
    assert provider.endpoints["i3_alerts"].interval_seconds == 300


def test_stm_display_name_is_accented() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )
    provider = registry.get_provider("stm")

    assert provider.name == "Société de transport de Montréal"


def test_sto_declares_a_bilingual_dated_notice_and_is_public() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    manifest = registry.get_provider("sto")
    licence = manifest.download_licence
    assert manifest.is_active is True
    assert manifest.is_public is True
    assert licence is not None and licence.source_date_required
    assert licence.attribution.en == (
        "This service incorporates the open data provided by the Société de "
        "transport de l'Outaouais (STO). The STO is not responsible for the "
        "accuracy of the information generated by this app. Last update: "
        "{source_date}."
    )
    assert licence.attribution.fr == (
        "Le présent service intègre les données ouvertes fournies par la Société de transport "
        "de l'Outaouais (STO). La STO n'est pas responsable de l'exactitude de l'information "
        "générée par cette application. Dernière mise à jour\u00a0: {source_date}."
    )


def test_geometry_rejects_a_schedule_format() -> None:
    payload = _provider_payload()
    feeds = payload["feeds"]
    assert isinstance(feeds, list)
    feeds[1]["format"] = "gtfs"

    with pytest.raises(ValidationError, match="format has no adapter"):
        _validate(payload)


def test_trip_updates_reject_a_geometry_format() -> None:
    payload = _provider_payload()
    feeds = payload["feeds"]
    assert isinstance(feeds, list)
    feeds[2]["format"] = "stm-gis-zip"

    with pytest.raises(ValidationError, match="format has no adapter"):
        _validate(payload)


def test_manifest_validation_rejects_missing_required_fields(tmp_path: Path) -> None:
    invalid_manifest_path = tmp_path / "bad.yaml"
    invalid_manifest_path.write_text(
        yaml.safe_dump(
            {
                "declaration": 2,
                "id": "bad",
                "name": "Broken Provider",
                "labels": {
                    "en": {"city": "Bad", "operator": "BP"},
                    "fr": {"city": "Bad", "operator": "BP"},
                },
                "timezone": "America/Toronto",
                "default_locale": "en",
                "feed_languages": ["en"],
                "stage": "candidate",
                "licence": {
                    "name": "Open",
                    "terms_url": "https://example.org/terms",
                    "review": "pending",
                },
                "attribution": {"en": "Bad"},
                "feeds": [],
            }
        ),
        encoding="utf-8",
    )

    with pytest.raises(ValueError, match="a schedule entry is required"):
        load_declaration(invalid_manifest_path)


def test_list_providers_command() -> None:
    result = runner.invoke(app, ["list-providers"])

    assert result.exit_code == 0
    registry = ProviderRegistry.from_project_root()
    assert result.stdout.strip().splitlines() == registry.list_provider_ids()
    assert set(DECLARED).issubset(result.stdout.strip().splitlines())


def test_show_provider_command() -> None:
    result = runner.invoke(app, ["show-provider", "stm"])

    assert result.exit_code == 0
    assert '"provider_id": "stm"' in result.stdout
    assert '"static_schedule"' in result.stdout
    assert '"gis_static"' in result.stdout
    assert '"stm_gis_zip"' in result.stdout
    assert '"static_schedule_current_fallback"' not in result.stdout
    assert '"trip_updates"' in result.stdout
    assert '"vehicle_positions"' in result.stdout


def test_public_readiness_is_separate_from_ingestion() -> None:
    declaration = _validate(_provider_payload(gis=False))
    assert declaration.is_active
    assert declaration.is_public is False


@pytest.mark.parametrize("provider_id", ["../stm", "a/b", "a?b", ""])
def test_provider_id_cannot_escape_its_namespace(provider_id: str) -> None:
    payload = _provider_payload(gis=False)
    payload["id"] = provider_id
    with pytest.raises(ValidationError):
        _validate(payload)


@pytest.mark.parametrize("provider_id, expected", [("stm", 0), ("octranspo", 60)])
def test_provider_live_source_lag(provider_id: str, expected: int) -> None:
    registry = ProviderRegistry.from_project_root()
    assert registry.get_provider(provider_id).live_source_lag_seconds == expected


def test_source_lag_defaults_to_zero() -> None:
    assert _validate(_provider_payload()).live_source_lag_seconds == 0


@pytest.mark.parametrize("lag", [-1, 1.5, float("nan"), float("inf"), -float("inf")])
def test_provider_rejects_invalid_live_source_lag(lag: float) -> None:
    payload = _provider_payload()
    payload["live_source_lag_seconds"] = lag
    with pytest.raises(ValidationError, match="live_source_lag_seconds"):
        _validate(payload)


def test_excluded_route_ids_combines_explicit_ids_and_route_types() -> None:
    declaration = build_declaration(
        lines_without_live_data=[
            {"gap_id": "metro", "route_types": [1], "route_ids": []},
            {"gap_id": "special", "route_types": [], "route_ids": ["99"]},
        ]
    )
    assert declaration.excluded_route_ids({"1": 1, "2": 1, "24": 3, "99": 3}) == {
        "1",
        "2",
        "99",
    }
    assert declaration.excluded_route_ids() == {"99"}
