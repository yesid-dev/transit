from __future__ import annotations

from datetime import UTC, datetime, timedelta, timezone
from urllib.parse import parse_qs, urlsplit

import pytest
from pydantic import ValidationError

from transit_ops.core.models import SignatureScheme
from transit_ops.ingestion.common import build_request_details
from transit_ops.providers.declaration import FeedAuth
from transit_ops.providers.registry import ProviderRegistry
from transit_ops.settings import Settings


def test_env_value_resolves_declared_field() -> None:
    settings = Settings(_env_file=None, STM_API_KEY="declared-key")
    assert settings.env_value("STM_API_KEY") == "declared-key"


def test_env_value_unset_declared_field_is_none(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("STM_API_KEY", raising=False)
    settings = Settings(_env_file=None)
    assert settings.env_value("STM_API_KEY") is None


def test_env_value_undeclared_resolves_from_process_env(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("STO_PUBLIC_KEY", raising=False)
    settings = Settings(_env_file=None)
    assert settings.env_value("STO_PUBLIC_KEY") is None
    assert settings.env_value(None) is None

    monkeypatch.setenv("STO_PUBLIC_KEY", "pub-123")
    assert settings.env_value("STO_PUBLIC_KEY") == "pub-123"


def test_build_request_details_api_key_header() -> None:
    settings = Settings(_env_file=None, STM_API_KEY="secret")
    auth = FeedAuth(secret_env="STM_API_KEY", header="apiKey")
    details = build_request_details(
        source_url="https://api.example/feed", auth=auth, settings=settings
    )
    assert details.request_headers == {"apiKey": "secret"}
    assert details.request_url == "https://api.example/feed"


@pytest.mark.parametrize(
    ("scheme", "expected_hash"),
    [
        (
            "sha256_utc_minute",
            "87d41350b2b7477dd5ffe217e346a887aa07a438fc62dcff5e2b9b2aa4a78f2b",
        ),
        (
            "sha256_utc_minute_upper",
            "87D41350B2B7477DD5FFE217E346A887AA07A438FC62DCFF5E2B9B2AA4A78F2B",
        ),
    ],
)
def test_build_request_details_signed_appends_key_and_minute_hash(
    monkeypatch: pytest.MonkeyPatch,
    scheme: str,
    expected_hash: str,
) -> None:
    monkeypatch.setenv("FIXTURE_PUBLIC_KEY", "pub-key")
    monkeypatch.setenv("FIXTURE_PRIVATE_KEY", "fixture-secret")
    settings = Settings(_env_file=None)
    auth = FeedAuth.model_validate(
        {
            "secret_env": "FIXTURE_PUBLIC_KEY",
            "query": "key",
            "signature": {
                "secret_env": "FIXTURE_PRIVATE_KEY",
                "query": "hash",
                "scheme": SignatureScheme(scheme),
            },
        }
    )
    now = datetime(2026, 6, 19, 10, 30, 45, tzinfo=timezone(timedelta(hours=-4)))

    details = build_request_details(
        source_url="https://example.test/feed?file=tripupdates",
        auth=auth,
        settings=settings,
        now=now,
    )

    assert parse_qs(urlsplit(details.request_url).query) == {
        "file": ["tripupdates"],
        "key": ["pub-key"],
        "hash": [expected_hash],
    }
    assert details.request_headers == {}


def test_build_request_details_signed_requires_secret(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("STO_PUBLIC_KEY", "pub-key")
    monkeypatch.delenv("STO_PRIVATE_KEY", raising=False)
    settings = Settings(_env_file=None)
    auth = FeedAuth.model_validate(
        {
            "secret_env": "STO_PUBLIC_KEY",
            "query": "key",
            "signature": {
                "secret_env": "STO_PRIVATE_KEY",
                "query": "hash",
                "scheme": SignatureScheme.SHA256_UTC_MINUTE,
            },
        }
    )
    with pytest.raises(ValueError, match="STO_PRIVATE_KEY"):
        build_request_details(source_url="https://x/y", auth=auth, settings=settings)


def test_private_provider_movement_declaration_signs_each_feed_at_its_cadence(monkeypatch):
    monkeypatch.setenv("STO_PUBLIC_KEY", "pub-key")
    monkeypatch.setenv("STO_PRIVATE_KEY", "fixture-secret")
    settings = Settings(_env_file=None)
    declaration = ProviderRegistry.from_project_root(settings=settings).get_provider("sto")
    start = datetime(2026, 6, 19, 14, 30, 0, tzinfo=UTC)
    expected = "87D41350B2B7477DD5FFE217E346A887AA07A438FC62DCFF5E2B9B2AA4A78F2B"
    for endpoint in ("vehicle_positions", "trip_updates"):
        feed = declaration.endpoints[endpoint]
        assert feed.interval_seconds == 30
        assert feed.url_env is not None
        monkeypatch.delenv(feed.url_env, raising=False)
        source_url = feed.resolved_url(settings)
        assert source_url is not None
        for offset in (0, 30, 60):
            url = build_request_details(
                source_url=source_url,
                auth=feed.auth,
                settings=settings,
                now=start + timedelta(seconds=offset),
            ).request_url
            query = parse_qs(urlsplit(url).query)
            assert query["key"] == ["pub-key"]
            (signature,) = query["hash"]
            assert signature == signature.upper()
            assert (signature == expected) == (offset < 60)


def test_feed_auth_refuses_incomplete_or_header_signed_keys() -> None:
    with pytest.raises(ValidationError):
        FeedAuth.model_validate({"secret_env": "STO_PUBLIC_KEY"})
    with pytest.raises(ValidationError, match="signed auth requires query"):
        FeedAuth.model_validate(
            {
                "secret_env": "STO_PUBLIC_KEY",
                "header": "key",
                "signature": {
                    "secret_env": "STO_PRIVATE_KEY",
                    "query": "hash",
                    "scheme": "sha256_utc_minute",
                },
            }
        )


def test_keyless_feed_requests_the_url_unchanged() -> None:
    details = build_request_details(
        source_url="https://example.test/feed", auth=None, settings=Settings(_env_file=None)
    )
    assert details.request_url == "https://example.test/feed"
    assert details.request_headers == {}
