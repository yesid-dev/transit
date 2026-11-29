from __future__ import annotations

import hashlib
import logging
import os
import re
import ssl
import tempfile
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import Protocol
from urllib.parse import parse_qsl, unquote, urlencode, urlparse, urlsplit, urlunsplit
from urllib.request import Request, urlopen

from transit_ops.core.models import AuthConfig, AuthType, SignatureScheme

CAPTURE_TOTAL_TIMEOUT_SECONDS = 300
CHUNK_SIZE_BYTES = 1024 * 1024
logger = logging.getLogger(__name__)

REDACTED_PLACEHOLDER = "<redacted>"

# Redact all URL userinfo; usernames may also be credentials.
_URL_USERINFO_PATTERN = re.compile(
    r"(?P<scheme>[a-z][a-z0-9+.-]*://)[^/\s:@]+:[^@\s/]+@",
    re.IGNORECASE,
)

# Redact secret query values while preserving parameter names for diagnosis.
_QUERY_CREDENTIAL_PATTERN = re.compile(
    r"(?P<key>(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|key|secret|password|passwd|pwd|credential)=)"
    r"[^&\s\"']+",
    re.IGNORECASE,
)


def redact_error_message(message: str) -> str:
    redacted = _URL_USERINFO_PATTERN.sub(
        lambda match: f"{match.group('scheme')}{REDACTED_PLACEHOLDER}@",
        message,
    )
    redacted = _QUERY_CREDENTIAL_PATTERN.sub(
        lambda match: f"{match.group('key')}{REDACTED_PLACEHOLDER}",
        redacted,
    )
    return redacted


@dataclass(frozen=True)
class DownloadedArtifact:
    temp_path: Path
    byte_size: int
    checksum_sha256: str
    http_status_code: int
    source_url: str


@dataclass(frozen=True)
class RequestDetails:
    request_url: str
    request_headers: dict[str, str]


def utc_now() -> datetime:
    return datetime.now(UTC)


def project_root() -> Path:
    return Path(__file__).resolve().parents[3]


def safe_filename(source_name: str, *, default_filename: str) -> str:
    parsed = urlparse(source_name)
    filename = Path(unquote(parsed.path)).name or source_name or default_filename
    sanitized = re.sub(r"[^A-Za-z0-9._-]+", "_", filename).strip("._")
    return sanitized or default_filename


def compute_sha256_hex(file_path: Path) -> str:
    hasher = hashlib.sha256()
    with file_path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(CHUNK_SIZE_BYTES), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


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
        request_url = _append_query_params(
            source_url,
            [
                (auth.auth_query_param, key),
                (auth.signature_query_param, signature),
            ],
        )
        return RequestDetails(request_url=request_url, request_headers={})

    raise ValueError(f"Unsupported auth type '{auth.auth_type}'.")


class CaptureTimeLimitExceeded(RuntimeError):
    pass


class CaptureRunRefused(RuntimeError):
    pass


def capture_deadline() -> float:
    return time.monotonic() + CAPTURE_TOTAL_TIMEOUT_SECONDS


def _capture_time_limit_error() -> CaptureTimeLimitExceeded:
    return CaptureTimeLimitExceeded(
        f"Capture exceeded its total time limit of {CAPTURE_TOTAL_TIMEOUT_SECONDS} s."
    )


def check_capture_deadline(deadline: float) -> None:
    if time.monotonic() >= deadline:
        raise _capture_time_limit_error()


def download_to_tempfile(
    *,
    source_url: str,
    temp_dir: Path,
    headers: dict[str, str] | None = None,
    default_filename: str,
    ssl_context: ssl.SSLContext | None = None,
    deadline: float | None = None,
) -> DownloadedArtifact:
    temp_dir.mkdir(parents=True, exist_ok=True)
    suffix = Path(safe_filename(source_url, default_filename=default_filename)).suffix or ".bin"
    fd, temp_name = tempfile.mkstemp(prefix="download_", suffix=suffix, dir=temp_dir)
    os.close(fd)

    request = Request(source_url, headers=headers or {}, method="GET")
    temp_path = Path(temp_name)
    byte_size = 0
    hasher = hashlib.sha256()

    timeout = 120 if deadline is None else min(120, max(1, int(deadline - time.monotonic())))
    try:
        with urlopen(request, timeout=timeout, context=ssl_context) as response, temp_path.open(
            "wb"
        ) as handle:
            http_status_code = getattr(response, "status", 200) or 200
            # A stalled stream ends by socket timeout: at most the limit plus one socket timeout.
            read_chunk = response.read if deadline is None else response.read1
            for chunk in iter(lambda: read_chunk(CHUNK_SIZE_BYTES), b""):
                handle.write(chunk)
                hasher.update(chunk)
                byte_size += len(chunk)
                if deadline is not None:
                    check_capture_deadline(deadline)
        return DownloadedArtifact(
            temp_path=temp_path,
            byte_size=byte_size,
            checksum_sha256=hasher.hexdigest(),
            http_status_code=http_status_code,
            source_url=source_url,
        )
    except Exception:
        try:
            temp_path.unlink(missing_ok=True)
        except OSError as cleanup_error:
            logger.warning(
                "Cannot remove failed download %s (%s)",
                temp_path.name,
                type(cleanup_error).__name__,
            )
        raise
