"""The backup container's query memory must fit its instance.

Each Engine connection is its own DuckDB database with its own memory limit, so the worst
case is every lane slot busy at once. Record and heavy lanes take ENGINE_CONCURRENCY slots
each at ENGINE_QUERY_MEMORY_MIB; the catalogue and quick lanes take one slot each on the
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
# Python, DuckDB allocations outside its buffer limit, and the 64 MiB stretch answer cache.
OVERHEAD_MIB = 512


def test_container_query_memory_fits_its_instance(tmp_path: Path) -> None:
    text = WRANGLER.read_text(encoding="utf-8")
    config = json.loads(re.sub(r"(?m)^\s*//.*$", "", text))
    variables = config["vars"]
    (container,) = config["containers"]
    concurrency = int(variables["ENGINE_CONCURRENCY"])
    query_mib = int(variables["ENGINE_QUERY_MEMORY_MIB"])
    partials_mib = int(variables.get("ENGINE_PARTIALS_MAX_MIB", DEFAULT_PARTIALS_MAX_MIB))
    assert partials_mib == 32
    engine = Engine(
        Store(str(tmp_path), memory_mib=query_mib, partials_max_mib=partials_mib),
        concurrency,
        queue_size=0,
        queue_wait_ms=10,
    )
    small_mib = engine.small_store.memory_mib
    lanes = (engine.record, engine.heavy, engine.catalogue, engine.quick)
    assert len({id(lane) for lane in lanes}) == 4

    worst_case = (
        2 * concurrency * query_mib + 2 * small_mib + query_mib + partials_mib + OVERHEAD_MIB
    )
    assert worst_case <= INSTANCE_MIB[container["instance_type"]]
