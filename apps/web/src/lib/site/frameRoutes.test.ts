import { describe, expect, it } from 'vitest';
import { frameControlsState } from '#lib/components/shell/frameControlsState.ts';
import {
	canonicalRoutePath,
	isEphemeralPath,
	resolveBreadcrumbTrail,
	resolveRouteSeo,
} from '#lib/seo/routeSeo.ts';
import { recordPrints } from './recordPageStampContext.ts';
import {
	FRAME_ROUTES,
	canonicalPathForRoute,
	citySwitchPath,
	frameLink,
	frameRouteForId,
	frameRouteForPath,
	frameRouteForSeo,
	isDataIndependentRoute,
	isLegalRoute,
	isReportPrintPath,
	normalizeRoutePath,
	resolveScreenMode,
	routeNeedsRecordSourceDate,
	routeNeedsSchedule,
	routePrintsRecord,
	routeStreamsRecord,
	routeUsesLiveSnapshots,
	type ScreenId,
} from './frameRoutes.ts';

const ORIGIN = 'https://transit.test';
const url = (href: string) => new URL(href, ORIGIN);

interface ExpectedRow {
	readonly id: ScreenId;
	readonly routeId: string;
	readonly samplePath: string;
	readonly modeBare: 'live' | 'record';
	readonly modeLive: 'live' | 'record';
	readonly modeRecord: 'live' | 'record';
	readonly modeTabDetail: 'live' | 'record';
	readonly rail: boolean;
	readonly usesFrameRecord: boolean;
	readonly clampsRecordPeriod: boolean;
	readonly aboutRecord: boolean;
	readonly aboutLive: boolean;
	readonly cutMode: boolean;
	readonly cutDay: boolean;
	readonly cutHour: boolean;
	readonly reportPrint: boolean;
	readonly dayOneLive: 'always' | 'vehicles' | 'alerts' | 'never';
	readonly citySwitch: string;
	readonly streamsBare: boolean;
	readonly streamsLive: boolean;
	readonly needsSchedule: boolean;
	readonly needsRecordSourceDate: boolean;
	readonly snapshotsBare: boolean;
	readonly snapshotsLive: boolean;
	readonly dataIndependent: boolean;
	readonly legal: boolean;
	readonly ephemeral: boolean;
	readonly seoTitleEn: string | null;
	readonly seoTitleFr: string | null;
	readonly breadcrumbParent: string | null;
	readonly linkEnCityLive: string;
	readonly linkFrCityCarried: string;
}

