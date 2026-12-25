"""Method catalog entries for operational diagnostic endpoints.

These entries document standalone Record diagnostic endpoints (schedule diff,
fleet supply and blocks) in GET /how-we-measure without registering them under
GET /measure SELECTIONS.
"""

from __future__ import annotations

from typing import Any

from transit_engine.clean_manifest import (
    FEED_POLLS,
    SCHEDULED_STOP_TIMES,
    STOP_EVENTS,
    TRIP_DAYS,
    VEHICLE_POSITIONS,
)
from transit_engine.measures.model import PRODUCT_NAME, VEHICLE_NUMBER_COLUMN, Text

OPERATIONAL_DIAGNOSTICS_ID = "operational_diagnostics"
# The block and vehicle shift download's columns: the method catalogue lists them, and the
# blocks CSV writes them, from this one definition.
BLOCK_SHIFT_CSV_COLUMNS = {
    "block_id": Text("Block", "Bloc"),
    "vehicle_id": Text("Vehicle ID", "Identifiant du véhicule"),
    **VEHICLE_NUMBER_COLUMN,
    "route_id": Text("Line", "Ligne"),
    "direction_id": Text("Direction", "Direction"),
    "trip_id": Text("Trip", "Trajet"),
    "scheduled_start": Text("Scheduled start", "Départ prévu"),
    "scheduled_end": Text("Scheduled end", "Fin prévue"),
    "state": Text("State", "État"),
    "first_delay_seconds": Text("Start delay (s)", "Retard au départ (s)"),
    "last_delay_seconds": Text("End delay (s)", "Retard à la fin (s)"),
    "scheduled_layover_seconds": Text("Scheduled layover (s)", "Battement prévu (s)"),
    "vehicle_swap": Text("Vehicle swap", "Changement de véhicule"),
}
_FAMILY_LABEL = Text("Operational diagnostics", "Diagnostics d’exploitation")
_DIAGNOSTIC_SINCE = "2026-12-04"


def _entry(
    *,
    entry_id: str,
    unit: str,
    unit_text: Text,
    method_version: str,
    tables: tuple[str, ...],
    evidence_fields: list[str],
    csv_columns: dict[str, Text],
    definition: Text,
    counts: Text,
    exclusions: Text,
    limits: Text,
    minimum_coverage: float | None = None,
) -> dict[str, Any]:
    return {
        "id": entry_id,
        "family": OPERATIONAL_DIAGNOSTICS_ID,
        "family_text": {"en": _FAMILY_LABEL.en, "fr": _FAMILY_LABEL.fr},
        "unit": unit,
        "method_version": method_version,
        "since": _DIAGNOSTIC_SINCE,
        "tables": tables,
        "minimum_sample": 0,
        **({"minimum_coverage": minimum_coverage} if minimum_coverage is not None else {}),
        "evidence_fields": evidence_fields,
        "csv_columns": {
            lang: [getattr(label, lang) for label in csv_columns.values()] for lang in ("en", "fr")
        },
        "text": {
            lang: {
                "definition": getattr(definition, lang),
                "unit": getattr(unit_text, lang),
                "counts": getattr(counts, lang),
                "exclusions": getattr(exclusions, lang),
                "limits": getattr(limits, lang),
            }
            for lang in ("en", "fr")
        },
    }


