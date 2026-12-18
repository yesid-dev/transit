from pathlib import Path

import pytest
import yaml
from pydantic import ValidationError
from typer.testing import CliRunner

from transit_ops.cli import app
from transit_ops.core.models import ProviderManifest
from transit_ops.providers.registry import ProviderRegistry, load_provider_manifest
from transit_ops.settings import Settings

runner = CliRunner()
PUBLIC = [
    "barrie",
    "brampton",
    "calgary",
    "comoxvalley",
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
    "grt",
    "guelph",
    "halifax",
    "hsr",
    "kamloops",
    "kelowna",
    "kingston",
    "london",
    "miway",
    "nanaimo",
    "octranspo",
    "princegeorge",
    "rtl",
    "squamish",
    "stm",
    "sto",
    "sts",
    "thunderbay",
    "ttc",
    "victoria",
    "whistler",
]
CAPTURING = [
    "belleville",
    "burlington",
    "cornwall",
    "gotransit",
    "linter",
    "medicinehat",
    "montcalm",
    "monttremblant",
    "mrchsl",
    "northbay",
    "ontarionorthland",
    "pierredesaurel",
    "roam",
    "rouynnoranda",
    "saguenay",
    "saskatoon",
    "sjsr",
    "stl",
    "sudbury",
    "translink",
    "upexpress",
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
    config = load_provider_manifest(Path(__file__).parents[1] / "config/providers/octranspo.yaml")
    west, south, east, north = config.provider.bounds.bbox()
    for lon, lat in [(-75.34342, 45.44076), (-75.342938, 45.331639), (-75.34429, 45.518043)]:
        assert west <= lon <= east and south <= lat <= north
    assert config.public.enabled


def _provider_manifest_payload(*, gis: bool = True, realtime: bool = True) -> dict[str, object]:
    formats = {"static_schedule": "gtfs_schedule_zip"}
    if gis:
        formats["gis_static"] = "stm_gis_zip"
    if realtime:
        formats.update(
            trip_updates="gtfs_rt_trip_updates", vehicle_positions="gtfs_rt_vehicle_positions"
        )
    return {
        "provider": {
            "provider_id": "test",
            "display_name": "Test Provider",
            "timezone": "America/Toronto",
        },
        "feeds": {
            kind: {
                "endpoint_key": kind,
                "feed_kind": kind,
                "source_format": source_format,
                "source_url": f"https://example.test/{kind}",
                "auth": (
                    {
                        "auth_type": "api_key",
                        "credential_env_var": "STM_API_KEY",
                        "auth_header_name": "apiKey",
                    }
                    if source_format.startswith("gtfs_rt")
                    else {"auth_type": "none"}
                ),
                "refresh_interval_seconds": 30 if source_format.startswith("gtfs_rt") else 86400,
                "is_enabled": True,
            }
            for kind, source_format in formats.items()
        },
    }


def _gtfs_only_manifest_payload() -> dict[str, object]:
    return _provider_manifest_payload(gis=False)


def _static_only_manifest_payload() -> dict[str, object]:
    return _provider_manifest_payload(gis=False, realtime=False)


def test_gtfs_only_manifest_validates_without_gis() -> None:
    manifest = ProviderManifest.model_validate(_gtfs_only_manifest_payload())
    assert set(manifest.feeds) == {
        "static_schedule",
        "trip_updates",
        "vehicle_positions",
    }
    assert "gis_static" not in manifest.feeds


def test_static_only_manifest_validates() -> None:
    manifest = ProviderManifest.model_validate(_static_only_manifest_payload())
    assert set(manifest.feeds) == {"static_schedule"}


@pytest.mark.parametrize("realtime", [False, True])
def test_manifest_accepts_generic_service_alerts_feed(realtime: bool) -> None:
    payload = _provider_manifest_payload(gis=False, realtime=realtime)
    feeds = payload["feeds"]
    assert isinstance(feeds, dict)
    feeds["service_alerts"] = {
        "endpoint_key": "service_alerts",
        "feed_kind": "service_alerts",
        "source_format": "gtfs_rt_service_alerts",
        "source_url": "https://example.test/alerts.pb",
        "auth": {"auth_type": "none"},
        "refresh_interval_seconds": 300,
        "is_enabled": True,
    }

    manifest = ProviderManifest.model_validate(payload)

    alerts = manifest.feeds["service_alerts"]
    assert alerts.source_format.value == "gtfs_rt_service_alerts"
    assert set(manifest.feeds) == {
        "static_schedule",
        *(["trip_updates", "vehicle_positions"] if realtime else []),
        "service_alerts",
    }


def test_manifest_missing_static_schedule_still_rejected() -> None:
    payload = _static_only_manifest_payload()
    feeds = payload["feeds"]
    assert isinstance(feeds, dict)
    del feeds["static_schedule"]

    with pytest.raises(ValidationError, match="Missing required feed definitions"):
        ProviderManifest.model_validate(payload)


def test_only_static_schedule_is_universally_required() -> None:
    for optional_feed in ("trip_updates", "vehicle_positions"):
        payload = _gtfs_only_manifest_payload()
        feeds = payload["feeds"]
        assert isinstance(feeds, dict)
        del feeds[optional_feed]
        manifest = ProviderManifest.model_validate(payload)
        assert optional_feed not in manifest.feeds


def test_manifest_loading() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    provider = registry.get_provider("stm")
    static_url = provider.feeds["static_schedule"].resolved_source_url(settings)
    gis_url = provider.feeds["gis_static"].resolved_source_url(settings)

    assert registry.list_provider_ids() == sorted(registry.list_provider_ids())
    assert set(DECLARED).issubset(registry.list_provider_ids())
    # Capturing cities are active (their feeds are recorded) but not public.
    assert set(DECLARED).issubset(registry.list_active_provider_ids())
    assert [
        provider_id
        for provider_id in registry.list_provider_ids()
        if registry.get_public_config(provider_id).enabled
    ] == PUBLIC
    assert registry.get_public_config("octranspo").model_dump(mode="json")["name_separators"] == {
        "ends": "<>",
        "languages": "~",
        "language_order": ["en", "fr"],
    }
    assert registry.get_public_config("stm").name_separators is None
    assert registry.get_public_config("sto").name_separators is None
    assert provider.provider.provider_id == "stm"
    assert static_url == STM_STATIC_URL
    assert "static_schedule_current_fallback" not in provider.feeds
    assert gis_url == STM_GIS_URL


def test_stm_manifest_has_live_current_static_gis_and_no_current_fallback() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )
    provider = registry.get_provider("stm")

    assert set(provider.feeds) == {
        "static_schedule",
        "gis_static",
        "trip_updates",
        "vehicle_positions",
        "i3_alerts",
    }
    assert "static_schedule_current_fallback" not in provider.feeds
    assert provider.feeds["gis_static"].feed_kind.value == "gis_static"
    assert provider.feeds["gis_static"].source_format.value == "stm_gis_zip"
    assert provider.provider.default_language == "fr"
    assert provider.provider.default_currency == "CAD"
    assert provider.provider.bounds is not None
    assert provider.provider.bounds.min_longitude == -74.1
    assert provider.feeds["i3_alerts"].source_format.value == "api_i3_json"
    assert (
        provider.feeds["i3_alerts"].resolved_source_url(settings)
        == "https://api.stm.info/pub/od/i3/v2/messages/etatservice"
    )
    assert provider.feeds["i3_alerts"].refresh_interval_seconds == 300


