import type { Locale } from '#lib/i18n/index.ts';
import type { CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import {
	captureFeedHealth,
	feedIsStale,
	feedRetained,
	type FeedHealth,
} from '#lib/live/feedHealth.ts';
import { captureAge, captureCadence, captureFacts, healthFeedName } from '#lib/site/presenter.ts';
import { choose } from '../record/recordText.ts';

export interface DataHealthFeedRow {
	readonly id: string;
	readonly label: string;
	readonly age: string;
	readonly cadence: string;
	readonly state: string;
	readonly facts: string | null;
}

export interface DataHealthReading {
	readonly rows: DataHealthFeedRow[];
	readonly freshCount: number;
	readonly lateNames: string[];
	readonly lastCapture: string | null;
}

function feedStateLabel(health: FeedHealth, age: string | null, locale: Locale): string {
	const t = (en: string, fr: string) => choose(locale, en, fr);
	switch (health.state) {
		case 'live':
			return t('Fresh', 'À jour');
		case 'stale':
			return age
				? t(`Late: last received ${age}`, `En retard\u00a0: dernière réception ${age}`)
				: t('Late', 'En retard');
		case 'refresh-unavailable':
		case 'retrying':
			return t('Refresh unavailable', 'Actualisation indisponible');
		case 'failed-no-data':
			return t('No live data', 'Aucune donnée en direct');
		case 'not-tracked':
			return t('Transit did not track this feed', 'Transit n’a pas suivi ce flux');
		case 'never-loaded':
			return t('Unknown', 'Inconnu');
	}
}

/**
 * Each captured feed's state and table row on Data health, read once from `captureFeedHealth`
 * so the status table agrees with the live pages on what counts as fresh, late or unavailable.
 */
export function readDataHealthFeeds(
	snapshot: CaptureSnapshot | null,
	now: number,
	locale: Locale,
): DataHealthReading {
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const unknown = t('Unknown', 'Inconnu');
	const notMeasured = t('Not measured', 'Non mesuré');
	const entries = Object.entries(snapshot?.feeds ?? {}).map(([id, feed]) => {
		const name = healthFeedName(feed.family, locale);
		const age = captureAge(feed.captured_at, now, locale);
		const cadence = captureCadence(feed.expected_every_seconds, locale);
		const health = captureFeedHealth(feed, now, { publishedAt: snapshot?.published_at });
		return {
			id,
			name,
			age,
			cadence,
			health,
			capturedAt: feed.captured_at,
		};
	});
	const lastCapture =
		entries
			.flatMap((entry) => entry.capturedAt ?? [])
			.sort((left, right) => Date.parse(left) - Date.parse(right))
			.at(-1) ?? null;
	return {
		rows: entries.map(({ id, name, age, cadence, health }) => ({
			id: 'feed:' + id,
			label: name,
			age: age ?? unknown,
			cadence: cadence ?? notMeasured,
			state: feedStateLabel(health, age, locale),
			facts: captureFacts(health.state === 'stale' ? null : age, cadence, null, locale),
		})),
		freshCount: entries.filter(({ health }) => health.state === 'live').length,
		lateNames: entries
			.filter(({ health }) => feedRetained(health) && feedIsStale(health))
			.map(({ name }) => name),
		lastCapture,
	};
}
