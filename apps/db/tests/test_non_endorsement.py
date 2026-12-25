"""Each city's independence statement names its own organisations, in plain grammar."""

import re
from pathlib import Path

import yaml

DECLARATIONS = Path(__file__).resolve().parents[1] / "config" / "providers"


def _declarations() -> list[dict]:
    return [
        yaml.safe_load(path.read_text(encoding="utf-8"))
        for path in sorted(DECLARATIONS.glob("*.yaml"))
    ]


def _statements() -> list[tuple[str, str, dict[str, str]]]:
    found = []
    for declaration in _declarations():
        statement = (declaration.get("download_licence") or {}).get("non_endorsement")
        if statement:
            found.append((declaration["id"], declaration["labels"]["en"]["operator"], statement))
    return found


def test_no_statement_names_another_citys_agency() -> None:
    statements = _statements()
    assert statements
    operators = {operator for _, operator, _ in statements}
    for city, own, statement in statements:
        for lang, text in statement.items():
            named = [
                other
                for other in operators - {own}
                # An agency whose name holds another's ("X Transit" and "Transit") is its own.
                if other not in own and re.search(rf"(?<![\w-]){re.escape(other)}(?![\w-])", text)
            ]
            assert not named, f"{city} {lang} names {named}: {text}"


def test_every_statement_names_the_product_by_its_public_name() -> None:
    for city, _, statement in _statements():
        for lang, opening in (("en", " is independent of "), ("fr", " est indépendant ")):
            text = statement[lang]
            assert text.startswith(f"transitstats.ca{opening}"), f"{city} {lang}: {text}"
            assert text.endswith(" transitstats.ca."), f"{city} {lang}: {text}"


def test_neither_takes_nor() -> None:
    for city, _, statement in _statements():
        english = statement["en"]
        assert not re.search(r"\bNeither\b[^.]*\bor\b", english), f"{city}: {english}"
