import type { Locale } from '#lib/i18n/index.ts';
import { formatRelativeSeconds, formatUtc } from '#lib/utils/time.ts';
import { liveMapStatusCopy as mapCopy } from './livePresentation.copy.ts';
import type { AgencyName } from '#lib/site/format/agency.ts';
import type { PausePlace } from '#lib/site/format/gaps.ts';
import { feedAge, feedIsStale, feedRetained, feedWarning } from './feedHealth.ts';
import { lateNotice, pauseNotice, type LateNotice, type PauseNotice } from './liveNotice.ts';
import type { LiveFamily, LiveFamilyState } from './store.svelte';

const SNAPSHOT_REFRESH_FAILED: Record<Locale, string> = {
	en: 'Snapshot refresh failed',
	fr: 'Actualisation de l’instantané échouée',
};

export type LiveAgeSource = 'publication' | 'serving-capture';
export type LiveNoticeKind =
	| 'none'
	| 'paused'
	| 'refresh-unavailable'
	| 'partial-stall'
	| 'whole-feed-stall'
	| 'unavailable'
	| 'no-vehicles';
export type MapNoticeState =
	| 'idle'
	| 'paused'
	| 'selected-family-failure'
	| 'partial-stall'
	| 'global-stall'
	| 'unavailable'
	| 'no-vehicles';

export interface StampPresentation {
	readonly generatedUtc: string | null;
	readonly ageSeconds: number | null;
	readonly ageSource: LiveAgeSource | null;
	readonly ageText: string;
	readonly isStale: boolean;
	readonly degraded: boolean;
	readonly paused?: boolean;
	readonly label?: string;
	readonly ageLabel?: string | null;
	readonly visible: boolean;
}

type Family = Pick<LiveFamilyState, 'active' | 'retainedGeneration' | 'health'>;
export interface LivePresentationInput {
	readonly familyStates: Readonly<Partial<Record<LiveFamily, Family>>>;
	readonly families: readonly LiveFamily[];
	readonly locale: Locale;
	readonly timeZone?: string;
	readonly page?: 'map' | 'network';
	readonly selection?: { readonly kind: 'vehicle' | 'stop' | 'route' | 'route-line' } | null;
	readonly vehicleCount?: number | null;
	readonly networkFeedAgeAtPublication?: number | null;
	/** The city's agency, named in the notice when late data is its gap; null before it is known. */
	readonly agency?: AgencyName | null;
	/** The city's place name from its labels, used to qualify local pause hours. */
	readonly place?: PausePlace | null;
}

export interface LivePresentation {
	readonly stamp: StampPresentation;
	readonly publicationUtc: string | null;
	readonly networkFeedAgeText: string | null;
	readonly notice: {
		readonly kind: LiveNoticeKind;
		readonly message: string;
		readonly body: string;
		readonly tone: 'neutral' | 'warning';
	};
	readonly bannerState: MapNoticeState;
	readonly isPartialStale: boolean;
}

function stampAgeText(
	age: number | null,
	timestamp: string | null,
	locale: Locale,
	timeZone?: string,
): string {
	if (age == null) return locale === 'fr' ? 'inconnu' : 'unknown';
	if (age >= 86_400 && timestamp)
		return formatUtc(timestamp, locale, {
			month: 'short',
			day: 'numeric',
			hour: '2-digit',
			minute: '2-digit',
			timeZoneName: 'short',
			timeZone,
		});
	return formatRelativeSeconds(age, locale);
}

function liveAge(states: readonly Family[], locale: Locale, timeZone?: string): StampPresentation {
	const loaded = states.filter(
		({ health }) => feedRetained(health) || health.state === 'failed-no-data',
	);
	const unknown = loaded.length === 0 || loaded.some(({ health }) => feedAge(health) == null);
	const oldest = loaded.reduce<Family | null>(
		(prior, next) =>
			prior == null || (feedAge(next.health)?.seconds ?? 0) > (feedAge(prior.health)?.seconds ?? 0)
				? next
				: prior,
		null,
	);
	const age = unknown ? null : feedAge(oldest!.health);
	const ageSeconds = age?.seconds ?? null;
	// Health owns the clock and future tolerance. Never infer age from a timestamp here.
	const generatedUtc = unknown
		? oldestPublication(states)
		: (age?.timestamp ?? oldest!.retainedGeneration);
	return {
		generatedUtc,
		ageSeconds,
		ageSource: age?.source ?? null,
		ageText: stampAgeText(ageSeconds, generatedUtc, locale, timeZone),
		isStale: states.some(({ health }) => feedIsStale(health)),
		degraded: false,
		visible: generatedUtc != null || ageSeconds != null,
	};
}

function selectedFailure(input: LivePresentationInput): string | null {
	if (!input.selection) return null;
	const t = mapCopy[input.locale];
	const families: readonly LiveFamily[] =
		input.selection.kind === 'vehicle'
			? ['vehicles', 'trips', 'alerts']
			: input.selection.kind === 'stop'
				? ['departures', 'vehicles', 'alerts']
				: ['vehicles', 'alerts'];
	const labels = {
		vehicles: t.familyVehicles,
		trips: t.familyTrips,
		departures: t.familyDepartures,
		alerts: t.familyAlerts,
		network: '',
	};
	for (const family of families) {
		const state = input.familyStates[family];
		if (
			input.families.includes(family) &&
			state?.active &&
			feedWarning(state.health) === 'refresh-unavailable'
		)
			return t.selectedFamilyFailure(labels[family], feedRetained(state.health));
	}
	return null;
}

