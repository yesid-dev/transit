import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProviderFile } from './provider-file';

const labels = {
	en: { city: 'Exampleville', operator: 'EVT' },
	fr: { city: 'Exampleville', operator: 'EVT' },
};
const declaration = { declaration: 2, id: 'fixture_city', stage: 'candidate', labels };
const expected = { id: 'fixture_city', active: false, publicEnabled: false, labels };
function read(payload: unknown, name = 'fixture_city.yaml') {
	const dir = mkdtempSync(join(tmpdir(), 'provider-file-'));
	try {
		const path = join(dir, name);
		writeFileSync(path, typeof payload === 'string' ? payload : JSON.stringify(payload));
		return readProviderFile(path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
test('reads a declaration: 2 provider file', () => {
	expect(read(declaration)).toEqual(expected);
});
for (const [stage, active, publicEnabled] of [
	['candidate', false, false],
	['capturing', true, false],
	['public', true, true],
] as const) {
	test(`projects ${stage}`, () => {
		expect(read({ ...declaration, stage })).toEqual({ ...expected, active, publicEnabled });
	});
}
for (const payload of [
	{ ...declaration, declaration: 3 },
	{ ...declaration, declaration: undefined },
	{ ...declaration, stage: 'unknown' },
	{ ...declaration, id: 'other' },
	{ provider: { provider_id: 'fixture_city', is_active: true }, public: { enabled: true } },
	{ ...declaration, stage: 'public', labels: undefined },
	'id: [private-payload',
]) {
	test('refuses invalid or legacy input safely', () => {
		expect(() => read(payload)).toThrow('fixture_city.yaml: invalid provider file');
	});
}
test('returns only the build projection', () => {
	expect(read({ ...declaration, feeds: [{ auth: 'private-payload' }] })).toEqual(expected);
	expect(read({ ...declaration, name: 'Exampleville Transit Service' })).toEqual({
		...expected,
		name: 'Exampleville Transit Service',
	});
});
