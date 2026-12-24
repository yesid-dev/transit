from importlib import import_module
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from transit_ops.providers.declaration import (
        SITE_LOCALES,
        Declaration,
        DeclarationError,
        Feed,
        Provider,
        Providers,
        load_declaration,
        load_providers,
    )
    from transit_ops.providers.registry import ProviderRegistry

__all__ = [
    "ProviderRegistry",
    "Declaration",
    "load_declaration",
    "load_providers",
    "Providers",
    "Provider",
    "Feed",
    "DeclarationError",
    "SITE_LOCALES",
]


def __dir__() -> list[str]:
    return sorted(set(globals()) | set(__all__))


def __getattr__(name: str) -> object:
    for owner, names in (
        ("registry", "ProviderRegistry"),
        (
            "declaration",
            "SITE_LOCALES Declaration DeclarationError Feed Provider Providers "
            "load_declaration load_providers",
        ),
    ):
        if name in names.split():
            value: object = getattr(import_module(f"{__name__}.{owner}"), name)
            return value
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
