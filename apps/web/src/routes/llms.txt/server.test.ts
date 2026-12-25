import { describe, expect, it } from 'vitest';
import { DEFAULT_SITE_ORIGIN } from '#lib/site/address.ts';
import { GET } from './+server';

const read = (origin: string) =>
	GET({ url: new URL('/llms.txt', origin) } as Parameters<typeof GET>[0]);

describe('llms.txt', () => {
	it('can be kept for hours on the main address', async () => {
		const response = await read(DEFAULT_SITE_ORIGIN);
		expect(response.headers.get('cache-control')).toBe('public, max-age=3600, s-maxage=14400');
		expect(await response.text()).toContain(`${DEFAULT_SITE_ORIGIN}/search`);
	});

	it.each(['https://transit1.yesid.dev', 'https://pr-7-transit-web-staging.example.workers.dev'])(
		'is never kept on %s, which must not be indexed',
		async (origin) => {
			expect((await read(origin)).headers.get('cache-control')).toBe('no-store');
		},
	);
});
