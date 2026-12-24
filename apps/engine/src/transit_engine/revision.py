import sys
from hashlib import sha256
from pathlib import Path

import duckdb

from transit_engine.declarations import declaration_counts_for_public_answers


def compute_answer_revision(package: Path, declarations: Path) -> str:
    """Fingerprint the installed engine source, public declarations and query runtime."""
    digest = sha256()
    python_version = f"{sys.version_info.major}.{sys.version_info.minor}"
    digest.update(f"python/{python_version}\0duckdb/{duckdb.__version__}\0".encode())
    groups = {
        "transit_engine": (package, list(package.rglob("*.py")), False),
        "providers": (
            declarations,
            [*declarations.glob("*.yaml"), *declarations.glob("default-city.txt")],
            True,
        ),
    }
    for prefix, (root, files, public_only) in groups.items():
        for path in sorted(files, key=Path.as_posix):
            raw = path.read_bytes()
            if (
                public_only
                and path.suffix == ".yaml"
                and not declaration_counts_for_public_answers(raw)
            ):
                continue
            name = path.relative_to(root).as_posix()
            digest.update(f"{prefix}/{name}\0".encode())
            digest.update(sha256(raw.replace(b"\r\n", b"\n")).digest())
    return digest.hexdigest()[:16]
