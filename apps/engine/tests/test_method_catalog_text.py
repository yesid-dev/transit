"""Regression guards for public method registry text in English and Québec French."""

from __future__ import annotations

import re

from transit_engine import measures, ranking, schedule
from transit_engine.measures.model import PRODUCT_NAME
from transit_engine.measures.registry import FAMILIES


def _all_catalog_prose(lang: str) -> list[tuple[str, str]]:
    items: list[tuple[str, str]] = []
    for entry in measures.methods():
        label = entry["id"]
        items.append((f"{label}.family_text", entry["family_text"][lang]))
        for field, value in entry["text"][lang].items():
            if field != "unit":
                items.append((f"{label}.{field}", value))
    return items


def test_catalog_has_no_internal_versions_or_jargon_in_en_and_fr() -> None:
    banned = (
        re.compile(r"\b(?:cleaning|nettoyage)\s+v\d+\b", re.IGNORECASE),
        re.compile(r"\bfrom\s+v\d+\b|\bversion\s+v?\d+\b", re.IGNORECASE),
        re.compile(r"\b(?:engine|moteur)\b", re.IGNORECASE),
        re.compile(r"\b(?:snapshot|instantané)s?\b", re.IGNORECASE),
        re.compile(r"/v1\b"),
        re.compile(r"\b(?:spine|silver)\b", re.IGNORECASE),
        re.compile(r"\bNULL\b"),
        re.compile(r"\bslice-[\w.-]+", re.IGNORECASE),
        re.compile(r"\bclean tables\b|\btables nettoyées\b", re.IGNORECASE),
        re.compile(r"\b(?:seconds|secondes)\b", re.IGNORECASE),
    )
    for lang in ("en", "fr"):
        for location, text in _all_catalog_prose(lang):
            for pattern in banned:
                assert not pattern.search(text), (
                    f"{lang} {location} matched {pattern.pattern}: {text}"
                )


def test_catalog_names_the_product_by_its_public_name() -> None:
    prose = [item for lang in ("en", "fr") for item in _all_catalog_prose(lang)]
    # The catalog leaves out a family's limits when each of its measures has its own.
    prose += [(f"{family.id} family limits", text) for family in FAMILIES for text in family.limits]
    assert any(PRODUCT_NAME in text for _, text in prose)
    # The web app would join such a sentence to the one before it, also across quotes and brackets.
    later_sentence = re.compile(rf"[.!?][^\w,;:]+{re.escape(PRODUCT_NAME)}")
    for location, text in prose:
        assert not re.search(r"\bTransit\b", text), f"{location} has the old name: {text}"
        assert not later_sentence.search(text), f"{location} starts a sentence with it: {text}"


def test_catalog_definitions_are_full_sentences_and_limits_match_their_label() -> None:
    for entry in measures.methods():
        for lang in ("en", "fr"):
            definition = entry["text"][lang]["definition"]
            sentences = [
                part.strip() for part in re.split(r"(?<=[.!?])\s+", definition) if part.strip()
            ]
            assert sentences, f"{entry['id']} missing {lang} definition"
            for sentence in sentences:
                assert len(sentence.split()) >= 4, (
                    f"{entry['id']} {lang} has stub sentence: {sentence!r}"
                )
            limits = entry["text"][lang]["limits"]
            assert not limits.startswith("The answer covers measured days only.")
            assert not limits.startswith("A trip that ran had at least one confirmed stop.")
            assert not limits.startswith("Le résultat porte seulement sur les jours mesurés.")
            assert not limits.startswith("Un trajet effectué a au moins un arrêt confirmé.")


def test_method_release_date_applies_to_the_whole_record() -> None:
    by_id = {entry["id"]: entry for entry in measures.methods()}
    for name, field in (("on_time", "counts"), ("prediction_error", "limits")):
        copy = by_id[name]["text"]
        assert (
            "The whole record was recomputed with this method on 22 November 2026."
            in copy["en"][field]
        )
        assert (
            "Tout le bilan a été recalculé avec cette méthode le 22 novembre 2026."
            in copy["fr"][field]
        )
    for lang, phrase in (("en", "60 minutes apart"), ("fr", "espacés d’au moins 60 minutes")):
        assert phrase in by_id["bunching"]["text"][lang]["counts"]


