import { describe, expect, it } from 'vitest';
import {
	LiveStatusCodeSchema,
	OccupancyCodeSchema,
	SeverityCodeSchema,
} from '#lib/schemas/index.ts';
import { STATUS_LABELS, OCCUPANCY_LABELS, SEVERITY_LABELS } from './enumLabels';

const LOCALES = ['en', 'fr'] as const;

describe('enumLabels — one bilingual vocabulary, exact enum coverage', () => {
	it('STATUS_LABELS covers exactly the Live statuses in every locale', () => {
		const codes = [...LiveStatusCodeSchema.options].sort();
		for (const loc of LOCALES) {
			expect(Object.keys(STATUS_LABELS[loc]).sort()).toEqual(codes);
		}
	});

	it('OCCUPANCY_LABELS keys === OccupancyCodeSchema.options for every locale', () => {
		const codes = [...OccupancyCodeSchema.options].sort();
		for (const loc of LOCALES) {
			expect(Object.keys(OCCUPANCY_LABELS[loc]).sort()).toEqual(codes);
		}
	});

	it('SEVERITY_LABELS keys === SeverityCodeSchema.options for every locale', () => {
		const codes = [...SeverityCodeSchema.options].sort();
		for (const loc of LOCALES) {
			expect(Object.keys(SEVERITY_LABELS[loc]).sort()).toEqual(codes);
		}
	});

	it('every label is a non-empty string', () => {
		for (const loc of LOCALES) {
			for (const v of [
				...Object.values(STATUS_LABELS[loc]),
				...Object.values(OCCUPANCY_LABELS[loc]),
				...Object.values(SEVERITY_LABELS[loc]),
			]) {
				expect(v.trim().length).toBeGreaterThan(0);
			}
		}
	});
});
