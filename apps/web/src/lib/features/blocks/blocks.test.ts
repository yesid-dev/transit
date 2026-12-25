import { describe, expect, it } from 'vitest';
import {
	formatBlockTrackingBanner,
	formatBlocksReason,
	formatDelaySeconds,
	formatDelaySpan,
	formatLayoverSeconds,
	formatTripState,
} from './blocks.ts';

describe('blocks helpers', () => {
	it('formats delays, layovers, trip states and bilingual honesty notices cleanly', () => {
		expect(formatDelaySeconds(0, 'en')).toBe('On time');
		expect(formatDelaySeconds(240, 'en')).toBe('+4 min');
		expect(formatDelaySeconds(null, 'fr')).toBe('Non observé');
		expect(formatDelaySpan(60, 420, 'en')).toBe('+1 min → +7 min');
		expect(formatLayoverSeconds(null, 'en')).toBe('No earlier trip');
		expect(formatLayoverSeconds(600, 'en')).toBe('10 min');
		expect(formatLayoverSeconds(-120, 'fr')).toContain('Chevauchement');
		expect(formatTripState('cancelled', 'fr')).toBe('Annulé');
		expect(formatBlocksReason('requires_v13', 'en')).toContain('transitstats.ca has no blocks');
		expect(formatBlockTrackingBanner('not_published', 'fr')).toContain('blocs de service');
		// A gap of the agency names it, and says no field name.
		const agency = { name: 'Example Transit', frenchOf: 'd’Example Transit' };
		expect(formatBlockTrackingBanner('not_published', 'en', agency)).toMatch(/^Example Transit /u);
		expect(formatBlocksReason('blocks_not_published', 'fr', agency)).toMatch(
			/^Example Transit n’a pas/u,
		);
		expect(formatBlocksReason('blocks_not_published', 'en', agency)).not.toMatch(
			/GTFS|block_id|ID/u,
		);
		expect(formatBlockTrackingBanner('published', 'en')).toBeNull();
	});
});
