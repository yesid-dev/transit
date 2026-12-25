"""Service alerts family: distinct notices, alert IDs, versions and active alert hours."""

from __future__ import annotations

from typing import Any

import duckdb

from transit_engine.clean_manifest import ALERTS, TRIP_DAYS
from transit_engine.measures.model import (
    ALERT_COUNTS_ID,
    ALERT_ENTITY_GROUPS,
    PRODUCT_NAME,
    US_PER_HOUR,
    AlertSpan,
    Batch,
    EntityKey,
    EntityKind,
    Family,
    Measure,
    Question,
    Text,
    canonical_alert_spans,
)
from transit_engine.measures.window import ReadWindow
from transit_engine.notice_reissues import (
    NoticeVariant,
    distinct_notices,
    notice_text,
    translation_reissues,
)
from transit_engine.series import (
    HOUR_GROUPS,
    LOCAL_HOUR_BUCKET,
    local_epoch_us_sql,
    local_hour_sql,
    local_offset_periods,
)
from transit_engine.store import has_route_type, table_scan


def alert_rows(
    conn: duckdb.DuckDBPyConnection,
    family: Family,
    paths: dict[str, list[str]],
    question: Question,
    version: str,
    group: EntityKind | None,
) -> dict[EntityKey, Batch]:
    alert_paths = [path for path in paths[ALERTS] if path]
    if not alert_paths:
        return {(): Batch()} if group is None and question.group is None else {}
    if question.route_type is not None and not has_route_type(version):
        return {(): Batch()} if group is None and question.group is None else {}
    filters = []
    arguments: list[object] = []
    mode_cte = ""
    mode_params: list[object] = []
    entity_filter = ""
    for cut, value in question.cuts().items():
        if cut == "route_type":
            mode_scan = table_scan(
                paths[TRIP_DAYS],
                city=question.city,
                version=version,
                start=question.start,
                end=question.end,
            )
            mode_cte = f"""mode_routes AS (
            SELECT DISTINCT route_id
            {mode_scan.from_where}
                AND route_id IS NOT NULL AND route_type = ?
        ), """
            mode_params = [*mode_scan.params, value]
            filters.append(
                "EXISTS (SELECT 1 FROM unnest(route_ids) r(route_id) "
                "SEMI JOIN mode_routes USING (route_id))"
            )
            if group == "line" or question.group == "line":
                entity_filter = "AND entity IN (SELECT route_id FROM mode_routes)"
            continue
        filters.append(
            {
                "line": "list_contains(route_ids, ?)",
                "stop": "list_contains(stop_ids, ?)",
                "effect": "effect = ?",
                "cause": "cause = ?",
            }[cut]
        )
        arguments.append(value)
    group_sql = {
        None: "NULL::VARCHAR",
        "line": "unnest(route_ids)",
        "stop": "unnest(stop_ids)",
        "stop_id": "unnest(stop_ids)",
        "effect": "effect",
        "cause": "cause",
    }[question.group if question.group in ALERT_ENTITY_GROUPS else group]
    projection = "entity, source, alert_id, version, epoch_us(starts), epoch_us(ends)"
    notice_columns = (
        ", route_ids, stop_ids, effect, cause, published_periods, "
        "header_en, header_fr, description_en, description_fr"
    )
    segments = ""
    temporal = question.group is not None and question.group not in ALERT_ENTITY_GROUPS
    if temporal:
        if question.group in HOUR_GROUPS:
            periods = local_offset_periods(conn, question.start, question.end)
            local_us = local_epoch_us_sql(
                conn, "bucket", question.start, question.end, periods=periods
            )
            local_day = f"make_timestamp({local_us})::DATE"
            local_hour = local_hour_sql(
                conn, "bucket", question.start, question.end, periods=periods
            )
            bucket_start = "bucket"
            bucket_end = "bucket + INTERVAL '1 hour'"
            bucket = LOCAL_HOUR_BUCKET.format("starts")
            series = f"""
                generate_series({bucket}, ends, INTERVAL '1 hour')
            """
            key_sql = f"row({local_day}::VARCHAR, {local_hour})"
        else:
            bucket_start = "timezone(getvariable('service_timezone'), bucket)"
            bucket_end = "timezone(getvariable('service_timezone'), bucket + INTERVAL '1 day')"
            series = """
                generate_series(
                    date_trunc('day', timezone(getvariable('service_timezone'), starts)),
                    timezone(getvariable('service_timezone'), ends), INTERVAL '1 day')
            """
            key_sql = "row(bucket::DATE::VARCHAR)"
        projection = f"""
            {key_sql}, source, alert_id, version,
            epoch_us(greatest(starts, {bucket_start})),
            epoch_us(least(ends, {bucket_end}))
        """
        segments = f"""
            CROSS JOIN LATERAL {series} AS buckets(bucket)
            WHERE {bucket_start} < ends OR (starts = ends AND starts >= {bucket_start})
        """
    alert_scan = table_scan(alert_paths, city=question.city, version=version)
    rows = conn.execute(
        f"""
        WITH {mode_cte}bounds AS (
            SELECT timezone(getvariable('service_timezone'), ?::DATE::TIMESTAMP) AS window_start,
                timezone(getvariable('service_timezone'), (?::DATE + 1)::TIMESTAMP) AS window_end
        ), periods AS (
            SELECT source, alert_id, version, first_seen_at_utc, last_seen_at_utc,
                route_ids, stop_ids, effect, cause, header_en, header_fr,
                description_en, description_fr,
                CASE WHEN list_count(list_transform(active_periods, lambda p: p.start_utc)) > 0
                    THEN to_json(active_periods) END AS published_periods,
                unnest(CASE WHEN len(active_periods) = 0
                    THEN [{{'start_utc': NULL, 'end_utc': NULL}}]
                    ELSE active_periods END) AS period
            {alert_scan.from_where} AND ({" AND ".join(filters) or "true"})
        ), clipped AS (
            SELECT {group_sql} AS entity, source, alert_id, version,
                greatest(coalesce(period.start_utc, first_seen_at_utc), window_start) AS starts,
                least(coalesce(period.end_utc, last_seen_at_utc), window_end) AS ends,
                period.start_utc IS NULL AND period.end_utc IS NULL AS observed_only,
                first_seen_at_utc, last_seen_at_utc, window_end{notice_columns}
            FROM periods CROSS JOIN bounds
        ), valid AS (
            SELECT DISTINCT entity, source, alert_id, version, starts, ends{notice_columns}
            FROM clipped
            WHERE (starts < ends OR (observed_only AND first_seen_at_utc = last_seen_at_utc
                AND starts = first_seen_at_utc AND starts < window_end AND starts = ends))
                {entity_filter}
        )
        SELECT DISTINCT {projection}{notice_columns} FROM valid {segments}
        """,
        [
            *mode_params, question.start, question.end, *alert_scan.params,
            *arguments,
        ],
    ).fetchall()
    result: dict[EntityKey, Batch] = {}
    for entity, source, alert_id, revision, start, end, *notice in rows:
        key = tuple(entity) if temporal else (entity,) if group or question.group else ()
        batch = result.setdefault(key, Batch())
        span = AlertSpan(source, alert_id, revision, start, end)
        batch.alert_spans.add(span)
        (
            routes, stops, effect, cause, periods, header_en, header_fr,
            description_en, description_fr,
        ) = notice
        batch.alert_wording.setdefault(
            span.publication, (header_en, description_en, header_fr, description_fr)
        )
        if periods and span.publication not in batch.alert_variants:
            batch.alert_variants[span.publication] = NoticeVariant(
                (tuple(routes), tuple(stops), periods, effect, cause),
                notice_text(header_en, description_en),
                notice_text(header_fr, description_fr),
            )
        if question.alert_details:
            batch.alert_messages[span.publication] = {
                "source": source,
                "id": alert_id,
                "version": revision,
                "routes": routes,
                "stops": stops,
                "header": {"en": header_en, "fr": header_fr},
                "description": {"en": description_en, "fr": description_fr},
            }
    return result


