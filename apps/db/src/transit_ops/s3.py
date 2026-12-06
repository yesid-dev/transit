from __future__ import annotations

import re
from typing import Literal
from urllib.parse import urlsplit, urlunsplit

import boto3
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError

from transit_ops.settings import Settings

type BucketSetting = Literal["BRONZE_S3_BUCKET"]


class ObjectStorageError(ValueError):
    """Object storage configuration or I/O failed."""


def validate_s3_bucket_name(bucket: str | None, *, setting: BucketSetting) -> str:
    normalized = (bucket or "").strip()
    if not normalized:
        raise ObjectStorageError(f"{setting} must not be empty when using s3 storage.")
    if "/" in normalized:
        raise ObjectStorageError(f"{setting} must be only the bucket name, without path segments.")
    return normalized


def normalize_s3_endpoint(endpoint: str | None, *, label: str) -> str:
    parts = urlsplit((endpoint or "").strip())
    if (
        parts.scheme not in {"http", "https"}
        or not parts.hostname
        or parts.username is not None
        or parts.path not in {"", "/"}
        or parts.query
        or parts.fragment
    ):
        raise ObjectStorageError(
            f"{label} must be an account-level http(s) endpoint without a path or credentials."
        )
    return urlunsplit((parts.scheme, parts.netloc, "", "", ""))


def validated_s3_target(
    settings: Settings, *, bucket_setting: BucketSetting = "BRONZE_S3_BUCKET"
) -> tuple[str, str]:
    bucket = getattr(settings, bucket_setting)
    missing = [
        name
        for name, value in (
            ("BRONZE_S3_ENDPOINT", settings.BRONZE_S3_ENDPOINT),
            (bucket_setting, bucket),
            ("BRONZE_S3_ACCESS_KEY", settings.BRONZE_S3_ACCESS_KEY),
            ("BRONZE_S3_SECRET_KEY", settings.BRONZE_S3_SECRET_KEY),
        )
        if not value
    ]
    if missing:
        raise ObjectStorageError(
            f"S3-compatible Bronze storage requires these settings: {', '.join(missing)}."
        )
    parts = urlsplit((settings.BRONZE_S3_ENDPOINT or "").strip())
    if parts.scheme not in {"http", "https"} or not parts.netloc:
        raise ObjectStorageError(
            "BRONZE_S3_ENDPOINT must be a full http(s) account-level endpoint."
        )
    if parts.path not in {"", "/"} or parts.query or parts.fragment:
        raise ObjectStorageError(
            "BRONZE_S3_ENDPOINT must be the account-level endpoint only. "
            f"Set {bucket_setting} separately."
        )
    return (
        urlunsplit((parts.scheme, parts.netloc, "", "", "")),
        validate_s3_bucket_name(bucket, setting=bucket_setting),
    )


def create_s3_client(
    *,
    endpoint: str,
    bucket: str,
    access_key: str,
    secret_key: str,
    region: str = "auto",
    session_token: str | None = None,
    max_pool_connections: int = 10,
) -> object:
    kwargs: dict[str, object] = {
        "endpoint_url": endpoint,
        "aws_access_key_id": access_key,
        "aws_secret_access_key": secret_key,
        "region_name": region,
        "config": Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            retries={"max_attempts": 6, "mode": "standard"},
            connect_timeout=10,
            read_timeout=60,
            max_pool_connections=max_pool_connections,
        ),
    }
    if session_token is not None:
        kwargs["aws_session_token"] = session_token
    try:
        client: object = boto3.session.Session().client("s3", **kwargs)  # type: ignore[call-overload]
        return client
    except (BotoCoreError, ValueError) as exc:
        raise ObjectStorageError(
            f"Failed to initialize S3 client for endpoint {endpoint} and bucket {bucket}: {exc}"
        ) from exc


