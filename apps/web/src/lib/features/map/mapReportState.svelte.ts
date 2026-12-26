import { untrack } from 'svelte';
import { nearestStops, type WithDistance } from '#lib/components/map/index.ts';
import { frameCopy } from '#lib/components/shell/frameControlsState.ts';
import type { FilterState } from '#lib/filters/index.ts';
import type { Locale } from '#lib/i18n/index.ts';
import { datedProviderAttribution } from '#lib/i18n/providerAttribution.ts';
import { dedupeBy, foldSearchText } from '#lib/search/normalize.ts';
import type { ScheduleEdition } from '#lib/search/searchIndex.ts';
import { isReadingsLayer } from '#lib/site/mapFrame.ts';
import { agencyName, noNextStopNote, searchCount } from '#lib/site/presenter.ts';
import { pausePlace } from '#lib/site/providerDisplay.ts';
import { lineLabel } from '#lib/site/transitDisplay.ts';
import type { AlertsFile, RouteIndexEntry, Vehicle, VehiclesFile } from '#lib/schemas/index.ts';
import type { SlimStopEntry } from '#lib/providers/repositories/stopsSlim.ts';
import type { LiveFamilyState } from '#lib/live/store.svelte.ts';
import { feedIsStale, feedRetained, feedWarning } from '#lib/live/feedHealth.ts';
import { pauseNotice, type PauseNotice } from '#lib/live/liveNotice.ts';
import type { PublicCity } from '#lib/schemas/providers.ts';
import type { MapRecordLayerChoice } from './mapFilterController.svelte';
import { nearbyStopDescriptions } from './mapNearMe';
import type { NearMeOrigin } from './mapNearMeController.svelte';
import {
	captureMapReportCamera,
	type MapReportCamera,
	type MapReportCameraSource,
} from './mapReportCamera';
import {
	buildMapReportView,
	mapReportFilterTokens,
	type MapReportRow,
	type MapReportView,
} from './mapReports';
import { buildMapReportLiveViewHref } from './mapReportsLink';
import type { MapSelectionDetail } from './mapSelectionSession.svelte';
import { usesNeutralLabels } from '#lib/providers/neutralLabels.ts';
import { recordPeekReading, type RecordMapLayer } from './recordMap';

export interface MapReportCameraTarget extends MapReportCameraSource {
	on(type: 'moveend' | 'resize', listener: () => void): unknown;
	off(type: 'moveend' | 'resize', listener: () => void): unknown;
}

export interface LiveTripOption {
	readonly value: string;
	readonly label: string;
	readonly sublabel: string;
	readonly search: string;
}

export interface MapReportLiveSource {
	readonly vehicles: VehiclesFile | null;
	readonly alerts: AlertsFile | null;
	readonly sourceDate: string | null;
	readonly familyStates: {
		readonly vehicles: Pick<LiveFamilyState, 'health'>;
		readonly alerts: Pick<LiveFamilyState, 'phase' | 'health'>;
	};
}

export interface MapReportFilterSource {
	readonly effectiveFilter: FilterState;
	readonly store: { readonly state: FilterState };
	readonly recordUrl: URL;
	readonly recordLayer: RecordMapLayer;
	readonly isRecordLayer: boolean;
	readonly recordOptions: readonly { readonly key: MapRecordLayerChoice; readonly label: string }[];
}

export interface MapReportSelectionSource {
	readonly scheduledRouteIds: readonly string[];
	readonly alertVehicleIds: ReadonlySet<string>;
	readonly stops: readonly SlimStopEntry[];
	readonly routesIndex: readonly RouteIndexEntry[];
	readonly detail: MapSelectionDetail | null;
}

export interface MapReportNearMeSource {
	readonly open: boolean;
	readonly origin: NearMeOrigin | null;
}

export interface MapReportStateDependencies {
	readonly locale: Locale;
	readonly providerId: string;
	readonly providerName: string;
	readonly provider: PublicCity | null | undefined;
	readonly attribution: string | null | undefined;
	readonly timeZone: string | null | undefined;
	readonly staleCutoffS: number;
	readonly serverNow: () => number;
	readonly live: MapReportLiveSource;
	readonly filters: MapReportFilterSource;
	readonly selection: MapReportSelectionSource;
	readonly nearMe: MapReportNearMeSource;
	readonly routeDirections: () => ScheduleEdition['route_directions'] | undefined;
}

