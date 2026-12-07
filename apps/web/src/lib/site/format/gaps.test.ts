import { describe, expect, it } from 'vitest';
import { formatBlockTrackingBanner, formatBlocksReason } from '#lib/features/blocks/blocks.ts';
import { formatFleetSupplyReason } from '#lib/features/fleetSupply/fleetSupply.ts';
import { formatDayReceiptStatus } from '#lib/features/scheduleDiff/scheduleDiff.ts';

// A Record screen with a missing value says whose gap it is: the agency by name, or Transit.
const agency = { name: 'Example Transit', frenchOf: 'de la Société Exemple' };
// Words for how Transit stores its days, which no screen says.
const jargon = /GTFS|block_id|clean|receipt|built|archived|propres?|le reçu|construi|brute/iu;
const dayReasons = [
	'no_manifest',
	'invalid_manifest',
	'file_missing',
	'size_mismatch',
	'no_raw_captures',
	'no_schedule_edition',
	'schedule_archive_unreadable',
];

describe('a service date Transit cannot show', () => {
	it.each(dayReasons)('%s is Transit’s gap on Fleet supply and Blocks', (reason) => {
		for (const locale of ['en', 'fr'] as const) {
			const fleet = formatFleetSupplyReason(reason, locale, agency);
			expect(fleet).toMatch(/Transit/u);
			expect(fleet).not.toMatch(jargon);
			expect(formatBlocksReason(reason, locale, agency)).toBe(fleet);
		}
	});

	it.each(dayReasons)('%s is Transit’s gap on Schedule changes', (reason) => {
		for (const locale of ['en', 'fr'] as const) {
			const status = formatDayReceiptStatus(
				{
					service_date: '2026-10-29',
					day_type: 'weekday',
					cleaning_version: '12',
					schedule_sha256: null,
					status: 'missing',
					reason,
				},
				locale,
			);
			expect(status).toMatch(/Transit/u);
			expect(status).not.toMatch(jargon);
		}
	});

	it('says Transit has no blocks for the date, apart from an agency that publishes none', () => {
		expect(formatBlocksReason('requires_v13', 'en', agency)).toBe(
			'Transit has no blocks for this service date. Look up a vehicle shift by vehicle number or line instead.',
		);
		expect(formatBlockTrackingBanner('not_tracked', 'fr', agency)).toBe(
			'Transit n’a aucun bloc de service pour cette date de service. Les quarts des véhicules sont affichés à la place.',
		);
	});

	it('keeps vehicle positions Transit did not receive as Transit’s gap', () => {
		expect(formatFleetSupplyReason('capture_gap', 'en', agency)).toBe(
			'Transit did not receive vehicle positions for enough of this service date to measure it.',
		);
	});
});

describe('a value the agency does not publish', () => {
	it.each([
		['no_vehicle_positions_feed', 'en', 'Example Transit does not publish vehicle positions.'],
		[
			'no_vehicle_positions_feed',
			'fr',
			'La Société Exemple ne publie pas les positions de ses véhicules.',
		],
		[
			'unstable_vehicle_ids',
			'en',
			'Example Transit’s feed did not give stable vehicle numbers on this service date.',
		],
		[
			'unstable_vehicle_ids',
			'fr',
			'Le flux de la Société Exemple n’a pas fourni de numéros de véhicule stables à cette date de service.',
		],
	] as const)('names the agency for %s (%s)', (reason, locale, sentence) => {
		expect(formatFleetSupplyReason(reason, locale, agency)).toBe(sentence);
	});
});
