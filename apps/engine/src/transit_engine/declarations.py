"""The engine's one reader of declaration: 2 provider files.

The engine stays independent of the capture package, so it reads the same YAML files
itself: parsed once per file version, handed out as private copies, and looked up
through the few questions the engine asks of a declaration.
"""

import copy
import os
import threading
from collections import OrderedDict
from functools import cache
from pathlib import Path
from stat import S_ISREG
from typing import Any
from zoneinfo import ZoneInfo

import yaml  # type: ignore[import-untyped]

from transit_engine.store import CITY

_MAX_DECLARATION_CACHE = 256
_DECLARATION_CACHE: OrderedDict[tuple[str, int, int], dict[str, object]] = OrderedDict()
_DECLARATION_LOCK = threading.Lock()


class UnknownCity(ValueError):
    """The city has no active public declaration."""


def provider_directory() -> Path:
    path = Path(
        os.environ.get("ENGINE_PROVIDER_DECLARATIONS")
        or Path(__file__).resolve().parents[3] / "db" / "config" / "providers"
    )
    return _resolve_declarations(path)


@cache
def _resolve_declarations(path: Path) -> Path:
    # Keep a running engine on its own declarations when the VM activates a release.
    return path.resolve()


def provider_declaration(provider: str) -> dict[str, object]:
    """A private copy of one provider's declaration, or {} when it has none.

    Parsed documents are cached by file path, modification time and size, so an
    edited file is read again at once.
    """
    declaration = provider_directory() / f"{provider}.yaml"
    try:
        info = declaration.stat()
    except OSError:
        return {}
    if not S_ISREG(info.st_mode):
        return {}
    path_key = declaration.as_posix()
    stat_key = (path_key, info.st_mtime_ns, info.st_size)
    with _DECLARATION_LOCK:
        cached = _DECLARATION_CACHE.get(stat_key)
        if cached is not None:
            _DECLARATION_CACHE.move_to_end(stat_key)
            return copy.deepcopy(cached)
    try:
        with declaration.open("rb") as handle:
            opened_info = os.fstat(handle.fileno())
            if not S_ISREG(opened_info.st_mode):
                return {}
            raw = handle.read()
    except OSError:
        return {}
    loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    data = yaml.load(raw.decode("utf-8"), Loader=loader)
    parsed: dict[str, object] = data if isinstance(data, dict) else {}
    opened_key = (path_key, opened_info.st_mtime_ns, len(raw))
    with _DECLARATION_LOCK:
        _DECLARATION_CACHE[opened_key] = parsed
        _DECLARATION_CACHE.move_to_end(opened_key)
        while len(_DECLARATION_CACHE) > _MAX_DECLARATION_CACHE:
            _DECLARATION_CACHE.popitem(last=False)
    return copy.deepcopy(parsed)


def public_declaration(city: str) -> tuple[dict[str, Any], dict[str, Any]]:
    """A public city's declaration and its overrides block; UnknownCity otherwise."""
    declaration = provider_declaration(city) if CITY.fullmatch(city) else {}
    if declaration.get("stage") == "public":
        overrides = declaration.get("overrides")
        return declaration, overrides if isinstance(overrides, dict) else {}
    raise UnknownCity("unknown city")


def service_zone(declaration: dict[str, Any]) -> ZoneInfo:
    zone = declaration.get("timezone")
    if not isinstance(zone, str):
        raise RuntimeError("missing service timezone")
    return ZoneInfo(zone)


def declared_feeds(declaration: dict[str, Any]) -> list[dict[str, Any]]:
    """The declared feed entries, skipping anything that is not a mapping."""
    feeds = declaration.get("feeds") or ()
    return [feed for feed in feeds if isinstance(feed, dict)]


def declaration_counts_for_public_answers(raw: bytes) -> bool:
    """Whether raw declaration bytes can change a public answer.

    A capturing city's declaration is private and edited often; counting it would rotate every
    kept answer for every public city. Bytes that cannot be parsed still count, so a broken
    edit never keeps an old revision by accident.
    """
    loader = getattr(yaml, "CSafeLoader", yaml.SafeLoader)
    try:
        data = yaml.load(raw.decode("utf-8"), Loader=loader)
    except (UnicodeDecodeError, yaml.YAMLError):
        return True
    return not isinstance(data, dict) or data.get("stage") == "public"


def declared_families(declaration: dict[str, Any]) -> frozenset[str]:
    """The feed families a declaration lists, such as schedule or vehicle_positions."""
    families = (feed.get("family") for feed in declared_feeds(declaration))
    return frozenset(family for family in families if isinstance(family, str))
