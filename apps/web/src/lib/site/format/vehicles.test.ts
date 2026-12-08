import { describe, expect, it } from 'vitest';
import { shownVehicleName, vehicleLabelText } from './vehicles.ts';

describe('vehicleLabelText', () => {
	it('trims published labels and treats blank or missing labels as null', () => {
		expect(vehicleLabelText('1204')).toBe('1204');
		expect(vehicleLabelText(' 1204 ')).toBe('1204');
		expect(vehicleLabelText('')).toBeNull();
		expect(vehicleLabelText('   ')).toBeNull();
		expect(vehicleLabelText(null)).toBeNull();
		expect(vehicleLabelText(undefined)).toBeNull();
	});
});

describe('shownVehicleName', () => {
	const feedCode = '5af54e49-d005-4cbf-90e4-bc42b52593ad';

	it('prefers a non-empty published label, even when the id is a feed code', () => {
		expect(shownVehicleName('1204', feedCode)).toBe('1204');
		expect(shownVehicleName(' 1204 ', '40061')).toBe('1204');
	});

	it('falls back to a painted vehicle number when the label is absent or blank', () => {
		expect(shownVehicleName(undefined, '40061')).toBe('40061');
		expect(shownVehicleName(null, '40061')).toBe('40061');
		expect(shownVehicleName('', '40061')).toBe('40061');
		expect(shownVehicleName('   ', '40061')).toBe('40061');
	});

	it('returns null when the label is absent or blank and the id is a feed code or empty', () => {
		expect(shownVehicleName(undefined, feedCode)).toBeNull();
		expect(shownVehicleName(null, feedCode)).toBeNull();
		expect(shownVehicleName('', feedCode)).toBeNull();
		expect(shownVehicleName('   ', feedCode)).toBeNull();
		expect(shownVehicleName(undefined, undefined)).toBeNull();
		expect(shownVehicleName('', '')).toBeNull();
	});
});