def test_stm_display_name_is_accented() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )
    provider = registry.get_provider("stm")

    assert provider.provider.display_name == "Société de transport de Montréal"


def test_sto_declares_a_bilingual_dated_notice_and_is_public() -> None:
    settings = Settings(_env_file=None)
    registry = ProviderRegistry.from_project_root(
        project_root=Path(__file__).resolve().parents[1],
        settings=settings,
    )

    manifest = registry.get_provider("sto")
    licence = manifest.public.download_licence
    assert manifest.provider.is_active is True
    assert manifest.public.enabled is True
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


def test_gis_static_rejects_gtfs_schedule_source_format() -> None:
    payload = _provider_manifest_payload()
    feeds = payload["feeds"]
    assert isinstance(feeds, dict)
    gis_feed = feeds["gis_static"]
    assert isinstance(gis_feed, dict)
    gis_feed["source_format"] = "gtfs_schedule_zip"

    with pytest.raises(ValidationError):
        ProviderManifest.model_validate(payload)


def test_trip_updates_rejects_vehicle_positions_source_format() -> None:
    payload = _provider_manifest_payload()
    feeds = payload["feeds"]
    assert isinstance(feeds, dict)
    trip_updates_feed = feeds["trip_updates"]
    assert isinstance(trip_updates_feed, dict)
    trip_updates_feed["source_format"] = "gtfs_rt_vehicle_positions"

    with pytest.raises(ValidationError):
        ProviderManifest.model_validate(payload)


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
        load_provider_manifest(invalid_manifest_path)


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
    manifest = ProviderManifest.model_validate(_gtfs_only_manifest_payload())
    assert manifest.provider.is_active
    assert manifest.public.enabled is False


@pytest.mark.parametrize("provider_id", ["../stm", "a/b", "a?b", ""])
def test_provider_id_cannot_escape_its_namespace(provider_id: str) -> None:
    payload = _gtfs_only_manifest_payload()
    payload["provider"]["provider_id"] = provider_id
    with pytest.raises(ValidationError):
        ProviderManifest.model_validate(payload)


@pytest.mark.parametrize("provider_id, expected", [("stm", 0), ("octranspo", 60)])
def test_provider_live_source_lag(provider_id: str, expected: int) -> None:
    registry = ProviderRegistry.from_project_root()
    assert registry.get_provider(provider_id).provider.live_source_lag_seconds == expected


def test_source_lag_defaults_to_zero() -> None:
    manifest = ProviderManifest.model_validate(_provider_manifest_payload())
    assert manifest.provider.live_source_lag_seconds == 0


@pytest.mark.parametrize("lag", [-1, 1.5, float("nan"), float("inf"), -float("inf")])
def test_provider_rejects_invalid_live_source_lag(lag: float) -> None:
    payload = _provider_manifest_payload()
    payload["provider"]["live_source_lag_seconds"] = lag
    with pytest.raises(ValidationError, match="live_source_lag_seconds"):
        ProviderManifest.model_validate(payload)


def test_excluded_route_ids_combines_explicit_ids_and_route_types() -> None:
    payload = _provider_manifest_payload()
    payload["realtime"] = {
        "lines_without_live_data": [
            {"gap_id": "metro", "route_types": [1], "route_ids": []},
            {"gap_id": "special", "route_types": [], "route_ids": ["99"]},
        ]
    }
    manifest = ProviderManifest.model_validate(payload)
    assert manifest.realtime.excluded_route_ids({"1": 1, "2": 1, "24": 3, "99": 3}) == {
        "1",
        "2",
        "99",
    }
