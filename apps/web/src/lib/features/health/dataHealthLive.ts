import type { Locale } from '#lib/i18n/index.ts';
import type { CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
import {
	captureFeedHealth,
	feedAge,
	feedIsStale,
	feedRetained,
	type FeedHealth,
} from '#lib/live/feedHealth.ts';
import { pauseNotice, type PauseNotice } from '#lib/live/liveNotice.ts';
import {
	captureAge,
	captureCadence,
	captureFacts,
	healthFeedName,
	liveDataPausedStatus,
	type PausePlace,
} from '#lib/site/presenter.ts';
import { formatRelativeSeconds } from '#lib/utils/time.ts';
import { choose } from '../record/recordText.ts';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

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
	readonly pausedCount: number;
	readonly paused: PauseNotice | null;
	readonly lateNames: string[];
	readonly lastCapture: string | null;
}

function feedStateLabel(health: FeedHealth, locale: Locale, place?: PausePlace | null): string {
	const t = (en: string, fr: string) => choose(locale, en, fr);
	switch (health.state) {
		case 'live':
			return t('Fresh', 'À jour');
		case 'paused':
			return liveDataPausedStatus(health.pause, locale, place);
		case 'stale': {
			const age = feedAge(health);
			if (!age) return t('Update time unknown', 'Heure de mise à jour inconnue');
			const received = formatRelativeSeconds(age.seconds, locale).replace(/\bminutes?\b/u, 'min');
			return t(
				`Late: last updated ${received}`,
				`En retard\u00a0: dernière mise à jour ${received}`,
			);
		}
		case 'refresh-unavailable':
		case 'retrying':
			return t('Refresh unavailable', 'Actualisation indisponible');
		case 'failed-no-data':
			return t('No live data', 'Aucune donnée en direct');
		case 'not-tracked':
			return t(`${PRODUCT_NAME} did not track this feed`, `${PRODUCT_NAME} n’a pas suivi ce flux`);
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
	place?: PausePlace | null,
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
	const healthList = entries.map(({ health }) => health);
	return {
		rows: entries.map(({ id, name, age, cadence, health }) => ({
			id: 'feed:' + id,
			label: name,
			age: age ?? unknown,
			cadence: cadence ?? notMeasured,
			state: feedStateLabel(health, locale, place),
			facts: captureFacts(
				health.state === 'stale' && feedAge(health) != null ? null : age,
				cadence,
				null,
				locale,
			),
		})),
		freshCount: entries.filter(({ health }) => health.state === 'live').length,
		pausedCount: entries.filter(({ health }) => health.state === 'paused').length,
		paused: pauseNotice(healthList, locale, place),
		lateNames: entries
			.filter(
				({ health }) => feedRetained(health) && feedIsStale(health) && feedAge(health) != null,
			)
			.map(({ name }) => name),
		lastCapture,
	};
}