def alert_duration(spans: set[AlertSpan]) -> int:
    end = 0
    prior: tuple[str, str] | None = None
    total = 0
    for span in sorted(spans, key=lambda item: (item.source, item.alert_id, item.start)):
        key = (span.source, span.alert_id)
        if key != prior or span.start >= end:
            total += span.end - span.start
            end = span.end
        elif span.end > end:
            total += span.end - end
            end = span.end
        prior = key
    return total


def alert_answer(
    _family: Family,
    selected: tuple[Measure, ...],
    totals: Batch,
    window: ReadWindow,
    *,
    hour: int | None = None,
    hour_range: tuple[int, int] | None = None,
) -> tuple[str, dict[str, float | None], dict[str, Any], dict[str, int]]:
    spans = canonical_alert_spans(totals.alert_spans, translation_reissues(totals.alert_variants))
    state = "measured"
    if (window.not_tracked and not window.measured) or (
        totals.counts["schedule_not_tracked"]
        and not totals.counts["schedule_tracked"]
        and not spans
    ):
        state = "not_tracked"
    elif not window.measured:
        state = "not_measured"
    alert_count = len({(span.source, span.alert_id) for span in spans})
    version_count = len({span.publication for span in totals.alert_spans})
    duration = alert_duration(spans)
    counts = {
        "notices": distinct_notices(
            ((span.publication, span.start, span.end) for span in spans), totals.alert_wording
        ),
        "alerts": alert_count,
        "alert_versions": version_count,
        "active_spans": len(spans),
        "alert_seconds": duration / 1_000_000,
    }
    metrics = {**counts, "alert_hours": duration / US_PER_HOUR}
    measured = state == "measured"
    values = {m.id: metrics[m.id] if measured else None for m in selected}
    return (
        state,
        values,
        {
            "counts": {key: value if measured else None for key, value in counts.items()},
            "excluded": {},
        },
        dict.fromkeys(values, alert_count),
    )


