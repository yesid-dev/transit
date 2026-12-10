from __future__ import annotations

from pathlib import Path

import yaml

REPO_ROOT = Path(__file__).resolve().parents[3]
WORKFLOWS = REPO_ROOT / ".github" / "workflows"


def _load(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding="utf-8"))


def test_every_alert_channel_caller_has_issue_write_and_workflow_token() -> None:
    entrypoints = ("alert-issue.sh", "site-probe.mjs")
    callers = set()
    for path in WORKFLOWS.glob("*.yml"):
        doc = _load(path)
        for job in doc.get("jobs", {}).values():
            for step in job.get("steps", []):
                if not any(name in step.get("run", "") for name in entrypoints):
                    continue
                callers.add(path.name)
                permissions = job.get("permissions", doc.get("permissions", {}))
                assert permissions.get("issues") == "write", path.name
                env = {**doc.get("env", {}), **job.get("env", {}), **step.get("env", {})}
                assert env.get("GH_TOKEN") == "${{ github.token }}", path.name
                assert env.get("GH_REPO") == "${{ github.repository }}", path.name
    assert callers == {
        "site-probe.yml",
        "raw-capture-freshness.yml",
    }


def test_raw_capture_uses_the_private_clean_day_read_credentials() -> None:
    workflow = _load(WORKFLOWS / "raw-capture-freshness.yml")
    capture = next(s for s in workflow["jobs"]["probe"]["steps"] if s.get("id") == "capture")
    clean = _load(WORKFLOWS / "clean-days.yml")
    steps = clean["jobs"]["clean"]["steps"]
    source = next(s["env"] for s in steps if s["name"] == "Build and publish clean days")
    assert capture["env"]["BRONZE_S3_ACCESS_KEY"] == source["CLEAN_SOURCE_S3_ACCESS_KEY_ID"]
    assert capture["env"]["BRONZE_S3_SECRET_KEY"] == source["CLEAN_SOURCE_S3_SECRET_ACCESS_KEY"]
    assert capture["env"]["BRONZE_S3_ENDPOINT"] == source["CLEAN_SOURCE_S3_ENDPOINT"]


def test_raw_capture_workflow_probes_the_vm_origin_and_the_agency_digest() -> None:
    workflow = _load(WORKFLOWS / "raw-capture-freshness.yml")
    steps = {step["name"]: step for step in workflow["jobs"]["probe"]["steps"]}
    capture = steps["Check raw capture freshness"]
    assert '--digest "$RUNNER_TEMP/feed-outage-digest.json"' in capture["run"]
    digest = steps["Report agency feed outages"]["run"]
    assert "--cooldown-seconds 86400 fire feed-outage-digest" in digest
    assert "resolve feed-outage-digest" in digest
    vm = steps["Probe VM host health"]
    # The origin, not the Cloudflare front, so the fallback Container never answers for the VM.
    assert vm["env"] == {
        "ENGINE_ORIGIN": "${{ vars.TRANSIT1_ENGINE_ORIGIN }}",
        "ENGINE_ACCESS_TOKEN": "${{ secrets.TRANSIT1_ENGINE_ACCESS_TOKEN }}",
    }
    assert "transit_ops.vm_health_probe" in vm["run"]
    report = steps["Report VM host health"]
    assert "steps.vm.outcome == 'success'" in report["if"]
    assert '--cooldown-seconds "$(jq -r \'.cooldown_seconds\'' in report["run"]
