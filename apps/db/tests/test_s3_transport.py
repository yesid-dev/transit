import boto3
import pytest

from transit_ops.s3 import build_s3_client, validate_s3_bucket_name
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