ALERT_COUNTS = Family(
    id=ALERT_COUNTS_ID,
    label=Text("Service alerts", "Avis de service"),
    method_version="alert-counts-v2",
    since="2026-11-22",
    tables=(ALERTS,),
    minimum_sample=0,
    query=alert_rows,
    evaluator=alert_answer,
    columns={
        "notices": Text("Distinct notices", "Avis distincts"),
        "alerts": Text("Distinct alert IDs", "Identifiants d’avis distincts"),
        "alert_versions": Text("Distinct alert versions", "Versions d’avis distinctes"),
        "active_spans": Text("Distinct active spans", "Périodes actives distinctes"),
        "alert_seconds": Text("Alert-seconds", "Secondes d’avis"),
    },
    evidence_columns={
        "days_not_tracked": Text("Days not tracked", "Jours sans suivi"),
        "days_alerts_tracked": Text("Days with alert tracking", "Jours avec suivi des avis"),
    },
    counts=Text(
        "A notice is one wording, in both languages, in effect over the same periods. When "
        "the agency publishes the same notice several times, once for each line or stop it "
        "affects, it counts as one notice that names all of them. A notice without readable "
        "wording counts on its own. A notice and its bilingual reissue count as one when they "
        "share the message in one language, the same published periods with a known start, "
        "and the same lines, stops, cause and effect. If the source supplies an ID, it must "
        "match. Each published version counts in the versions total. For each notice, "
        "overlapping periods are merged, clipped to the requested local dates, then added up.",
        "Un avis, c’est un même texte, dans les deux langues, en vigueur aux mêmes périodes. "
        "Quand la société de transport publie le même avis plusieurs fois, une fois par ligne "
        "ou par arrêt touché, il compte pour un seul avis qui les nomme tous. Un avis sans "
        "texte lisible compte à part. Un avis et sa réémission bilingue comptent pour un seul "
        "avis s’ils ont le même texte dans une langue, les mêmes périodes publiées avec un "
        "début connu, ainsi que les mêmes lignes, arrêts, cause et effet. Si la source "
        "fournit un identifiant, il doit être le même. Chaque version publiée compte dans le "
        "total des versions. Pour "
        "chaque avis, les périodes qui se chevauchent sont fusionnées, limitées aux dates "
        "locales demandées, puis additionnées.",
    ),
    exclusions=Text(
        "Line and stop views include only alerts tagged with that line or stop by the agency; "
        "untagged alerts stay in the network total. Effect and cause use the agency’s published "
        "labels. Zero means no matching alert appeared in the tracked record; networks for which "
        f"{PRODUCT_NAME} has no record of alerts are marked not tracked.",
        "Les vues par ligne et par arrêt retiennent uniquement les avis rattachés à cette ligne "
        "ou à cet arrêt par la société de transport\u00a0; les autres restent dans le total du "
        "réseau. L’effet et la cause reprennent les libellés publiés par la société de "
        "transport. Zéro indique qu’aucun avis correspondant n’a été enregistré\u00a0; un réseau "
        f"pour lequel {PRODUCT_NAME} n’a aucune archive des avis est indiqué comme non suivi.",
    ),
    limits=Text(
        "It cannot tell whether a disruption actually occurred on the street or how many riders "
        "it affected, only what notices were published. Published start and end times can "
        "extend beyond the days an alert was received. A missing bound falls back to the first or "
        "last sighting of that version on the day it was received, and archive gaps can miss other "
        "notices.",
        "Elle ne dit pas si une perturbation a réellement eu lieu sur le terrain ni combien "
        "d’usagers ont été touchés, seulement quels avis ont été publiés. Les bornes publiées "
        "peuvent dépasser les jours de réception de l’avis. Une borne manquante est remplacée par "
        "la première ou la dernière observation de cette version ce jour-là, et les lacunes des "
        "archives peuvent laisser d’autres avis de côté.",
    ),
    measures=(
        Measure(
            "notices",
            "count",
            Text(
                "Number of distinct notices in effect during the selected dates. A notice "
                "the agency repeats for several lines or stops counts once.",
                "Nombre d’avis distincts en vigueur aux dates choisies. Un avis que la "
                "société de transport répète pour plusieurs lignes ou arrêts compte une fois.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "alerts",
            "count",
            Text(
                "Number of distinct alert IDs in effect during the selected dates.",
                "Nombre d’identifiants d’avis distincts en vigueur aux dates choisies.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "alert_versions",
            "count",
            Text(
                "Number of distinct alert revisions published during the selected dates.",
                "Nombre de versions d’avis distinctes publiées aux dates choisies.",
            ),
            ranking_kinds=(),
        ),
        Measure(
            "alert_hours",
            "hours",
            Text(
                "Total hours that published service alerts were in effect during the selected "
                "dates.",
                "Nombre total d’heures pendant lesquelles les avis de service publiés étaient "
                "en vigueur aux dates choisies.",
            ),
            worst_first_descending=True,
            ranking_kinds=("line", "stop"),
        ),
    ),
)