export interface MapReportState {
	readonly camera: MapReportCamera | null;
	readonly mapVehicles: VehiclesFile | null;
	readonly reportView: MapReportView;
	readonly sortedRows: readonly MapReportRow[];
	readonly statusCounts: Readonly<Record<Vehicle['status'], number>>;
	readonly inViewCount: number | null;
	readonly vehiclesPaused: PauseNotice | null;
	get recordCount(): number | null;
	set recordCount(value: number | null);
	get recordApproximate(): boolean;
	set recordApproximate(value: boolean);
	get recordSourceDate(): string | null;
	set recordSourceDate(value: string | null);
	get recordDataSettled(): boolean;
	set recordDataSettled(value: boolean);
	readonly detailLineId: string | null;
	readonly listTabLabel: string;
	readonly liveViewHref: string | null;
	readonly nextStopFeedGap: string | null;
	readonly nearbyStops: readonly WithDistance<SlimStopEntry>[];
	readonly nearbyDetails: ReadonlyMap<string, string>;
	readonly liveTripOptions: readonly LiveTripOption[];

	attachMap(instance: MapReportCameraTarget | null): () => void;
	setCamera(camera: MapReportCamera | null): void;
	headsign(row: Pick<MapReportRow, 'routeId' | 'directionId'>): string | null;
	vehiclesInViewForRoute(routeId: string): number | null;
	peekReading(recordHeadline: string | null, compact?: boolean): string;
}

const REPORT_STATUS_ORDER: Readonly<Record<Vehicle['status'], number>> = {
	late: 0,
	early: 1,
	on_time: 2,
	unknown: 3,
};

function sortMapReportRows(rows: readonly MapReportRow[]): MapReportRow[] {
	return [...rows].sort(
		(a, b) =>
			REPORT_STATUS_ORDER[a.status] - REPORT_STATUS_ORDER[b.status] ||
			(b.delayMin ?? -Infinity) - (a.delayMin ?? -Infinity) ||
			a.vehicleId.localeCompare(b.vehicleId),
	);
}

function isFailingHealth(health: LiveFamilyState['health']): boolean {
	return (
		health.state === 'retrying' ||
		health.state === 'failed-no-data' ||
		feedWarning(health) === 'refresh-unavailable'
	);
}

/**
 * Owns settled viewport camera capture, in-view vehicle and nearby-stop report computation,
 * direction headsign resolution, report row sorting/filtering, peek reading copy, and CSV export.
 */
