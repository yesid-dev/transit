from __future__ import annotations

from pathlib import Path

from transit_ops.providers.declaration import Declaration, load_declaration
from transit_ops.settings import Settings, get_settings


class ProviderRegistry:
    """The validated declaration: 2 files of a provider config directory, by provider id."""

    def __init__(self, config_dir: Path, settings: Settings | None = None) -> None:
        self.config_dir = config_dir
        self.settings = settings or get_settings()
        self._providers = self._load_declarations()

    @classmethod
    def from_project_root(
        cls,
        project_root: Path | None = None,
        settings: Settings | None = None,
    ) -> ProviderRegistry:
        root = project_root or Path(__file__).resolve().parents[3]
        return cls(root / "config" / "providers", settings=settings)

    def _load_declarations(self) -> dict[str, Declaration]:
        if not self.config_dir.exists():
            raise FileNotFoundError(f"Provider config directory not found: {self.config_dir}")

        declarations: dict[str, Declaration] = {}
        for path in sorted(self.config_dir.glob("*.yaml")):
            declaration = load_declaration(path)
            if declaration.id in declarations:
                raise ValueError(f"Duplicate provider_id found in manifests: {declaration.id}")
            declarations[declaration.id] = declaration
        return declarations

    def list_provider_ids(self) -> list[str]:
        return list(self._providers.keys())

    def list_active_provider_ids(self) -> list[str]:
        return [
            provider_id
            for provider_id, declaration in self._providers.items()
            if declaration.is_active
        ]

    def list_public_provider_ids(self) -> list[str]:
        return [
            provider_id
            for provider_id, declaration in self._providers.items()
            if declaration.is_public
        ]

    def get_provider(self, provider_id: str) -> Declaration:
        try:
            return self._providers[provider_id]
        except KeyError as exc:
            raise KeyError(f"No provider manifest found for provider_id='{provider_id}'.") from exc
