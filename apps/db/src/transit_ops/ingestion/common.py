from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Protocol
from urllib.parse import parse_qsl, unquote, urlencode, urlparse, urlsplit, urlunsplit

from transit_ops.core.models import AuthConfig, AuthType, SignatureScheme

I3_ENDPOINT_KEY = "i3_alerts"
SERVICE_ALERTS_ENDPOINT_KEY = "service_alerts"


@dataclass(frozen=True)
class RequestDetails:
    request_url: str
    request_headers: dict[str, str]


def project_root() -> Path:
    return Path(__file__).resolve().parents[3]


def safe_filename(source_name: str, *, default_filename: str) -> str:
    parsed = urlparse(source_name)
    filename = Path(unquote(parsed.path)).name or source_name or default_filename
    sanitized = re.sub(r"[^A-Za-z0-9._-]+", "_", filename).strip("._")
    return sanitized or default_filename


def build_bronze_object_storage_path(
    *,
    provider_id: str,
    endpoint_key: str,
    partition_label: str,
    observed_at_utc: datetime,
    object_name: str,
    checksum_sha256: str,
) -> str:
    timestamp_fragment = observed_at_utc.astimezone(UTC).strftime("%Y%m%dT%H%M%S%fZ")
    date_fragment = observed_at_utc.astimezone(UTC).strftime("%Y-%m-%d")
    filename = safe_filename(object_name, default_filename="artifact.bin")
    return PurePosixPath(
        provider_id,
        endpoint_key,
        f"{partition_label}={date_fragment}",
        f"{timestamp_fragment}__{checksum_sha256[:12]}__{filename}",
    ).as_posix()


def build_static_object_storage_path(
    provider_id: str,
    endpoint_key: str,
    started_at_utc: datetime,
    source_url: str,
    checksum_sha256: str,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        partition_label="ingested_at_utc",
        observed_at_utc=started_at_utc,
        object_name=safe_filename(source_url, default_filename="download.zip"),
        checksum_sha256=checksum_sha256,
    )


def build_gis_object_storage_path(
    provider_id: str,
    endpoint_key: str,
    started_at_utc: datetime,
    source_url: str,
    checksum_sha256: str,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        partition_label="ingested_at_utc",
        observed_at_utc=started_at_utc,
        object_name=safe_filename(
            Path(urlparse(source_url).path).name, default_filename="stm_sig.zip"
        ),
        checksum_sha256=checksum_sha256,
    )


def build_realtime_object_storage_path(
    provider_id: str,
    endpoint_key: str,
    captured_at_utc: datetime,
    checksum_sha256: str,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        partition_label="captured_at_utc",
        observed_at_utc=captured_at_utc,
        object_name=f"{endpoint_key}.pb",
        checksum_sha256=checksum_sha256,
    )


def build_i3_object_storage_path(
    *,
    provider_id: str,
    captured_at_utc: datetime,
    checksum_sha256: str,
    endpoint_key: str = I3_ENDPOINT_KEY,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        partition_label="captured_at_utc",
        observed_at_utc=captured_at_utc,
        object_name="i3_alerts.json",
        checksum_sha256=checksum_sha256,
    )


def build_service_alerts_object_storage_path(
    *,
    provider_id: str,
    captured_at_utc: datetime,
    checksum_sha256: str,
    endpoint_key: str = SERVICE_ALERTS_ENDPOINT_KEY,
) -> str:
    return build_bronze_object_storage_path(
        provider_id=provider_id,
        endpoint_key=endpoint_key,
        partition_label="captured_at_utc",
        observed_at_utc=captured_at_utc,
        object_name="service_alerts.pb",
        checksum_sha256=checksum_sha256,
    )


def _append_query_params(url: str, params: list[tuple[str, str]]) -> str:
    parts = urlsplit(url)
    query_items = parse_qsl(parts.query, keep_blank_values=True)
    query_items.extend(params)
    return urlunsplit(
        (parts.scheme, parts.netloc, parts.path, urlencode(query_items), parts.fragment)
    )


def _compute_signature(
    scheme: SignatureScheme | None, signing_secret: str, now: datetime
) -> str:
    if scheme in (SignatureScheme.SHA256_UTC_MINUTE, SignatureScheme.SHA256_UTC_MINUTE_UPPER):
        timestamp = now.astimezone(UTC).strftime("%Y%m%dT%H%MZ")
        digest = hashlib.sha256(f"{signing_secret}{timestamp}".encode()).hexdigest()
        return digest.upper() if scheme == SignatureScheme.SHA256_UTC_MINUTE_UPPER else digest
    raise ValueError(f"Unsupported signature scheme '{scheme}'.")


class CredentialSource(Protocol):
    def env_value(self, name: str | None) -> str | None: ...


def _require_credential(settings: CredentialSource, env_var: str | None) -> str:
    value = settings.env_value(env_var)
    if not value:
        raise ValueError(
            f"Environment variable '{env_var}' must be configured for this feed."
        )
    return value


def build_request_details(
    *,
    source_url: str,
    auth: AuthConfig,
    settings: CredentialSource,
    now: datetime | None = None,
) -> RequestDetails:
    if auth.auth_type == AuthType.NONE:
        return RequestDetails(request_url=source_url, request_headers={})

    if auth.auth_type == AuthType.API_KEY:
        credential = _require_credential(settings, auth.credential_env_var)
        request_url = source_url
        request_headers: dict[str, str] = {}
        if auth.auth_header_name:
            request_headers[auth.auth_header_name] = credential
        if auth.auth_query_param:
            request_url = _append_query_params(
                source_url, [(auth.auth_query_param, credential)]
            )
        return RequestDetails(request_url=request_url, request_headers=request_headers)

    if auth.auth_type == AuthType.API_KEY_SIGNED:
        key = _require_credential(settings, auth.credential_env_var)
        signing_secret = _require_credential(settings, auth.signing_secret_env_var)
        signature = _compute_signature(
            auth.signature_scheme, signing_secret, now or datetime.now(UTC)
        )
        assert auth.auth_query_param is not None
        assert auth.signature_query_param is not None
        request_url = _append_query_params(
            source_url,
            [
                (auth.auth_query_param, key),
                (auth.signature_query_param, signature),
            ],
        )
        return RequestDetails(request_url=request_url, request_headers={})

    raise ValueError(f"Unsupported auth type '{auth.auth_type}'.")
