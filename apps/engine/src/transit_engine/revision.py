import sys
from hashlib import sha256
from pathlib import Path

import duckdb
import yaml  # type: ignore[import-untyped]

_LOADER = getattr(yaml, "CSafeLoader", yaml.SafeLoader)


def _counts_for_public_answers(raw: bytes) -> bool:
    """Only a public city's declaration can change a public answer.

    A capturing city's declaration is private and edited often; counting it would rotate every
    kept answer for every public city. A declaration that cannot be read counts, so a broken
    edit never keeps an old revision by accident.
    """
    try:
        data = yaml.load(raw.decode("utf-8"), Loader=_LOADER)
    except (UnicodeDecodeError, yaml.YAMLError):
        return True
    return not isinstance(data, dict) or data.get("stage") == "public"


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
            if public_only and path.suffix == ".yaml" and not _counts_for_public_answers(raw):
                continue
            name = path.relative_to(root).as_posix()
            digest.update(f"{prefix}/{name}\0".encode())
            digest.update(sha256(raw.replace(b"\r\n", b"\n")).digest())
    return digest.hexdigest()[:16]
