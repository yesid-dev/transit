import { expect, it } from 'vitest';
import { isMapRecordState, MAP_RECORD_STATE, mapRecordAnswer } from './recordMapAnswer';

it('accepts every named Record state and nothing else read off a map feature', () => {
	for (const state of Object.values(MAP_RECORD_STATE)) expect(isMapRecordState(state)).toBe(true);
	for (const value of [4, -1, 1.5, '3', null, undefined, Number.NaN, {}]) {
		expect(isMapRecordState(value)).toBe(false);
	}
});

it('reads late stops with or without the days left out for low coverage', () => {
	const answer = { measure: 'late', stop: ['a'], value: [333], sample: [60], state: [3] };
	const older = { days_measured: ['2026-11-12'], days_not_measured: [] };
	expect(mapRecordAnswer.parse({ ...answer, evidence: older }).evidence).toEqual(older);

	const newer = {
		...older,
		days_included: ['2026-11-12'],
		days_excluded_low_coverage: ['2026-11-13'],
	};
	const hours_covered = { covered: 2, scheduled: 2, share: 1 };
	expect(
		mapRecordAnswer.parse({ ...answer, evidence: { ...newer, hours_covered } }).evidence,
	).toEqual(newer);
});
