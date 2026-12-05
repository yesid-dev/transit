from __future__ import annotations

import json

import pytest
from typer.testing import CliRunner

from transit_ops.cli import app

runner = CliRunner()


def test_cli_help() -> None:
    result = runner.invoke(app, ["--help"])

    assert result.exit_code == 0
    for command in (
        "clean-day",
        "clean-days",
        "stretch-passes",
        "publish-schedule-index",
        "show-config",
        "list-providers",
        "show-provider",
    ):
        assert command in result.stdout


@pytest.mark.parametrize(
    "command",
    [
        "init-db",
        "db-test",
        "seed-core",
        "backup-database",
        "build-gold-marts",
        "publish-snapshot",
        "daily-run",
        "prune-storage",
    ],
)
def test_retired_postgres_and_v1_commands_are_removed(command: str) -> None:
    result = runner.invoke(app, [command, "--help"])

    assert result.exit_code != 0


def test_list_providers_and_show_provider() -> None:
    listed = runner.invoke(app, ["list-providers"])
    assert listed.exit_code == 0
    providers = [line.strip() for line in listed.stdout.splitlines() if line.strip()]
    assert "stm" in providers

    shown = runner.invoke(app, ["show-provider", "stm"])
    assert shown.exit_code == 0
    payload = json.loads(shown.stdout)
    assert payload["provider"]["provider_id"] == "stm"


def test_show_config_returns_json() -> None:
    result = runner.invoke(app, ["show-config"])

    assert result.exit_code == 0
    payload = json.loads(result.stdout)
    assert isinstance(payload, dict)
