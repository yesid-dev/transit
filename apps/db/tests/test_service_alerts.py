from __future__ import annotations

from google.transit import gtfs_realtime_pb2

from transit_ops.ingestion.service_alerts import (
    _enum_name,
    convert_gtfs_rt_alerts_to_i3_payload,
)


def _build_alerts_protobuf() -> bytes:
    message = gtfs_realtime_pb2.FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    message.header.timestamp = 1_774_837_200
    entity = message.entity.add()
    entity.id = "alert-1"
    alert = entity.alert
    period = alert.active_period.add()
    period.start = 1_774_837_200
    period.end = 1_774_900_000
    alert.cause = gtfs_realtime_pb2.Alert.CONSTRUCTION
    alert.effect = gtfs_realtime_pb2.Alert.DETOUR
    alert.severity_level = gtfs_realtime_pb2.Alert.WARNING
    header_fr = alert.header_text.translation.add()
    header_fr.language = "fr"
    header_fr.text = "Détour ligne 33"
    header_en = alert.header_text.translation.add()
    header_en.language = "en"
    header_en.text = "Route 33 detour"
    description_fr = alert.description_text.translation.add()
    description_fr.language = "fr"
    description_fr.text = "Travaux majeurs"
    selector = alert.informed_entity.add()
    selector.route_id = "33"
    selector.stop_id = "S1"
    return message.SerializeToString()


def test_convert_gtfs_rt_alerts_to_i3_payload() -> None:
    payload = convert_gtfs_rt_alerts_to_i3_payload(_build_alerts_protobuf())

    assert payload["gtfsRealtimeVersion"] == "2.0"
    assert payload["timestamp"] == 1_774_837_200
    alert = payload["alerts"][0]
    assert alert["id"] == "alert-1"
    assert alert["cause"] == "CONSTRUCTION"
    assert alert["effect"] == "DETOUR"
    assert alert["severity"] == "WARNING"
    assert {"language": "fr", "text": "Détour ligne 33"} in alert["header"]
    assert {"language": "en", "text": "Route 33 detour"} in alert["header"]
    assert alert["activePeriod"][0] == {"start": 1_774_837_200, "end": 1_774_900_000}
    assert alert["informedEntities"][0] == {"routeId": "33", "stopId": "S1"}


def _build_multi_period_protobuf_with_url() -> bytes:
    message = gtfs_realtime_pb2.FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    entity = message.entity.add()
    entity.id = "multi-1"
    alert = entity.alert
    for start, end in (
        (1_774_000_000, 1_774_100_000),
        (1_774_600_000, 1_774_700_000),
        (1_775_200_000, 1_775_300_000),
    ):
        period = alert.active_period.add()
        period.start = start
        period.end = end
    header = alert.header_text.translation.add()
    header.language = "fr"
    header.text = "Fermeture de fin de semaine"
    url_fr = alert.url.translation.add()
    url_fr.language = "fr"
    url_fr.text = "https://stm.info/avis/multi-1"
    url_en = alert.url.translation.add()
    url_en.language = "en"
    url_en.text = "https://stm.info/en/alert/multi-1"
    return message.SerializeToString()


def test_convert_emits_every_active_period_not_just_the_first() -> None:
    payload = convert_gtfs_rt_alerts_to_i3_payload(_build_multi_period_protobuf_with_url())
    alert = payload["alerts"][0]
    assert alert["activePeriod"] == [
        {"start": 1_774_000_000, "end": 1_774_100_000},
        {"start": 1_774_600_000, "end": 1_774_700_000},
        {"start": 1_775_200_000, "end": 1_775_300_000},
    ]


def test_convert_extracts_alert_url_translatedstring() -> None:
    payload = convert_gtfs_rt_alerts_to_i3_payload(_build_multi_period_protobuf_with_url())
    url = payload["alerts"][0]["url"]
    assert {"language": "fr", "text": "https://stm.info/avis/multi-1"} in url
    assert {"language": "en", "text": "https://stm.info/en/alert/multi-1"} in url


def test_enum_name_decodes_known_value_and_degrades_unknown_to_string() -> None:
    assert (
        _enum_name(gtfs_realtime_pb2.Alert.Cause, gtfs_realtime_pb2.Alert.CONSTRUCTION)
        == "CONSTRUCTION"
    )
    assert _enum_name(gtfs_realtime_pb2.Alert.Cause, 9999) == "9999"
    assert _enum_name(gtfs_realtime_pb2.Alert.Effect, 8888) == "8888"
    assert _enum_name(gtfs_realtime_pb2.Alert.SeverityLevel, 7777) == "7777"


def test_unknown_enum_value_on_wire_does_not_crash_converter() -> None:
    raw = bytes(
        [
            0x0A, 0x05, 0x0A, 0x03, 0x32, 0x2E, 0x30,
            0x12, 0x08, 0x0A, 0x01, 0x78,
            0x2A, 0x03, 0x30, 0x8F, 0x4E,
        ]
    )

    payload = convert_gtfs_rt_alerts_to_i3_payload(raw)

    assert len(payload["alerts"]) == 1
    cause = payload["alerts"][0].get("cause")
    assert cause is None or cause == "9999"


def test_no_alert_entities_yields_empty_alerts() -> None:
    message = gtfs_realtime_pb2.FeedMessage()
    message.header.gtfs_realtime_version = "2.0"
    payload = convert_gtfs_rt_alerts_to_i3_payload(message.SerializeToString())
    assert payload["alerts"] == []
