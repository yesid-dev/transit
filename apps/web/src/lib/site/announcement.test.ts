import { describe, expect, it } from 'vitest';
import { announcement, siteBanner, stagingNotice } from './announcement.ts';

describe('siteBanner', () => {
	it('shows the staging notice on staging, whatever the announcement says', () => {
		expect(siteBanner('staging')).toBe(stagingNotice);
	});

	it('never shows the staging notice on production', () => {
		for (const stage of ['', undefined, 'production']) {
			expect(siteBanner(stage)).toBe(announcement.enabled ? announcement : undefined);
		}
	});

	it('keeps the staging notice to one line in each language', () => {
		for (const locale of ['en', 'fr'] as const) {
			expect(stagingNotice[locale].message).not.toMatch(/\n/);
			expect(stagingNotice[locale].href).toMatch(/^https:\/\/transit\.yesid\.dev\//);
		}
	});
});
