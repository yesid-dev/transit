import boto3
import pytest
from botocore.exceptions import ClientError, EndpointConnectionError

from transit_ops.s3 import (
    ObjectStorageError,
    build_s3_client,
    format_storage_error,
    validate_s3_bucket_name,
)
from transit_ops.settings import Settings


def test_bronze_client_configures_retry_and_timeouts(monkeypatch):
    constructed = []
    client = object()

    def create_client(*args, **kwargs):
        constructed.append((args, kwargs))
        return client

    monkeypatch.setattr(
        boto3.session.Session, "client", lambda self, *a, **kw: create_client(*a, **kw)
    )
    settings = Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_BUCKET="transit-raw",
        BRONZE_S3_ENDPOINT="https://account.example.invalid/",
        BRONZE_S3_ACCESS_KEY="test-access",
        BRONZE_S3_SECRET_KEY="test-secret",
    )
    assert build_s3_client(settings, max_pool_connections=1) is client
    assert len(constructed) == 1
    args, options = constructed[0]
    assert args == ("s3",)
    assert options["endpoint_url"] == "https://account.example.invalid"
    config = options["config"]
    assert config.max_pool_connections == 1
    assert (config.connect_timeout, config.read_timeout) == (10, 60)
    assert config.retries == {"max_attempts": 6, "mode": "standard"}


@pytest.mark.parametrize("bucket", [" ", "bronze/path"])
def test_validate_s3_bucket_name_rejects_empty_or_path_segments(bucket):
    with pytest.raises(ValueError, match="BRONZE_S3_BUCKET"):
        validate_s3_bucket_name(bucket, setting="BRONZE_S3_BUCKET")


def test_bronze_client_error_identifies_target_bucket(monkeypatch):
    def unavailable(*args, **kwargs):
        raise ValueError("client unavailable")

    monkeypatch.setattr(boto3.session.Session, "client", unavailable)
    settings = Settings(
        _env_file=None,
        BRONZE_STORAGE_BACKEND="s3",
        BRONZE_S3_BUCKET="transit-raw",
        BRONZE_S3_ENDPOINT="https://account.example.invalid",
        BRONZE_S3_ACCESS_KEY="test-access",
        BRONZE_S3_SECRET_KEY="test-secret",
    )
    with pytest.raises(ValueError, match="bucket transit-raw") as failure:
        build_s3_client(settings)
    assert isinstance(failure.value.__cause__, ValueError)


def test_format_storage_error_keeps_detail_for_s3_and_os_errors():
    client_error = ClientError(
        {"Error": {"Code": "AccessDenied", "Message": "secret-body-ignored"}},
        "PutObject",
    )
    assert format_storage_error(client_error) == "S3 PutObject failed (AccessDenied)"

    wrapped_client = ObjectStorageError("https://user:pass@host/bucket?X-Amz-Signature=deadbeef")
    wrapped_client.__cause__ = client_error
    assert format_storage_error(wrapped_client) == "S3 PutObject failed (AccessDenied)"

    botocore_error = EndpointConnectionError(
        endpoint_url="https://user:pass@r2.example.invalid/?token=secret"
    )
    assert format_storage_error(botocore_error) == "S3 request failed (EndpointConnectionError)"

    wrapped_botocore = ObjectStorageError("upload failed")
    wrapped_botocore.__cause__ = botocore_error
    assert format_storage_error(wrapped_botocore) == "S3 request failed (EndpointConnectionError)"

    os_error = PermissionError(
        13, "Permission denied", "/var/lib/transit-live/public/live/v2/x.json"
    )
    formatted = format_storage_error(os_error)
    assert "PermissionError:" in formatted
    assert "Permission denied" in formatted
    assert "/var/lib/transit-live/public/live/v2/x.json" in formatted


def test_format_storage_error_strips_credentials_signed_urls_and_secrets():
    secrets = (
        "top-secret-password",
        "deadbeef1234567890",
        "AKIAIOSFODNN7EXAMPLE",
        "super-bearer-token",
        "session-secret-xyz",
        "my-secret-value",
    )
    message = (
        "Failed PUT to https://myuser:top-secret-password@r2.example.invalid/transit-clean/"
        "live/v2/demo.json?X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261205&"
        "X-Amz-Signature=deadbeef1234567890&X-Amz-Security-Token=session-secret-xyz "
        "(Authorization: Bearer super-bearer-token, secret=my-secret-value)"
    )
    formatted = format_storage_error(ObjectStorageError(message))
    for secret in secrets:
        assert secret not in formatted
    assert "https://r2.example.invalid/transit-clean/live/v2/demo.json?[redacted]" in formatted
    assert "ObjectStorageError:" in formatted

    s3_plain = ObjectStorageError(
        "Failed to upload to s3://transit-clean/live/v2/demo.json: disk full"
    )
    assert (
        format_storage_error(s3_plain)
        == "ObjectStorageError: Failed to upload to s3://transit-clean/live/v2/demo.json: disk full"
    )