def test_catalog_quebec_french_meaning_terminology_and_typography() -> None:
    by_id = {entry["id"]: entry for entry in measures.methods()}
    punctuality_counts = by_id["on_time"]["text"]
    assert (
        "each share is out of the stops with a measured delay."
        in punctuality_counts["en"]["counts"]
    )
    assert (
        "chaque part se calcule sur les arrêts dont le retard a été mesuré."
        in punctuality_counts["fr"]["counts"]
    )
    assert "qui se chevauchent" in by_id["alerts"]["text"]["fr"]["counts"]
    assert "périodes communes" not in by_id["alerts"]["text"]["fr"]["counts"]
    pred = by_id["prediction_error"]["text"]["fr"]
    assert "faites 40 minutes ou plus à l’avance" in pred["limits"]
    assert "prévision moins observation" in pred["definition"]
    assert "30 passages enregistrés" in pred["limits"]
    gaps_rate = by_id["vehicle_reporting_gaps_per_100_hours"]["text"]
    assert "exceeds 5 minutes and three" in gaps_rate["en"]["definition"]
    assert "dépasse 5 minutes et trois fois" in gaps_rate["fr"]["definition"]
    assert "2 vehicle-hours" in gaps_rate["en"]["limits"]
    assert "2 heures-véhicules" in gaps_rate["fr"]["limits"]
    assert by_id["crowding_empty"]["family_text"]["fr"] == "Occupation des véhicules"
    assert "Retard minimal (s)" in by_id["delay_distribution"]["csv_columns"]["fr"]
    assert "Retard maximal (s)" in by_id["delay_distribution"]["csv_columns"]["fr"]
    assert "passages aux arrêts" in ranking._RANGE_NOTES["wilson_95"].fr
    assert "95\u00a0%" in ranking._RANGE_NOTES["wilson_95"].fr
    assert "historique des avis" in ranking._RANGE_NOTES["recorded_alert_hours"].fr
    assert schedule.periods_text("fr").startswith("nuit (0\u00a0h à 5\u00a0h)")


def test_catalog_names_recorded_arrivals_live_coverage_and_waits() -> None:
    by_id = {entry["id"]: entry for entry in measures.methods()}
    for lang, arrivals, live, wait in (
        ("en", "recorded stop arrivals", "live feed", "How much longer riders wait"),
        ("fr", "passages enregistrés", "données en direct", "Combien de temps de plus on attend"),
    ):
        assert arrivals in by_id["prediction_error"]["text"][lang]["counts"]
        assert arrivals in by_id["delay_distribution"]["text"][lang]["definition"]
        assert live in by_id["live_trip_coverage"]["text"][lang]["definition"]
        assert by_id["excess_wait_time"]["text"][lang]["definition"].startswith(wait)

    banned_fr = (
        re.compile(r"\b(?:alerte|alertes)\b", re.IGNORECASE),
        re.compile(r"\bachalandage\b", re.IGNORECASE),
        re.compile(r"\bpercentiles?\b", re.IGNORECASE),
        re.compile(r"\bexploitant\b", re.IGNORECASE),
        re.compile(r"\bagence\b", re.IGNORECASE),
        re.compile(r"ne contribuent aucune", re.IGNORECASE),
        re.compile(r"plus au plus", re.IGNORECASE),
        re.compile(r"délai source", re.IGNORECASE),
        re.compile(r"Véhicule-secondes", re.IGNORECASE),
        re.compile(r"événements observés à l’arrêt", re.IGNORECASE),
        re.compile(r"jours de capture", re.IGNORECASE),
        re.compile(r"\d%"),
        re.compile(r"\d %"),
        re.compile(r" :"),
    )
    for location, text in _all_catalog_prose("fr"):
        for pattern in banned_fr:
            assert not pattern.search(text), f"fr {location} matched {pattern.pattern}: {text}"
    for entry in measures.methods():
        for column in entry["csv_columns"]["fr"]:
            assert not re.search(r"\b(?:alerte|alertes|achalandage)\b", column, re.IGNORECASE), (
                f"fr csv column in {entry['id']}: {column}"
            )
            assert "Véhicule-secondes" not in column


def test_catalog_includes_operational_diagnostics() -> None:
    by_id = {entry["id"]: entry for entry in measures.methods()}
    expected = {
        "schedule_diff": "schedule-diff-v1",
        "fleet_supply": "fleet-supply-v1",
        "blocks": "blocks-v1",
    }
    for entry_id, version in expected.items():
        assert entry_id in by_id, f"Missing {entry_id} from /how-we-measure"
        entry = by_id[entry_id]
        assert entry["family"] == "operational_diagnostics"
        assert entry["method_version"] == version
        assert entry["csv_columns"]["en"]
        assert entry["csv_columns"]["fr"]
        assert len(entry["csv_columns"]["en"]) == len(entry["csv_columns"]["fr"])


def _every_string(value: object) -> list[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [text for item in value.values() for text in _every_string(item)]
    if isinstance(value, (list, tuple)):
        return [text for item in value for text in _every_string(item)]
    return []


def test_catalog_column_names_and_prose_say_vehicle_in_plain_words() -> None:
    banned = re.compile(r"\bbus(?:es)?\b|\bcanonical\b|\bcanonique\b|\bcaptur", re.IGNORECASE)
    for entry in measures.methods():
        columns = entry.get("csv_columns", {})
        prose = [entry["text"], entry["family_text"], columns]
        for text in _every_string(prose):
            assert not banned.search(text), f"{entry['id']}: {text}"


def test_catalog_french_keeps_a_semicolon_on_its_line() -> None:
    loose = re.compile(r"(?<![\u00a0\u202f]);(?=\s|$)")
    for entry in measures.methods():
        columns = entry.get("csv_columns", {})
        french = [entry["text"]["fr"], entry["family_text"]["fr"], columns.get("fr", [])]
        for text in _every_string(french):
            assert not loose.search(text), f"{entry['id']}: {text}"