def diagnostic_methods() -> list[dict[str, Any]]:
    return [
        _entry(
            entry_id="schedule_diff",
            unit="trips",
            unit_text=Text("Trips", "Trajets"),
            method_version="schedule-diff-v1",
            tables=(SCHEDULED_STOP_TIMES, TRIP_DAYS),
            evidence_fields=[
                "before_date",
                "after_date",
                "before_schedule_sha256",
                "after_schedule_sha256",
                "same_edition",
                "method_version",
            ],
            csv_columns={
                "route_id": Text("Line", "Ligne"),
                "status": Text("Status", "État"),
                "before_trips": Text("Before trips", "Trajets avant"),
                "after_trips": Text("After trips", "Trajets après"),
                "trips_delta": Text("Trips change", "Écart de trajets"),
                "before_hours": Text("Before hours", "Heures avant"),
                "after_hours": Text("After hours", "Heures après"),
                "hours_delta": Text("Hours change", "Écart d’heures"),
            },
            definition=Text(
                "Compares two dated published timetables to measure added, removed and "
                "changed scheduled trips, hours and departure intervals.",
                "Compare deux horaires publiés datés pour mesurer les trajets prévus "
                "ajoutés, supprimés ou modifiés, les heures de service et les écarts "
                "d’intervalle entre départs.",
            ),
            counts=Text(
                "Every scheduled trip and its first-to-last stop duration in each dated "
                "timetable, grouped by line or by direction, origin stop and scheduled "
                "departure time.",
                "Chaque trajet prévu et sa durée du premier au dernier arrêt dans chaque "
                "horaire daté, regroupés par ligne ou par direction, arrêt d’origine et "
                "heure de départ prévue.",
            ),
            exclusions=Text(
                "Unscheduled added trips from live feeds and days whose archived timetable "
                "is unavailable. Comparisons require the before date to precede the after "
                "date.",
                "Les trajets ajoutés hors horaire issus des flux en direct et les jours "
                "dont l’horaire archivé n’est pas disponible. La comparaison exige que la "
                "date avant précède la date après.",
            ),
            limits=Text(
                "Compares published schedules only, not whether scheduled trips actually "
                "ran. Comparing two dates with different day types (such as a weekday and "
                "a weekend) reflects normal calendar differences as well as timetable "
                "revisions.",
                "Compare uniquement les horaires publiés, sans indiquer si les trajets "
                "prévus ont réellement circulé. Comparer deux dates de types de jour "
                "différents (par exemple un jour de semaine et une fin de semaine) reflète "
                "à la fois le calendrier habituel et les révisions d’horaire.",
            ),
        ),
        _entry(
            entry_id="fleet_supply",
            unit="vehicles",
            unit_text=Text("Vehicles", "Véhicules"),
            method_version="fleet-supply-v1",
            tables=(TRIP_DAYS, SCHEDULED_STOP_TIMES, VEHICLE_POSITIONS, FEED_POLLS),
            minimum_coverage=0.8,
            evidence_fields=[
                "service_date",
                "step_minutes",
                "capture_coverage",
                "distinct_vehicles_in_service",
                "method_version",
            ],
            csv_columns={
                "slot": Text("Time slot", "Plage horaire"),
                "state": Text("State", "État"),
                "scheduled_trips_active": Text(
                    "Mean scheduled trips (live-tracked)", "Moyenne de trajets prévus (suivis)"
                ),
                "scheduled_no_live_data": Text(
                    "Mean scheduled trips (no live data)", "Moyenne de trajets prévus (sans suivi)"
                ),
                "vehicles_in_service": Text(
                    "Mean vehicles in service", "Moyenne de véhicules en service"
                ),
                "vehicles_out_of_service": Text(
                    "Mean vehicles out of service", "Moyenne de véhicules hors service"
                ),
                "supply_gap": Text("Supply gap", "Écart d’offre"),
                "supply_ratio": Text("Supply ratio", "Ratio d’offre"),
                "trips_cancelled_active": Text(
                    "Mean cancelled trips", "Moyenne de trajets annulés"
                ),
                "trips_missing_active": Text("Mean missing trips", "Moyenne de trajets manquants"),
                "capture_coverage": Text("Data received", "Données reçues"),
            },
            definition=Text(
                "Compares the time-weighted mean number of vehicles in service on "
                "scheduled trips against the time-weighted mean number of live-tracked "
                "scheduled trips in each 15-minute or 60-minute slot.",
                "Compare le nombre moyen pondéré dans le temps de véhicules en service sur "
                "des trajets prévus au nombre moyen pondéré de trajets prévus suivis en "
                "direct dans chaque plage de 15 ou 60 minutes.",
            ),
            counts=Text(
                "Merged in-service reporting intervals per tracked vehicle on scheduled "
                "trips, compared with scheduled trip spans on lines with live data. "
                "Vehicles reporting outside any scheduled trip are counted in a separate "
                "out-of-service column.",
                "Les intervalles fusionnés de signalement en service par véhicule suivi sur "
                "des trajets prévus, comparés aux plages des trajets prévus sur les lignes "
                "suivies en direct. Les véhicules qui signalent hors trajet prévu figurent "
                "dans une colonne hors service distincte.",
            ),
            exclusions=Text(
                "Added unscheduled trips, lines without live data (counted in their own "
                "column), and time slots where vehicle positions were received for less than 80% "
                "of the time. Days with no archived positions or unstable vehicle IDs are marked "
                "Not measured or Not tracked.",
                "Les trajets ajoutés hors horaire, les lignes sans données en direct "
                "(comptées dans leur propre colonne) et les plages horaires où les positions ont "
                "été reçues moins de 80\u00a0% du temps. Les jours sans positions archivées ou "
                "sans identifiants de véhicule stables sont marqués Non mesuré ou Non suivi.",
            ),
            limits=Text(
                "Counts vehicles reporting live positions rather than total garage fleet "
                "size, seating capacity or vehicle model. A vehicle whose transmitter stops "
                "reporting appears as missing supply even if it remains on the road.",
                "Compte les véhicules qui transmettent leur position en direct plutôt que "
                "la taille totale du parc au garage, la capacité en places ou le modèle de "
                "véhicule. Un véhicule dont l’émetteur cesse de transmettre apparaît comme "
                "une offre manquante même s’il circule toujours.",
            ),
        ),
        _entry(
            entry_id="blocks",
            unit="trips",
            unit_text=Text("Trips", "Trajets"),
            method_version="blocks-v1",
            tables=(TRIP_DAYS, SCHEDULED_STOP_TIMES, STOP_EVENTS),
            evidence_fields=[
                "service_date",
                "mode",
                "block_ids",
                "vehicle_ids",
                "graph_truncated",
                "method_version",
            ],
            csv_columns=BLOCK_SHIFT_CSV_COLUMNS,
            definition=Text(
                "Traces the consecutive scheduled trips in one published service block or "
                "one vehicle’s daily shift, including scheduled layovers and mid-block "
                "vehicle swaps.",
                "Retrace les trajets prévus consécutifs d’un même bloc de service publié "
                "ou du quart quotidien d’un véhicule, y compris les battements prévus et "
                "les changements de véhicule en cours de bloc.",
            ),
            counts=Text(
                "Every scheduled trip linked to the requested block or vehicle on a closed "
                "service day, expanded through connected blocks and vehicles up to 4 hops "
                "and 24 entities, along with each trip’s first and last observed stop "
                "delays.",
                "Chaque trajet prévu lié au bloc ou au véhicule demandé lors d’un jour de "
                "service clos, étendu aux blocs et véhicules reliés jusqu’à 4 sauts et "
                "24 entités, avec le retard observé au premier et au dernier arrêt de "
                "chaque trajet.",
            ),
            exclusions=Text(
                "Days before block IDs were recorded are marked Not tracked for block "
                "lookups, while dates where the agency published no block IDs are marked "
                "Not published. Vehicle-shift lookups remain available whenever stable "
                "vehicle IDs exist.",
                "Les jours antérieurs à l’enregistrement des identifiants de bloc sont "
                "marqués Non suivi pour les recherches par bloc, tandis que les dates où "
                "la société de transport n’a publié aucun identifiant de bloc sont "
                "marquées Non publié. Les recherches par quart de véhicule restent "
                "accessibles dès que des identifiants stables existent.",
            ),
            limits=Text(
                "Shows vehicle assignments rather than driver shifts, and cannot prove "
                "why a mid-block swap happened. When a service graph exceeds 4 hops, "
                f"24 connected entities or 150 line candidates, {PRODUCT_NAME} flags the view as "
                "truncated instead of dropping swaps silently.",
                "Montre les affectations de véhicules plutôt que les quarts de travail des "
                "conducteurs, et ne peut pas établir la cause d’un changement en cours de "
                "bloc. Quand un graphe dépasse 4 sauts, 24 entités reliées ou 150 choix "
                f"sur une ligne, {PRODUCT_NAME} signale la troncature plutôt que d’omettre des "
                "changements en silence.",
            ),
        ),
        _entry(
            entry_id="missing_data",
            unit="share",
            unit_text=Text("Share", "Part"),
            method_version="missing-data-v2",
            tables=(STOP_EVENTS, TRIP_DAYS, FEED_POLLS),
            minimum_coverage=0.8,
            evidence_fields=[
                "start_date",
                "end_date",
                "min_hour_capture_coverage",
                "partial_day_hours_ratio",
                "days_pending",
                "method_version",
            ],
            csv_columns={
                "service_date": Text("Service date", "Date de service"),
                "week_start": Text("Week starting", "Semaine du"),
                "status": Text("Status", "État"),
                "partial_day": Text("Partial day", "Journée partielle"),
                "covered_hours": Text("Covered hours", "Heures couvertes"),
                "scheduled_hours": Text("Scheduled hours", "Heures prévues"),
                "hours_coverage_share": Text("Hours coverage share", "Part d’heures couvertes"),
                "scheduled_stops": Text("Scheduled stop arrivals", "Passages prévus"),
                "observed_stops": Text("Observed stop arrivals", "Passages observés"),
                "bus_silent_stops": Text(
                    "Vehicle silent stop arrivals", "Passages sans signal de véhicule"
                ),
                "feed_down_stops": Text("Feed down stop arrivals", "Passages sans flux utilisable"),
                "missing_stop_share": Text("Missing stop share", "Part de passages manquants"),
                "bus_silent_stop_share": Text(
                    "Vehicle silent stop share", "Part sans signal de véhicule"
                ),
                "feed_down_stop_share": Text("Feed down stop share", "Part sans flux utilisable"),
            },
            definition=Text(
                "Separates scheduled stop arrivals and trips where a vehicle reported no "
                "usable reading while feeds were up from periods when live feeds were down "
                "or interrupted, alongside daily hours covered and weekly trends.",
                "Distingue les passages aux arrêts et trajets prévus où un véhicule n’a "
                "transmis aucune donnée utilisable alors que les flux fonctionnaient des "
                "périodes où les flux en direct étaient interrompus, avec les heures "
                "couvertes par jour et les tendances hebdomadaires.",
            ),
            counts=Text(
                "Every scheduled stop arrival and trip on live-tracked lines, partitioned "
                "into observed, silent vehicle and feed-down buckets, plus each scheduled "
                "service hour in which live data kept arriving for at least 80% of the time.",
                "Chaque passage aux arrêts et trajet prévu sur les lignes suivies en direct, "
                "réparti entre observé, véhicule silencieux et flux interrompu, ainsi que "
                "chaque heure de service prévue couverte à au moins 80\u00a0% en continu.",
            ),
            exclusions=Text(
                "Added unscheduled trips, agency-cancelled trips and routes without live "
                "data. Days where fewer than 90% of scheduled service hours were covered "
                "are flagged as partial days, and days with under 25% observed stop arrivals "
                "are excluded from multi-day on-time averages.",
                "Les trajets ajoutés hors horaire, les trajets annulés par la société de "
                "transport et les lignes sans données en direct. Les jours couvrant moins "
                "de 90\u00a0% des heures de service prévues sont signalés comme journées "
                "partielles, et les jours sous 25\u00a0% de passages observés sont exclus "
                "des moyennes de ponctualité sur plusieurs jours.",
            ),
            limits=Text(
                "A silent vehicle may still be running without a working transmitter. "
                "Feed-down periods combine upstream agency outages, empty or frozen feeds "
                f"and interruptions in reception at {PRODUCT_NAME}, because historical archives do "
                f"not separate HTTP error codes from downtime at {PRODUCT_NAME}.",
                "Un véhicule silencieux peut tout de même circuler sans émetteur fonctionnel. "
                "Les périodes de flux interrompu regroupent les pannes de la société de "
                "transport, les flux vides ou figés et les interruptions de la réception du côté "
                f"de {PRODUCT_NAME}, car les archives historiques ne séparent pas les erreurs HTTP "
                f"des arrêts de réception de {PRODUCT_NAME}.",
            ),
        ),
        _entry(
            entry_id="gps_integrity",
            unit="share",
            unit_text=Text("Share", "Part"),
            method_version="gps-integrity-v1",
            tables=(VEHICLE_POSITIONS,),
            evidence_fields=[
                "start_date",
                "end_date",
                "max_plausible_speed_kmh",
                "min_jump_metres",
                "days_pending",
                "method_version",
            ],
            csv_columns={
                "service_date": Text("Service date", "Date de service"),
                "week_start": Text("Week starting", "Semaine du"),
                "status": Text("Status", "État"),
                "total_positions": Text("Total positions", "Positions totales"),
                "with_coords": Text("Positions with coordinates", "Positions avec coordonnées"),
                "missing_coords": Text(
                    "Positions without coordinates", "Positions sans coordonnées"
                ),
                "null_island": Text("Null island (0, 0)", "Île nulle (0, 0)"),
                "out_of_bounds": Text("Outside service area", "Hors zone de service"),
                "teleport_jumps": Text("Implausible speed jumps", "Sauts de vitesse impossibles"),
                "flagged_positions": Text("Flagged positions", "Positions signalées"),
                "flagged_share": Text("Flagged share", "Part signalée"),
                "affected_vehicles": Text("Affected vehicles", "Véhicules touchés"),
                "affected_routes": Text("Affected lines", "Lignes touchées"),
            },
            definition=Text(
                "Flags physically impossible vehicle GPS readings published in live feeds: "
                "near (0, 0) null island, outside the provider’s declared service area, or "
                "consecutive readings implying a jump of at least 500 m faster than 130 km/h.",
                "Signale les positions GPS physiquement impossibles publiées dans les flux "
                "en direct\u00a0: près de (0, 0), hors de la zone de service déclarée, ou "
                "deux relevés consécutifs impliquant un saut d’au moins 500\u00a0m à plus "
                "de 130\u00a0km/h.",
            ),
            counts=Text(
                "Every archived vehicle position interval for the selected service dates, "
                "grouped by anomaly type, day, week, distinct affected vehicles and lines.",
                "Chaque intervalle de position de véhicule archivé pour les dates choisies, "
                "regroupé par type d’anomalie, jour, semaine, véhicules et lignes touchés.",
            ),
            exclusions=Text(
                "Positions without coordinates are counted separately rather than as "
                "impossible GPS fixes. Consecutive readings fewer than 5 s apart or more "
                "than 5 min apart are excluded from speed-jump checks.",
                "Les positions sans coordonnées sont comptées à part et non comme des "
                "coordonnées impossibles. Les relevés séparés de moins de 5\u00a0s ou de "
                "plus de 5\u00a0min sont exclus du contrôle des sauts de vitesse.",
            ),
            limits=Text(
                "Flags physically impossible coordinates and jumps in the published feed. "
                "It cannot distinguish hardware faults, multipath reflections, software "
                "bugs or deliberate coordinate manipulation, and does not validate street "
                "alignment inside the service area.",
                "Signale les coordonnées et sauts physiquement impossibles dans le flux "
                "publié. La mesure ne permet pas de distinguer une panne matérielle, une "
                "réflexion GPS, un bogue logiciel ou une modification volontaire, et ne "
                "vérifie pas l’alignement sur la chaussée dans la zone de service.",
            ),
        ),
    ]
