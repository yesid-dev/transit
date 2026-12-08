"""French declaration text never lets high punctuation start a line."""

from __future__ import annotations

import re
from collections.abc import Iterator
from pathlib import Path

import yaml

DECLARATIONS = Path(__file__).resolve().parents[1] / "config" / "providers"
URL = re.compile(r"https?://\S+")
# A semicolon, colon, question or exclamation mark without a no-break space before it.
BREAKABLE = re.compile("(?<!\u00a0)[;:?!]")


def _french(node: object, path: str = "", under_fr: bool = False) -> Iterator[tuple[str, str]]:
    if isinstance(node, dict):
        for key, value in node.items():
            yield from _french(value, f"{path}.{key}", under_fr or key == "fr")
    elif isinstance(node, list):
        for index, value in enumerate(node):
            yield from _french(value, f"{path}.{index}", under_fr)
    elif under_fr and isinstance(node, str):
        yield path, node


def test_french_declaration_text_keeps_high_punctuation_on_its_line() -> None:
    read = 0
    breakable = []
    for file in sorted(DECLARATIONS.glob("*.yaml")):
        for path, text in _french(yaml.safe_load(file.read_text(encoding="utf-8"))):
            read += 1
            if BREAKABLE.search(URL.sub("", text)):
                breakable.append(f"{file.name}{path}: {text}")
    assert read, "no French declaration text was found"
    assert not breakable, "write \\u00a0 before ; : ? ! in French:\n" + "\n".join(breakable)