const EXPECTED_ROWS: readonly ExpectedRow[] = [
	{
		id: 'overview',
		routeId: '/[[lang=locale]]',
		samplePath: '/',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: true,
		cutDay: true,
		cutHour: true,
		reportPrint: true,
		dayOneLive: 'always',
		citySwitch: '/',
		streamsBare: true,
		streamsLive: false,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: true,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Transit network overview',
		seoTitleFr: 'Vue d’ensemble du réseau',
		breadcrumbParent: null,
		linkEnCityLive: '/?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'map',
		routeId: '/[[lang=locale]]/map',
		samplePath: '/map',
		modeBare: 'live',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'live',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: true,
		aboutRecord: false,
		aboutLive: false,
		cutMode: true,
		cutDay: true,
		cutHour: true,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/map',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: true,
		snapshotsLive: true,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Live map',
		seoTitleFr: 'Carte en direct',
		breadcrumbParent: null,
		linkEnCityLive: '/map?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/map?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'network',
		routeId: '/[[lang=locale]]/network',
		samplePath: '/network',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: true,
		cutDay: true,
		cutHour: true,
		reportPrint: true,
		dayOneLive: 'always',
		citySwitch: '/network',
		streamsBare: true,
		streamsLive: false,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Network health',
		seoTitleFr: 'Santé du réseau',
		breadcrumbParent: null,
		linkEnCityLive: '/network?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/network?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'lines',
		routeId: '/[[lang=locale]]/lines',
		samplePath: '/lines',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: true,
		cutDay: true,
		cutHour: true,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/lines',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Lines',
		seoTitleFr: 'Lignes',
		breadcrumbParent: null,
		linkEnCityLive: '/lines?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/lines?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'line',
		routeId: '/[[lang=locale]]/lines/[id]',
		samplePath: '/lines/24',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'live',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: true,
		cutHour: true,
		reportPrint: false,
		dayOneLive: 'always',
		citySwitch: '/lines',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Line record',
		seoTitleFr: 'Bilan de la ligne',
		breadcrumbParent: '/lines',
		linkEnCityLive: '/lines/24?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/lines/24?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'stops',
		routeId: '/[[lang=locale]]/stops',
		samplePath: '/stops',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: true,
		cutDay: true,
		cutHour: true,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/stops',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Stops',
		seoTitleFr: 'Arrêts',
		breadcrumbParent: null,
		linkEnCityLive: '/stops?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/stops?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'stop',
		routeId: '/[[lang=locale]]/stop/[id]',
		samplePath: '/stop/S1',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'live',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: true,
		cutHour: true,
		reportPrint: false,
		dayOneLive: 'always',
		citySwitch: '/map',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Stop record',
		seoTitleFr: 'Bilan de l’arrêt',
		breadcrumbParent: '/stops',
		linkEnCityLive: '/stop/S1?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/stop/S1?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'vehicles',
		routeId: '/[[lang=locale]]/vehicles',
		samplePath: '/vehicles',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: true,
		cutDay: true,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'vehicles',
		citySwitch: '/vehicles',
		streamsBare: true,
		streamsLive: false,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: true,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Vehicles',
		seoTitleFr: 'Véhicules',
		breadcrumbParent: null,
		linkEnCityLive: '/vehicles?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/vehicles?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'vehicle',
		routeId: '/[[lang=locale]]/vehicle/[id]',
		samplePath: '/vehicle/40061',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: true,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'vehicles',
		citySwitch: '/vehicles',
		streamsBare: true,
		streamsLive: false,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: true,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Vehicle record',
		seoTitleFr: 'Bilan du véhicule',
		breadcrumbParent: '/vehicles',
		linkEnCityLive: '/vehicle/40061?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/vehicle/40061?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'blocks',
		routeId: '/[[lang=locale]]/blocks',
		samplePath: '/blocks',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/blocks',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Blocks and vehicle shifts',
		seoTitleFr: 'Blocs et quarts de véhicules',
		breadcrumbParent: null,
		linkEnCityLive: '/blocks?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/blocks?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'departure',
		routeId: '/[[lang=locale]]/departure/[key]',
		samplePath: '/departure/24-0-0800',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'always',
		citySwitch: '/network',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: true,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Departure record',
		seoTitleFr: 'Bilan du départ',
		breadcrumbParent: null,
		linkEnCityLive: '/departure/24-0-0800?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/departure/24-0-0800?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'rankings',
		routeId: '/[[lang=locale]]/rankings',
		samplePath: '/rankings',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: true,
		cutDay: true,
		cutHour: true,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/rankings',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Worst lines',
		seoTitleFr: 'Pires lignes',
		breadcrumbParent: null,
		linkEnCityLive: '/rankings?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/rankings?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'receipt',
		routeId: '/[[lang=locale]]/receipt',
		samplePath: '/receipt',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/receipt',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Daily report',
		seoTitleFr: 'Rapport quotidien',
		breadcrumbParent: null,
		linkEnCityLive: '/receipt?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/receipt?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'schedule-changes',
		routeId: '/[[lang=locale]]/schedule-changes',
		samplePath: '/schedule-changes',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/schedule-changes',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Schedule changes',
		seoTitleFr: 'Changements d’horaire',
		breadcrumbParent: null,
		linkEnCityLive: '/schedule-changes?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/schedule-changes?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'fleet-supply',
		routeId: '/[[lang=locale]]/fleet-supply',
		samplePath: '/fleet-supply',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/fleet-supply',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Fleet supply vs. schedule',
		seoTitleFr: 'Offre de véhicules et horaire prévu',
		breadcrumbParent: null,
		linkEnCityLive: '/fleet-supply?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/fleet-supply?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'alerts',
		routeId: '/[[lang=locale]]/alerts',
		samplePath: '/alerts',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: true,
		dayOneLive: 'alerts',
		citySwitch: '/alerts',
		streamsBare: true,
		streamsLive: false,
		needsSchedule: true,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Service alerts',
		seoTitleFr: 'Avis de service',
		breadcrumbParent: null,
		linkEnCityLive: '/alerts?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/alerts?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'status',
		routeId: '/[[lang=locale]]/status',
		samplePath: '/status',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: true,
		aboutRecord: true,
		aboutLive: true,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: true,
		dayOneLive: 'always',
		citySwitch: '/status',
		streamsBare: true,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: true,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Data health',
		seoTitleFr: 'Santé des données',
		breadcrumbParent: null,
		linkEnCityLive: '/status?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/status?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'download',
		routeId: '/[[lang=locale]]/download',
		samplePath: '/download',
		modeBare: 'record',
		modeLive: 'record',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: true,
		usesFrameRecord: true,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/download',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: true,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Download the data',
		seoTitleFr: 'Télécharger les données',
		breadcrumbParent: null,
		linkEnCityLive: '/download?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/download?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'metrics',
		routeId: '/[[lang=locale]]/metrics',
		samplePath: '/metrics',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/metrics',
		streamsBare: true,
		streamsLive: true,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'How we measure',
		seoTitleFr: 'Comment on mesure',
		breadcrumbParent: null,
		linkEnCityLive: '/metrics?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/metrics?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'metrics-archive',
		routeId: '/[[lang=locale]]/metrics/archive',
		samplePath: '/metrics/archive',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/metrics/archive',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: true,
		seoTitleEn: 'Previous method, through November 2026',
		seoTitleFr: 'Ancienne méthode, jusqu’en novembre 2026',
		breadcrumbParent: null,
		linkEnCityLive: '/metrics/archive?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/metrics/archive?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'search',
		routeId: '/[[lang=locale]]/search',
		samplePath: '/search',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/search',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Search',
		seoTitleFr: 'Recherche',
		breadcrumbParent: null,
		linkEnCityLive: '/search?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/search?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'trip',
		routeId: '/[[lang=locale]]/trip/[id]',
		samplePath: '/trip/T1',
		modeBare: 'live',
		modeLive: 'live',
		modeRecord: 'live',
		modeTabDetail: 'live',
		rail: true,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/map',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: false,
		legal: false,
		ephemeral: true,
		seoTitleEn: null,
		seoTitleFr: null,
		breadcrumbParent: null,
		linkEnCityLive: '/trip/T1?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/trip/T1?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'privacy',
		routeId: '/[[lang=locale]]/privacy',
		samplePath: '/privacy',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/privacy',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: true,
		legal: true,
		ephemeral: false,
		seoTitleEn: 'Privacy',
		seoTitleFr: 'Confidentialité',
		breadcrumbParent: null,
		linkEnCityLive: '/privacy?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/privacy?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'terms',
		routeId: '/[[lang=locale]]/terms',
		samplePath: '/terms',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/terms',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: true,
		legal: true,
		ephemeral: false,
		seoTitleEn: 'Terms',
		seoTitleFr: 'Conditions d’utilisation',
		breadcrumbParent: null,
		linkEnCityLive: '/terms?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/terms?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'accessibility',
		routeId: '/[[lang=locale]]/accessibility',
		samplePath: '/accessibility',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/accessibility',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: true,
		legal: true,
		ephemeral: false,
		seoTitleEn: 'Accessibility',
		seoTitleFr: 'Accessibilité',
		breadcrumbParent: null,
		linkEnCityLive: '/accessibility?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/accessibility?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
	{
		id: 'roadmap',
		routeId: '/[[lang=locale]]/roadmap',
		samplePath: '/roadmap',
		modeBare: 'record',
		modeLive: 'live',
		modeRecord: 'record',
		modeTabDetail: 'record',
		rail: false,
		usesFrameRecord: false,
		clampsRecordPeriod: false,
		aboutRecord: false,
		aboutLive: false,
		cutMode: false,
		cutDay: false,
		cutHour: false,
		reportPrint: false,
		dayOneLive: 'never',
		citySwitch: '/roadmap',
		streamsBare: false,
		streamsLive: false,
		needsSchedule: false,
		needsRecordSourceDate: false,
		snapshotsBare: false,
		snapshotsLive: false,
		dataIndependent: true,
		legal: false,
		ephemeral: false,
		seoTitleEn: 'Roadmap',
		seoTitleFr: 'Feuille de route',
		breadcrumbParent: null,
		linkEnCityLive: '/roadmap?provider=demo&frameMode=live',
		linkFrCityCarried:
			'/fr/roadmap?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
	},
];

describe('frame route table', () => {
	it('covers every declared screen row without duplicate ids or routeIds', () => {
		expect(EXPECTED_ROWS.map((row) => row.id)).toEqual(FRAME_ROUTES.map((row) => row.id));
		expect(new Set(FRAME_ROUTES.map((row) => row.routeId)).size).toBe(FRAME_ROUTES.length);
	});

	it.each(EXPECTED_ROWS)(
		'resolves URL recognition, mode, shell, server, SEO and links for $id ($samplePath)',
		(expected) => {
			const frPath = expected.samplePath === '/' ? '/fr' : `/fr${expected.samplePath}`;
			const byId = frameRouteForId(expected.routeId);
			const byPath = frameRouteForPath(expected.samplePath);
			const byFrPath = frameRouteForPath(frPath);
			const byTrailingSlash = frameRouteForPath(`${frPath}/`);
			const bySeo = frameRouteForSeo(expected.samplePath);

			expect(byId?.id).toBe(expected.id);
			expect(byPath?.id).toBe(expected.id);
			expect(byFrPath?.id).toBe(expected.id);
			expect(byTrailingSlash?.id).toBe(expected.id);
			expect(bySeo?.id).toBe(expected.id);

			expect(resolveScreenMode(byPath, url(expected.samplePath))).toBe(expected.modeBare);
			expect(resolveScreenMode(byPath, url(`${expected.samplePath}?frameMode=live`))).toBe(
				expected.modeLive,
			);
			expect(resolveScreenMode(byPath, url(`${expected.samplePath}?frameMode=record`))).toBe(
				expected.modeRecord,
			);
			expect(resolveScreenMode(byPath, url(`${expected.samplePath}?tab=detail`))).toBe(
				expected.modeTabDetail,
			);

			expect(byPath?.rail).toBe(expected.rail);
			expect(byPath?.usesFrameRecord).toBe(expected.usesFrameRecord);
			expect(byPath?.clampsRecordPeriod).toBe(expected.clampsRecordPeriod);
			const hasAbout = (mode: 'live' | 'record') =>
				byPath?.aboutRail === 'always' || (byPath?.aboutRail === 'record' && mode === 'record');
			expect(hasAbout('record')).toBe(expected.aboutRecord);
			expect(hasAbout('live')).toBe(expected.aboutLive);
			expect(Boolean(byPath?.cuts.mode)).toBe(expected.cutMode);
			expect(Boolean(byPath?.cuts.day)).toBe(expected.cutDay);
			expect(Boolean(byPath?.cuts.hour)).toBe(expected.cutHour);
			expect(isReportPrintPath(expected.samplePath)).toBe(expected.reportPrint);
			expect(isReportPrintPath(frPath)).toBe(expected.reportPrint);
			expect(routePrintsRecord(url(expected.samplePath), 'Record · 8 to 14 Nov 2026')).toBe(
				expected.reportPrint,
			);
			expect(routePrintsRecord(url(`${expected.samplePath}?frameMode=record`), undefined)).toBe(
				true,
			);
			expect(byPath?.dayOneLive).toBe(expected.dayOneLive);
			expect(citySwitchPath(frPath)).toBe(expected.citySwitch);

			expect(routeStreamsRecord(expected.routeId, url(expected.samplePath))).toBe(
				expected.streamsBare,
			);
			expect(
				routeStreamsRecord(expected.routeId, url(`${expected.samplePath}?frameMode=live`)),
			).toBe(expected.streamsLive);
			expect(routeNeedsSchedule(expected.routeId)).toBe(expected.needsSchedule);
			expect(routeNeedsRecordSourceDate(expected.routeId)).toBe(expected.needsRecordSourceDate);
			expect(routeUsesLiveSnapshots(expected.routeId, url(expected.samplePath))).toBe(
				expected.snapshotsBare,
			);
			expect(
				routeUsesLiveSnapshots(expected.routeId, url(`${expected.samplePath}?frameMode=live`)),
			).toBe(expected.snapshotsLive);

			expect(isDataIndependentRoute(expected.samplePath)).toBe(expected.dataIndependent);
			expect(isLegalRoute(expected.samplePath)).toBe(expected.legal);
			expect(Boolean(bySeo?.seo.ephemeral)).toBe(expected.ephemeral);
			expect(bySeo?.seo.title?.en ?? null).toBe(expected.seoTitleEn);
			expect(bySeo?.seo.title?.fr ?? null).toBe(expected.seoTitleFr);
			expect(bySeo?.seo.breadcrumbParent?.path ?? null).toBe(expected.breadcrumbParent);

			expect(frameLink(expected.samplePath, { locale: 'en', city: 'demo', mode: 'live' })).toBe(
				expected.linkEnCityLive,
			);
			const carriedSource = url(
				'/?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
			);
			expect(
				frameLink(expected.samplePath, { locale: 'fr', city: 'demo', source: carriedSource }),
			).toBe(expected.linkFrCityCarried);

			// Regression baseline across shell controls, Record print, and SEO modules.
			const clock = { today: '2026-11-27', recordThrough: '2026-11-25' };
			const bareControls = frameControlsState(url(expected.samplePath), clock, false, [3, 1]);
			const liveControls = frameControlsState(
				url(`${expected.samplePath}?frameMode=live`),
				clock,
				false,
				[3, 1],
			);
			const recordControls = frameControlsState(
				url(`${expected.samplePath}?frameMode=record`),
				clock,
				false,
				[3, 1],
			);
			expect(bareControls.mode).toBe(expected.modeBare);
			expect(liveControls.mode).toBe(expected.modeLive);
			expect(recordControls.mode).toBe(expected.modeRecord);
			expect(bareControls.showRail).toBe(expected.rail);
			expect(bareControls.showViewHint).toBe(
				expected.rail &&
					byPath?.mode !== 'record-only' &&
					byPath?.mode !== 'live-only' &&
					byPath?.id !== 'map',
			);
			expect(bareControls.usesFrameRecord).toBe(expected.usesFrameRecord);
			expect(recordControls.usesAboutRail).toBe(expected.aboutRecord);
			expect(liveControls.usesAboutRail).toBe(expected.aboutLive);
			expect(bareControls.showModeCut).toBe(expected.cutMode);
			expect(recordControls.showDayCut).toBe(expected.cutDay);
			expect(recordControls.showHourCut).toBe(expected.cutHour);
			expect(recordPrints(url(expected.samplePath), 'Record · 8 to 14 Nov 2026')).toBe(
				expected.reportPrint,
			);
			expect(isEphemeralPath(expected.samplePath)).toBe(expected.ephemeral);
			expect(canonicalRoutePath(url(expected.samplePath))).toBe(expected.samplePath);
			expect(resolveRouteSeo(expected.samplePath, 'en').title).toBe(
				expected.seoTitleEn ?? 'Transit network overview',
			);
			expect(resolveRouteSeo(frPath, 'fr').title).toBe(
				expected.seoTitleFr ?? 'Vue d’ensemble du réseau',
			);
			const trail = resolveBreadcrumbTrail(expected.samplePath, 'en');
			expect(trail[1]?.path ?? null).toBe(expected.breadcrumbParent);
		},
	);

	it('handles legacy ranking aliases, unknown paths, single-segment vs prefix matching, and canonical ranking paths', () => {
		expect(normalizeRoutePath('/fr/stops/')).toBe('/stops');
		for (const alias of ['/hotspots', '/repeat-offenders', '/fr/hotspots/']) {
			expect(frameRouteForPath(alias)?.id).toBe('rankings');
			expect(frameRouteForSeo(alias)).toBeNull();
		}

		// Single-segment detail paths do not match nested subpaths in frame classification,
		// while SEO prefix matching keeps existing startsWith behavior.
		expect(frameRouteForPath('/lines/24/extra')).toBeNull();
		expect(frameRouteForPath('/stop/S1/extra')).toBeNull();
		expect(frameRouteForSeo('/lines/24/extra')?.id).toBe('line');
		expect(frameRouteForSeo('/lines/')?.id).toBe('line');
		expect(frameRouteForPath('/lines/')?.id).toBe('lines');

		// Unknown or null routeIds keep existing layout defaults (schedule needed, no snapshots, not streamed).
		expect(frameRouteForId(null)).toBeNull();
		expect(frameRouteForId('/[[lang=locale]]/lines/24')).toBeNull();
		expect(routeStreamsRecord('/[[lang=locale]]/lines/24', url('/lines/24?tab=detail'))).toBe(
			false,
		);
		expect(routeNeedsSchedule(null)).toBe(true);
		expect(routeNeedsRecordSourceDate(null)).toBe(true);
		expect(routeUsesLiveSnapshots(null, url('/?frameMode=live'))).toBe(false);

		// Map Record layer switches mode even when frameMode is omitted or says live.
		const mapRoute = frameRouteForPath('/map');
		expect(resolveScreenMode(mapRoute, url('/map?mapLayer=corridors&recordLine=24'))).toBe(
			'record',
		);
		expect(resolveScreenMode(mapRoute, url('/map?frameMode=live&mapLayer=stops'))).toBe('record');
		expect(resolveScreenMode(mapRoute, url('/map?frameMode=record&mapLayer=live'))).toBe('live');

		// Ranking canonical paths drop default kind=line and keep explicit kinds.
		expect(canonicalPathForRoute(url('/rankings?kind=line&measure=late'))).toBe('/rankings');
		expect(canonicalPathForRoute(url('/fr/rankings?kind=stops&recordFrom=2026-11-04'))).toBe(
			'/rankings?kind=stop',
		);
		expect(canonicalPathForRoute(url('/fr/lines?kind=vehicle'))).toBe('/lines');
	});

	it('builds exact links with mode override, omitted defaults, preserved explicit target mode, and extra params', () => {
		// Default omission: no mode, no source, no city.
		expect(frameLink('/network', { locale: 'en' })).toBe('/network');
		expect(frameLink('/network', { locale: 'fr', city: 'demo' })).toBe('/fr/network?provider=demo');

		// Carrying frame state with a live override puts frameMode in its carried slot after provider.
		const pinned = url(
			'/?provider=demo&frameMode=record&recordFrom=2026-11-08&recordTo=2026-11-14',
		);
		expect(
			frameLink('/network', { locale: 'en', city: 'demo', source: pinned, mode: 'live' }),
		).toBe('/network?provider=demo&frameMode=live&recordFrom=2026-11-08&recordTo=2026-11-14');

		// Preserves an explicit frameMode already on target path when source carries a different mode.
		expect(
			frameLink('/map?frameMode=live&selectedVehicle=161', {
				locale: 'en',
				city: 'demo',
				source: pinned,
			}),
		).toBe(
			'/map?frameMode=live&selectedVehicle=161&provider=demo&recordFrom=2026-11-08&recordTo=2026-11-14',
		);

		// Extra params set or delete parameters cleanly after frame parameters.
		expect(
			frameLink('/departure/trip', {
				locale: 'en',
				city: 'demo',
				source: pinned,
				mode: 'live',
				params: { trip: 'T1' },
			}),
		).toBe(
			'/departure/trip?provider=demo&frameMode=live&recordFrom=2026-11-08&recordTo=2026-11-14&trip=T1',
		);
		expect(
			frameLink('/lines/7?provider=demo&tab=reliability&frameMode=record&period=7-days', {
				locale: 'en',
				mode: 'live',
				params: { tab: null },
			}),
		).toBe('/lines/7?provider=demo&frameMode=live&period=7-days');
	});
});
