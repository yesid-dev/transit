from pathlib import Path

import pytest
from pydantic import ValidationError

from transit_ops.settings import Settings

SETTINGS_DEFAULT_ENV_KEYS = (
    "BRONZE_STORAGE_BACKEND",
    "BRONZE_LOCAL_ROOT",
    "BRONZE_S3_ENDPOINT",
    "BRONZE_S3_BUCKET",
    "BRONZE_S3_ACCESS_KEY",
    "BRONZE_S3_SECRET_KEY",
    "BRONZE_S3_REGION",
)

REPO_ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture
def clean_default_settings_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for key in SETTINGS_DEFAULT_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)


def test_settings_defaults(clean_default_settings_env: None) -> None:
    settings = Settings(_env_file=None)

    assert settings.APP_ENV == "local"
    assert settings.LOG_LEVEL == "INFO"
    assert settings.PROVIDER_TIMEZONE == "America/Toronto"
    assert settings.STM_PROVIDER_ID == "stm"
    assert settings.BRONZE_STORAGE_BACKEND == "local"
    assert settings.BRONZE_LOCAL_ROOT == "./data/bronze"
    assert settings.BRONZE_S3_ENDPOINT is None
    assert settings.BRONZE_S3_BUCKET is None
    assert settings.BRONZE_S3_ACCESS_KEY is None
    assert settings.BRONZE_S3_SECRET_KEY is None
    assert settings.BRONZE_S3_REGION == "auto"
    assert settings.STM_GIS_URL is None


def test_bronze_backend_rejects_values_without_an_adapter(
    clean_default_settings_env: None,
) -> None:
    with pytest.raises(ValidationError, match="BRONZE_STORAGE_BACKEND"):
        Settings(_env_file=None, BRONZE_STORAGE_BACKEND="remote")


def test_repository_env_example_loads_local_storage_without_remote_targets(
    clean_default_settings_env: None,
) -> None:
    settings = Settings(_env_file=REPO_ROOT / ".env.example")

    assert settings.BRONZE_STORAGE_BACKEND == "local"
    assert settings.BRONZE_LOCAL_ROOT == "./data/bronze"
    for field_name in (
        "BRONZE_S3_ENDPOINT",
        "BRONZE_S3_BUCKET",
        "BRONZE_S3_ACCESS_KEY",
        "BRONZE_S3_SECRET_KEY",
    ):
        assert not getattr(settings, field_name)


def test_display_dict_redacts_secrets_and_exposes_gis_url(
    clean_default_settings_env: None,
) -> None:
    settings = Settings(
        _env_file=None,
        STM_API_KEY="secret-token",
        STM_GIS_URL="https://example.com/stm_sig.zip",
        BRONZE_S3_ACCESS_KEY="access-key",
        BRONZE_S3_SECRET_KEY="secret-key",
    )

    display = settings.display_dict()

    assert display["STM_API_KEY"] == "***configured***"
    assert display["BRONZE_S3_ACCESS_KEY"] == "***configured***"
    assert display["BRONZE_S3_SECRET_KEY"] == "***configured***"
    assert display["STM_GIS_URL"] == "https://example.com/stm_sig.zip"
    assert "STM_STATIC_GTFS_CURRENT_FALLBACK_URL" not in display
