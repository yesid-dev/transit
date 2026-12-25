import { describe, expect, it } from 'vitest';
import { DEFAULT_SITE_ORIGIN } from './address.ts';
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
		}
	});

	it('names the main address and links to it in the reader’s language', () => {
		for (const locale of ['en', 'fr'] as const)
			expect(stagingNotice[locale].message).toContain(new URL(DEFAULT_SITE_ORIGIN).host);
		expect(stagingNotice.en.href).toBe(`${DEFAULT_SITE_ORIGIN}/`);
		expect(stagingNotice.fr.href).toBe(`${DEFAULT_SITE_ORIGIN}/fr`);
	});
});
