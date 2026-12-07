import { expect, it } from 'vitest';
import { isMapRecordState, MAP_RECORD_STATE } from './recordMapAnswer';

it('accepts every named Record state and nothing else read off a map feature', () => {
	for (const state of Object.values(MAP_RECORD_STATE)) expect(isMapRecordState(state)).toBe(true);
	for (const value of [4, -1, 1.5, '3', null, undefined, Number.NaN, {}]) {
		expect(isMapRecordState(value)).toBe(false);
	}
});
