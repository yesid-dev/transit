import subprocess
from pathlib import Path

import yaml

DB_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = Path(__file__).resolve().parents[3]

EXPECTED_PINNED_ACTION_LINES = {
    "actions/cache": ("uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0"),
    "actions/cache/restore": (
        "uses: actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0"
    ),
    "actions/cache/save": (
        "uses: actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0"
    ),
    "actions/checkout": ("uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7"),
    "actions/download-artifact": (
        "uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8"
    ),
    "actions/setup-node": (
        "uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7"
    ),
    "actions/setup-python": (
        "uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0"
    ),
    "actions/upload-artifact": (
        "uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7"
    ),
    "astral-sh/setup-uv": (
        "uses: astral-sh/setup-uv@2a39bcff78b189a5800d31cfcf0205c7a3e8381e # v10.4.1"
    ),
    "cloudflare/wrangler-action": (
        "uses: cloudflare/wrangler-action@ebbaa1584979971c8614a24965b4405ff95890e0 # v4"
    ),
    "oven-sh/setup-bun": ("uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2"),
}
DECLARED_UNMAPPED_EXTERNAL_ACTION_REFS: list[tuple[str, str]] = []


def test_ci_runs_for_db_and_ci_contract_changes() -> None:
    document = yaml.safe_load((REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
    on = document.get("on", document.get(True, {}))
    expected_paths = {
        ".python-version",
        ".env.example",
        ".gitattributes",
        ".githooks/**",
        ".github/**",
        ".gitignore",
        ".gitleaks.toml",
        ".npmrc",
        ".nvmrc",
        "apps/db/**",
        "apps/engine/**",
        "bun.lock",
        "contracts/**",
        "package.json",
        "patches/**",
        "scripts/**",
        "turbo.json",
        ".bun-version",
    }

    assert on["pull_request"]["branches"] == ["main"]
    assert "merge_group" in on
    assert "paths" not in on["pull_request"]
    assert on["push"]["branches"] == ["main"]
    assert set(on["push"]["paths"]) == expected_paths
    assert (
        document["jobs"]["engine-tests"]["steps"][2]["run"] == "uv run --locked --extra r2 pytest"
    )


def test_db_ci_shards_and_requires_every_suite_and_quality_check() -> None:
    document = yaml.safe_load((REPO_ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8"))
    jobs = document["jobs"]
    offline = jobs["offline-tests-work"]
    quality = jobs["db-quality-work"]
    assert offline["timeout-minutes"] == quality["timeout-minutes"] == 15
    assert offline["steps"][2:] == [
        {
            "name": "Run offline test shard",
            "env": {"DB_TEST_SHARD": "${{ matrix.shard }}"},
            "run": 'uv run python ../../.github/scripts/db_test_shards.py offline "$DB_TEST_SHARD"',
        }
    ]
    assert offline["strategy"] == {"fail-fast": False, "matrix": {"shard": [1, 2, 3]}}
    for name in ("offline-tests-work", "db-quality-work"):
        assert jobs[name]["needs"] == ["classify"]
        assert jobs[name]["if"] == "${{ needs.classify.outputs.run_db == 'true' }}"
        assert "continue-on-error" not in jobs[name]
        assert all("continue-on-error" not in step for step in jobs[name]["steps"])
    assert "strategy" not in quality
    assert [step["run"] for step in quality["steps"] if "run" in step] == [
        "uv run ruff check src tests",
        "uv run mypy",
    ]
    assert "alembic-single-head-work" not in jobs
    assert "real-db-tests-work" not in jobs

    required_job = jobs["required-contexts"]
    assert required_job["if"] == "${{ always() }}"
    assert required_job["strategy"]["fail-fast"] is False
    assert required_job["steps"][-1]["run"] == "node .github/scripts/ci-paths.mjs required"
    assert required_job["steps"][-1]["env"] == {"NEEDS_JSON": "${{ toJSON(needs) }}"}
    assert required_job["needs"] == [
        "classify",
        "offline-tests-work",
        "db-quality-work",
    ]
    assert [entry["context"] for entry in required_job["strategy"]["matrix"]["include"]] == [
        "offline-tests",
        "alembic-single-head",
        "real-db-tests",
    ]


def test_external_action_refs_use_sha_pins_with_major_version_comments() -> None:
    action_files = [
        *sorted((REPO_ROOT / ".github/workflows").glob("*.yml")),
        *sorted((REPO_ROOT / ".github/actions").glob("**/action.yml")),
    ]
    declared_unmapped_refs = {
        source_ref for _, source_ref in DECLARED_UNMAPPED_EXTERNAL_ACTION_REFS
    }
    observed_unmapped: list[tuple[str, str]] = []

    for path in action_files:
        for line in path.read_text(encoding="utf-8").splitlines():
            stripped = line.strip().removeprefix("- ")
            if not stripped.startswith("uses: "):
                continue
            source_ref = stripped.removeprefix("uses: ").split(" # ", 1)[0]
            if source_ref.startswith("./"):
                continue
            if source_ref in declared_unmapped_refs:
                observed_unmapped.append((path.relative_to(REPO_ROOT).as_posix(), source_ref))
                continue
            action = source_ref.rsplit("@", 1)[0]
            assert action in EXPECTED_PINNED_ACTION_LINES, (
                f"{path}: external action ref has no supplied SHA: {source_ref}"
            )
            assert stripped == EXPECTED_PINNED_ACTION_LINES[action]

    assert observed_unmapped == DECLARED_UNMAPPED_EXTERNAL_ACTION_REFS


def test_secret_scan_uses_the_shared_verified_gitleaks_installer() -> None:
    workflow = yaml.safe_load(
        (REPO_ROOT / ".github/workflows/secret-scan.yml").read_text(encoding="utf-8")
    )
    steps = workflow["jobs"]["gitleaks"]["steps"]
    by_name = {step["name"]: step for step in steps}
    install = by_name["Install gitleaks"]

    assert install["env"] == {"GH_TOKEN": "${{ github.token }}"}
    expected_run = "\n".join(
        [
            'installed="$(bash .github/scripts/install-gitleaks.sh '
            '"${RUNNER_TEMP}/transit-gitleaks" "${RUNNER_TEMP}/transit-gitleaks-archive")"',
            'printf \'GITLEAKS_BIN=%s\\n\' "${installed}" >> "${GITHUB_ENV}"',
            '"${installed}" version',
        ]
    )
    assert install["run"].strip() == expected_run
    assert by_name["Cache gitleaks archive"]["with"] == {
        "path": "${{ runner.temp }}/transit-gitleaks-archive",
        "key": "${{ steps.gitleaks-pin.outputs.cache-key }}",
    }
    assert "install-gitleaks.sh --cache-key" in by_name["Resolve gitleaks cache key"]["run"]
    scans = [step for step in steps if "${GITLEAKS_BIN}" in step.get("run", "")]
    assert scans
    for scan in scans:
        assert "steps.install-gitleaks.outcome == 'success'" in scan["if"], scan["name"]


def test_refresh_basemap_verifies_go_pmtiles_archive_before_extraction() -> None:
    workflow = yaml.safe_load(
        (REPO_ROOT / ".github/workflows/refresh-basemap.yml").read_text(encoding="utf-8")
    )
    install = next(
        step
        for step in workflow["jobs"]["refresh-basemap"]["steps"]
        if step["name"] == "Install go-pmtiles"
    )

    assert workflow["env"]["PMTILES_VERSION"] == "1.30.3"
    expected_run = "\n".join(
        [
            (
                'curl -sSfL "https://github.com/protomaps/go-pmtiles/releases/download/'
                'v${PMTILES_VERSION}/go-pmtiles_${PMTILES_VERSION}_Linux_x86_64.tar.gz" '
                "-o /tmp/go-pmtiles.tar.gz"
            ),
            (
                'echo "adda9f979b719416d0c0069f57401a21c32078c46870a94f9bbda95d850f199f'
                '  /tmp/go-pmtiles.tar.gz" | sha256sum -c -'
            ),
            "tar -xzf /tmp/go-pmtiles.tar.gz pmtiles",
            "sudo mv pmtiles /usr/local/bin/",
            "pmtiles version",
        ]
    )
    assert install["run"].strip() == expected_run


def test_refresh_basemap_workflow_uses_generous_provider_extracts() -> None:
    workflow = yaml.safe_load(
        (REPO_ROOT / ".github/workflows/refresh-basemap.yml").read_text(encoding="utf-8")
    )
    from transit_ops.providers.registry import ProviderRegistry

    assert workflow["jobs"]["refresh-basemap"]["env"]["BBOX"] == "${{ matrix.bbox }}"
    registry = ProviderRegistry.from_project_root()
    for provider_id in registry.list_provider_ids():
        public = registry.get_provider(provider_id).public
        if public.max_bounds is None:
            continue
        assert public.basemap_bounds is not None
        pan, extract = public.max_bounds, public.basemap_bounds
        assert (
            extract.min_longitude <= pan.min_longitude
            < pan.max_longitude <= extract.max_longitude
        )
        assert extract.min_latitude <= pan.min_latitude < pan.max_latitude <= extract.max_latitude


def test_refresh_basemap_publishes_only_to_clean_storage() -> None:
    source = (REPO_ROOT / ".github/workflows/refresh-basemap.yml").read_text(encoding="utf-8")
    workflow = yaml.safe_load(source)
    triggers = workflow.get("on", workflow.get(True))
    assert triggers["schedule"]
    assert "copy_current" not in triggers["workflow_dispatch"]["inputs"]
    assert "transit-snapshots" not in source

    job = workflow["jobs"]["refresh-basemap"]
    steps = {step["name"]: step for step in job["steps"] if "name" in step}
    for name in (
        "Install go-pmtiles",
        "Extract provider area from the latest Protomaps daily build",
        "Verify the extract (fail loudly on regress)",
    ):
        assert "if" not in steps[name]

    upload = steps["Upload the clean basemap and verify its readback"]
    assert "if" not in upload
    assert "basemapKey" in upload["run"]
    assert "--bucket transit-clean" in upload["run"]
    assert "aws s3api put-object" in upload["run"]
    assert "aws s3api get-object" in upload["run"]
    assert 'test "$(stat -c%s "${readback}")" = "${SIZE}"' in upload["run"]
    assert 'test "$(sha256sum < "${readback}" | cut -d\' \' -f1)" = "${SHA256}"' in upload["run"]
    for secret in ("TRANSIT1_R2_WRITE_ACCESS_KEY_ID", "TRANSIT1_R2_WRITE_SECRET_ACCESS_KEY"):
        assert secret in str(upload["env"])
        assert yaml.safe_dump(workflow).count(secret) == 1


def test_local_1password_env_files_stay_ignored() -> None:
    result = subprocess.run(
        ["git", "check-ignore", "--quiet", "--no-index", "local.env.1password"],
        cwd=REPO_ROOT,
        check=False,
    )
    assert result.returncode == 0


def test_dead_module_dirs_stay_deleted() -> None:
    assert not (DB_ROOT / "src" / "transit_ops" / "rebuild").exists()
    assert not (DB_ROOT / "infra" / "postgres-public-access").exists()
    for retired in ("db", "gold", "silver", "snapshots"):
        assert not (DB_ROOT / "src" / "transit_ops" / retired).exists()
    assert not (DB_ROOT / "src" / "transit_ops" / "backups.py").exists()