def build_s3_client(
    settings: Settings,
    *,
    bucket_setting: BucketSetting = "BRONZE_S3_BUCKET",
    max_pool_connections: int = 10,
) -> object:
    endpoint, bucket = validated_s3_target(settings, bucket_setting=bucket_setting)
    assert settings.BRONZE_S3_ACCESS_KEY is not None
    assert settings.BRONZE_S3_SECRET_KEY is not None
    return create_s3_client(
        endpoint=endpoint,
        bucket=bucket,
        access_key=settings.BRONZE_S3_ACCESS_KEY,
        secret_key=settings.BRONZE_S3_SECRET_KEY,
        region=settings.BRONZE_S3_REGION,
        max_pool_connections=max_pool_connections,
    )


_SAFE_S3_TOKEN = re.compile(r"[A-Za-z0-9_.-]{1,64}")
_URL_IN_TEXT = re.compile(r"(?i)\b([a-z][a-z0-9+.-]*://)([^\s'\"<>)]+)")
_AUTH_IN_TEXT = re.compile(
    r"(?i)\b(authorization\s*[:=]\s*(?:bearer|basic|aws4-hmac-sha256)\s+|(?:bearer|basic)\s+)"
    r"([^\s,;\"'<>)]+)"
)
_SECRET_PAIR_IN_TEXT = re.compile(
    r"(?i)\b("
    r"x-amz-(?:signature|credential|security-token)|"
    r"aws(?:accesskeyid|_access_key_id|_secret_access_key|_session_token)|"
    r"credential|signature|security[-_]?token|session[-_]?token|"
    r"access[-_]?key|secret[-_]?key|api[-_]?key|token|password|passwd|secret"
    r")(\s*[:=]\s*)([^\s&;,\"'<>)]+)"
)
_AWS_KEY_ID = re.compile(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b")


def _strip_url_secrets(match: re.Match[str]) -> str:
    scheme_prefix = match.group(1)
    raw = match.group(0)
    trailing = ""
    while raw and raw[-1] in ".,;:":
        trailing = raw[-1] + trailing
        raw = raw[:-1]
    try:
        parts = urlsplit(raw)
    except ValueError:
        return f"{scheme_prefix}[redacted]{trailing}"
    host = parts.hostname or ""
    if ":" in host:
        host = f"[{host}]"
    try:
        port = parts.port
    except ValueError:
        return f"{scheme_prefix}[redacted]{trailing}"
    netloc = f"{host}:{port}" if port is not None else host
    if not netloc:
        return f"{scheme_prefix}[redacted]{trailing}"
    base = urlunsplit((parts.scheme, netloc, parts.path, "", ""))
    if parts.query or parts.fragment:
        base = f"{base}?[redacted]"
    return f"{base}{trailing}"


def _sanitize_error_text(text: str) -> str:
    cleaned = _URL_IN_TEXT.sub(_strip_url_secrets, text)
    cleaned = _AUTH_IN_TEXT.sub(r"\1[redacted]", cleaned)
    cleaned = _SECRET_PAIR_IN_TEXT.sub(r"\1\2[redacted]", cleaned)
    cleaned = _AWS_KEY_ID.sub("[redacted]", cleaned)
    return " ".join(cleaned.split())


def format_storage_error(error: Exception) -> str:
    """Format an error without echoing credentials, signed URLs or response bodies."""
    cause = error.__cause__ if isinstance(error, ObjectStorageError) else error
    if isinstance(cause, ClientError):
        raw_op = cause.operation_name
        operation = raw_op if _SAFE_S3_TOKEN.fullmatch(raw_op) else "request"
        code = str(cause.response.get("Error", {}).get("Code", ""))
        safe_code = code if _SAFE_S3_TOKEN.fullmatch(code) else "unknown"
        return f"S3 {operation} failed ({safe_code})"
    if isinstance(cause, BotoCoreError):
        return f"S3 request failed ({type(cause).__name__})"
    return f"{type(error).__name__}: {_sanitize_error_text(str(error))}"