export function createMapReportState(dependencies: MapReportStateDependencies): MapReportState {
	const {
		locale,
		providerId,
		providerName,
		provider,
		attribution,
		timeZone,
		staleCutoffS,
		live,
		filters,
		selection,
		nearMe,
	} = dependencies;
	const tr = (en: string, fr: string) => (locale === 'fr' ? fr : en);

	let camera = $state.raw<MapReportCamera | null>(null);
	let recordCount = $state<number | null>(null);
	let recordApproximate = $state(false);
	let recordSourceDate = $state<string | null>(null);
	let recordDataSettled = $state(false);

	function attachMap(instance: MapReportCameraTarget | null): () => void {
		if (!instance) {
			camera = null;
			return () => {};
		}
		// Listener registration and projection read the map's own state; only the map reference triggers attachment.
		return untrack(() => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const capture = () => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				camera = captureMapReportCamera(instance);
			};
			const schedule = () => {
				if (timer === undefined) timer = setTimeout(capture, 150);
			};
			instance.on('moveend', capture);
			instance.on('resize', schedule);
			capture();
			return () => {
				instance.off('moveend', capture);
				instance.off('resize', schedule);
				if (timer !== undefined) clearTimeout(timer);
			};
		});
	}

	function setCamera(next: MapReportCamera | null): void {
		camera = next;
	}

	const detailLineId = $derived.by(() => {
		const detail = selection.detail;
		if (detail?.kind === 'vehicle') return detail.vehicle.route ?? detail.route?.id ?? null;
		if (detail?.kind === 'route') return detail.id;
		return null;
	});

	const vehiclesPaused = $derived(
		pauseNotice([live.familyStates.vehicles.health], locale, pausePlace(provider)),
	);

	const mapVehicles = $derived.by<VehiclesFile | null>(() => {
		const file = live.vehicles;
		if (!file) return null;
		if (vehiclesPaused) return { ...file, vehicles: [] };
		const scheduled = selection.scheduledRouteIds;
		return {
			...file,
			vehicles: file.vehicles.filter(
				(vehicle) => !vehicle.route || !scheduled.includes(vehicle.route),
			),
		};
	});

	const reportView = $derived.by<MapReportView>(() => {
		const health = live.familyStates.vehicles.health;
		const alerts = live.familyStates.alerts;
		const filter = filters.effectiveFilter;
		return buildMapReportView({
			source: mapVehicles,
			health: {
				retained: feedRetained(health),
				failing: isFailingHealth(health),
				stale: feedIsStale(health),
			},
			filter,
			alertVehicleIds: selection.alertVehicleIds,
			alertPublication: live.alerts,
			alertHealth: {
				loading: alerts.phase === 'loading',
				retained: feedRetained(alerts.health),
				failing: isFailingHealth(alerts.health),
				stale: feedIsStale(alerts.health),
			},
			camera,
			serverNow: dependencies.serverNow(),
			staleCutoffS,
			providerId,
			providerName,
			locale,
			timeZone,
			attribution: datedProviderAttribution(provider, locale, live.sourceDate) ?? attribution,
			filters: mapReportFilterTokens(filter),
		});
	});

	const sortedRows = $derived(
		reportView.kind === 'ready' ? sortMapReportRows(reportView.model.rows) : [],
	);

	const statusCounts = $derived(
		sortedRows.reduce(
			(counts, row) => {
				counts[row.status] += 1;
				return counts;
			},
			{ early: 0, on_time: 0, late: 0, unknown: 0 },
		),
	);

	const inViewCount = $derived(
		filters.isRecordLayer
			? recordCount
			: vehiclesPaused
				? null
				: reportView.kind === 'ready'
					? reportView.model.inViewCount
					: null,
	);

	const listTabLabel = $derived.by(() => {
		if (nearMe.open || nearMe.origin) {
			return tr('Stops', 'Arrêts');
		}
		const layer = filters.recordLayer;
		if (isReadingsLayer(layer)) return tr('Results', 'Résultats');
		if (layer === 'corridors') return tr('Stretches', 'Tronçons');
		if (filters.isRecordLayer) {
			return tr('Stops', 'Arrêts');
		}
		return tr('Vehicles', 'Véhicules');
	});

	const liveViewHref = $derived(
		!filters.isRecordLayer
			? buildMapReportLiveViewHref(filters.recordUrl, filters.store.state, camera, providerId)
			: null,
	);

	// A missing next stop is the agency's gap only when the declaration says its feed gives none;
	// the card then says so instead of "Unknown". Vehicles without one do not show that.
	const nextStopFeedGap = provider?.unpublished_vehicle_fields?.includes('stop')
		? noNextStopNote(agencyName(providerName, provider), locale)
		: null;

	const nearbyStops = $derived<WithDistance<SlimStopEntry>[]>(
		nearMe.origin ? nearestStops(nearMe.origin, selection.stops, 5, 1_200) : [],
	);

	const nearbyDetails = $derived(
		nearbyStopDescriptions(
			nearbyStops,
			dependencies.routeDirections(),
			(id) => lineLabel(id, selection.routesIndex),
			locale,
		),
	);

	const liveTripOptions = $derived<LiveTripOption[]>(
		dedupeBy(
			(live.vehicles?.vehicles ?? []).flatMap((vehicle) => {
				if (vehicle.route !== detailLineId || !vehicle.trip) return [];
				const displayId = vehicle.label ?? vehicle.id;
				const label = tr(`Vehicle ${displayId}`, `Véhicule ${displayId}`);
				return [
					{
						value: vehicle.trip,
						label,
						sublabel: vehicle.trip,
						search: foldSearchText(`${label} ${vehicle.id} ${vehicle.trip}`),
					},
				];
			}),
			(option) => option.value,
		),
	);

	function headsign(row: Pick<MapReportRow, 'routeId' | 'directionId'>): string | null {
		if (!row.routeId || row.directionId == null) return null;
		const routeDirections = dependencies.routeDirections();
		const dirs =
			routeDirections && Object.hasOwn(routeDirections, row.routeId)
				? routeDirections[row.routeId]
				: undefined;
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- local dedup set
		const names = new Set(
			dirs
				?.filter((direction) => direction.dir === row.directionId)
				.map((direction) => direction.headsign)
				.filter(Boolean),
		);
		return names.size === 1 ? (names.values().next().value ?? null) : null;
	}

	function vehiclesInViewForRoute(routeId: string): number | null {
		if (reportView.kind !== 'ready') return null;
		return reportView.model.rows.filter((row) => row.routeId === routeId).length;
	}

	function peekReading(recordHeadline: string | null, compact = false): string {
		const layer = filters.recordLayer;
		const isRecord = filters.isRecordLayer;
		const mode = isRecord ? frameCopy[locale].record : tr('Live', 'En direct');
		if (nearMe.open || nearMe.origin) {
			return mode + ' · ' + tr('Nearby stops', 'Arrêts à proximité');
		}
		if (layer !== 'live' && recordHeadline !== null) {
			return (
				mode +
				' · ' +
				recordPeekReading(
					layer,
					recordHeadline,
					locale,
					compact,
					usesNeutralLabels(dependencies.providerId),
				)
			);
		}
		if (isReadingsLayer(layer)) {
			const label = filters.recordOptions.find(({ key }) => key === layer)?.label ?? listTabLabel;
			return mode + ' · ' + label;
		}
		if (!isRecord && vehiclesPaused) {
			return mode + ' · ' + vehiclesPaused.short;
		}
		let reading: string;
		if (inViewCount === null) {
			reading = listTabLabel;
		} else {
			const one = inViewCount === 1;
			const noun =
				layer === 'corridors'
					? one
						? tr('stretch', 'tronçon')
						: tr('stretches', 'tronçons')
					: layer === 'stops'
						? one
							? tr('stop', 'arrêt')
							: tr('stops', 'arrêts')
						: one
							? tr('vehicle', 'véhicule')
							: tr('vehicles', 'véhicules');
			reading = searchCount(inViewCount, locale) + ' ' + noun;
			if (!compact) reading += ' ' + tr('in view', 'en vue');
		}
		return mode + ' · ' + reading;
	}

	return {
		get camera() {
			return camera;
		},
		get mapVehicles() {
			return mapVehicles;
		},
		get reportView() {
			return reportView;
		},
		get sortedRows() {
			return sortedRows;
		},
		get statusCounts() {
			return statusCounts;
		},
		get inViewCount() {
			return inViewCount;
		},
		get vehiclesPaused() {
			return vehiclesPaused;
		},
		get recordCount() {
			return recordCount;
		},
		set recordCount(value: number | null) {
			recordCount = value;
		},
		get recordApproximate() {
			return recordApproximate;
		},
		set recordApproximate(value: boolean) {
			recordApproximate = value;
		},
		get recordSourceDate() {
			return recordSourceDate;
		},
		set recordSourceDate(value: string | null) {
			recordSourceDate = value;
		},
		get recordDataSettled() {
			return recordDataSettled;
		},
		set recordDataSettled(value: boolean) {
			recordDataSettled = value;
		},
		get detailLineId() {
			return detailLineId;
		},
		get listTabLabel() {
			return listTabLabel;
		},
		get liveViewHref() {
			return liveViewHref;
		},
		get nextStopFeedGap() {
			return nextStopFeedGap;
		},
		get nearbyStops() {
			return nearbyStops;
		},
		get nearbyDetails() {
			return nearbyDetails;
		},
		get liveTripOptions() {
			return liveTripOptions;
		},
		attachMap,
		setCamera,
		headsign,
		vehiclesInViewForRoute,
		peekReading,
	};
}
