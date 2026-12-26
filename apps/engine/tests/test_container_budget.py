"""The backup container's query memory must fit its instance.

Each Engine connection is its own DuckDB database with its own memory limit, so the worst
case is every lane slot busy at once. The Record lane takes ENGINE_CONCURRENCY slots at
ENGINE_QUERY_MEMORY_MIB and the heavy lane ENGINE_HEAVY_CONCURRENCY slots at
ENGINE_HEAVY_QUERY_MEMORY_MIB; the catalogue and quick lanes take one slot each on the
small store; one city catalogue refresh runs outside the lanes at the full limit.
"""

import json
import re
from pathlib import Path

from transit_engine.partials import DEFAULT_PARTIALS_MAX_MIB
from transit_engine.server import Engine
from transit_engine.store import Store

WRANGLER = Path(__file__).resolve().parents[1] / "wrangler.jsonc"
# Instance memory by Cloudflare Containers instance type, in MiB.
INSTANCE_MIB = {
    "lite": 256,
    "basic": 1024,
    "standard-1": 4096,
    "standard-2": 6144,
    "standard-3": 8192,
    "standard-4": 12288,
}
# And its disk in MB. It also holds the image, for which 2,000 MB are plenty.
INSTANCE_DISK_MB = {
    "standard-1": 8000,
    "standard-2": 12000,
    "standard-3": 16000,
    "standard-4": 20000,
}
IMAGE_MB = 2000
# Python, DuckDB allocations outside its buffer limit, and the 64 MiB stretch answer cache.
OVERHEAD_MIB = 512


def test_container_query_memory_fits_its_instance(tmp_path: Path) -> None:
    text = WRANGLER.read_text(encoding="utf-8")
    config = json.loads(re.sub(r"(?m)^\s*//.*$", "", text))
    variables = config["vars"]
    (container,) = config["containers"]
    concurrency = int(variables["ENGINE_CONCURRENCY"])
    query_mib = int(variables["ENGINE_QUERY_MEMORY_MIB"])
    heavy_concurrency = int(variables.get("ENGINE_HEAVY_CONCURRENCY", concurrency))
    heavy_mib = int(variables.get("ENGINE_HEAVY_QUERY_MEMORY_MIB", query_mib))
    partials_mib = int(variables.get("ENGINE_PARTIALS_MAX_MIB", DEFAULT_PARTIALS_MAX_MIB))
    assert partials_mib == 32
    engine = Engine(
        Store(str(tmp_path), memory_mib=query_mib, partials_max_mib=partials_mib),
        concurrency,
        queue_size=0,
        queue_wait_ms=10,
        heavy_concurrency=heavy_concurrency,
        heavy_memory_mib=heavy_mib,
    )
    small_mib = engine.small_store.memory_mib
    lanes = (engine.record, engine.heavy, engine.catalogue, engine.quick)
    assert [lane.concurrency for lane in lanes] == [concurrency, heavy_concurrency, 1, 1]
    assert engine.heavy_store.memory_mib == heavy_mib

    worst_case = (
        concurrency * query_mib
        + heavy_concurrency * heavy_mib
        + 2 * small_mib
        + query_mib
        + partials_mib
        + OVERHEAD_MIB
    )
    assert worst_case <= INSTANCE_MIB[container["instance_type"]]
    # Each busy connection may also spill to the disk, those of the small lanes too.
    connections = concurrency + heavy_concurrency + 2 + 1
    spill_mb = connections * int(variables["ENGINE_MAX_TEMP_MIB"]) * 1.048576
    assert spill_mb + IMAGE_MB <= INSTANCE_DISK_MB[container["instance_type"]]
    # A folder that is there already: DuckDB deletes one that it had to create.
    assert variables["ENGINE_TEMP_DIR"] == "/tmp"