type NoticeResult = Pick<LivePresentation, 'notice' | 'bannerState'>;
function noticeResult(
	kind: LiveNoticeKind,
	message = '',
	bannerState: MapNoticeState = 'idle',
	body = '',
): NoticeResult {
	return {
		bannerState,
		notice: {
			kind,
			message,
			body,
			tone: kind === 'none' || kind === 'no-vehicles' || kind === 'paused' ? 'neutral' : 'warning',
		},
	};
}

function mapNotice(
	input: LivePresentationInput,
	stamp: StampPresentation,
	partial: boolean,
	late: LateNotice | null,
	paused: PauseNotice | null,
): NoticeResult {
	const t = mapCopy[input.locale];
	if (paused) return noticeResult('paused', paused.message, 'paused');
	const failure = selectedFailure(input);
	if (failure) return noticeResult('refresh-unavailable', failure, 'selected-family-failure');
	const state = input.familyStates.vehicles;
	const vehicles = input.families.includes('vehicles') && state?.active ? state.health : undefined;
	const unavailable = vehicles?.state === 'failed-no-data';
	if (stamp.ageSeconds == null && unavailable)
		return noticeResult('unavailable', t.liveUnavailable, 'unavailable');
	if (stamp.isStale && late) {
		return noticeResult(
			partial ? 'partial-stall' : 'whole-feed-stall',
			late.message,
			partial ? 'partial-stall' : 'global-stall',
		);
	}
	if (unavailable) return noticeResult('unavailable', t.liveUnavailable, 'unavailable');
	if (vehicles && feedRetained(vehicles) && !feedIsStale(vehicles) && input.vehicleCount === 0)
		return noticeResult('no-vehicles', t.liveNoVehicles, 'no-vehicles');
	return noticeResult('none');
}

function mapStamp(
	stamp: StampPresentation,
	result: NoticeResult,
	late: LateNotice | null,
	paused: PauseNotice | null,
	locale: Locale,
	degraded: boolean,
): StampPresentation {
	if (paused) {
		return {
			...stamp,
			ageSeconds: null,
			ageSource: null,
			isStale: false,
			degraded: false,
			paused: true,
			ageLabel: paused.short,
			label: undefined,
			ageText: paused.short,
			visible: true,
		};
	}
	const ageLabel =
		result.bannerState === 'global-stall' && stamp.isStale && stamp.ageSeconds != null
			? (late?.short ?? null)
			: null;
	return {
		...stamp,
		degraded,
		ageLabel,
		label: ageLabel ? undefined : mapCopy[locale].latestReport,
		ageText: ageLabel ?? stamp.ageText,
		visible: stamp.visible || ageLabel != null,
	};
}

function context(input: LivePresentationInput) {
	return { agency: input.agency ?? null, locale: input.locale };
}

function oldestPublication(states: readonly Family[]): string | null {
	return (
		states
			.map((state) => state.retainedGeneration)
			.filter((value): value is string => value != null && Number.isFinite(Date.parse(value)))
			.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null
	);
}

function networkFeedAgeText(input: LivePresentationInput): string | null {
	const state = input.familyStates.network;
	const publishedAge = input.networkFeedAgeAtPublication;
	const snapshotAge = state ? feedAge(state.health)?.seconds : null;
	if (
		!input.families.includes('network') ||
		!state?.active ||
		publishedAge == null ||
		snapshotAge == null
	)
		return null;
	return formatRelativeSeconds(publishedAge + snapshotAge, input.locale);
}

/** One decision boundary for what a page says about the feed families it shows. */
export function livePresentation(input: LivePresentationInput): LivePresentation {
	const states = input.families.flatMap((family) => {
		const state = input.familyStates[family];
		return state?.active ? [{ family, ...state }] : [];
	});
	const headline = states.filter(({ family }) => family !== 'alerts');
	const primary =
		input.page === 'map' ? headline.filter(({ family }) => family === 'vehicles') : [];
	const stampFamilies = primary.length ? primary : headline;
	const stamp = liveAge(stampFamilies, input.locale, input.timeZone);
	const shownHealth = primary.length ? liveAge(headline, input.locale, input.timeZone) : stamp;
	const isPartialStale = shownHealth.isStale && headline.some(({ health }) => !feedIsStale(health));
	const degraded = states.some(({ health }) => feedWarning(health) === 'refresh-unavailable');
	const base = {
		publicationUtc: oldestPublication(headline),
		isPartialStale,
		networkFeedAgeText: networkFeedAgeText(input),
	};
	if (input.page === 'map') {
		const headlineHealth = headline.map(({ health }) => health);
		const paused = pauseNotice(headlineHealth, input.locale, input.place);
		const late = paused ? null : lateNotice(headlineHealth, context(input));
		const result = mapNotice(input, shownHealth, isPartialStale, late, paused);
		return {
			...base,
			isPartialStale: paused ? false : isPartialStale,
			stamp: mapStamp(stamp, result, late, paused, input.locale, degraded),
			...result,
		};
	}
	if (input.page === 'network')
		return {
			...base,
			stamp: {
				...stamp,
				degraded,
				label: degraded ? SNAPSHOT_REFRESH_FAILED[input.locale] : undefined,
			},
			...noticeResult('none'),
		};
	return { ...base, stamp, ...noticeResult('none') };
}
