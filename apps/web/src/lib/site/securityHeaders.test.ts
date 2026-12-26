import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import boot from '@yesid/ui/boot.json';
import { SECURITY_HEADERS } from '@yesid/seo-kit/headers';

import config, { cspDirectives, reloadNoticeHash } from '../../../kit.config.js';
import { DOCUMENT_SECURITY_HEADERS } from './securityHeaders';

function parseHeadersFileGlobBlock(): Record<string, string> {
	const text = readFileSync(resolve(process.cwd(), '_headers'), 'utf-8');
	const lines = text.split('\n');
	const out: Record<string, string> = {};
	let inGlob = false;
	for (const line of lines) {
		if (line.startsWith('#')) continue;
		if (/^\S/.test(line)) {
			inGlob = line.trim() === '/*';
			continue;
		}
		if (!inGlob) continue;
		const [, name, value] = line.match(/^\s+([A-Za-z-]+):\s*(.+)$/) ?? [];
		if (name && value) out[name.toLowerCase()] = value.trim();
	}
	return out;
}

// SvelteKit's serialization: keywords and hashes are quoted, hosts and schemes are not.
function serialize(directives: object): string {
	return Object.entries(directives)
		.map(([name, sources]) =>
			[
				name,
				...(Array.isArray(sources)
					? sources.map((source: string) =>
							/^([a-z-]+|sha256-.+)$/.test(source) ? `'${source}'` : source,
						)
					: []),
			].join(' '),
		)
		.join('; ');
}

describe('document security headers', () => {
	it('sends every package header, with geolocation allowed for the map', () => {
		for (const name of Object.keys(SECURITY_HEADERS)) {
			expect(DOCUMENT_SECURITY_HEADERS).toHaveProperty(name);
		}
		expect(DOCUMENT_SECURITY_HEADERS['Permissions-Policy']).toContain('geolocation=(self)');
	});

	it('omits Cross-Origin-Resource-Policy (it would break social OG scrapes)', () => {
		expect(DOCUMENT_SECURITY_HEADERS['Cross-Origin-Resource-Policy']).toBeUndefined();
	});
});

describe('content security policy', () => {
	it('uses per-response nonces or prerendered hashes and lists the allowed origins', () => {
		const csp = config.csp;
		expect(csp?.mode).toBe('auto');
		expect(csp?.directives?.['script-src']).toEqual([
			'self',
			boot.hash,
			boot.announcementHash,
			reloadNoticeHash,
			'wasm-unsafe-eval',
			'https://static.cloudflareinsights.com',
		]);
		expect(csp?.directives?.['connect-src']).toEqual([
			'self',
			'https://data.yesid.dev',
			'https://data1.yesid.dev',
			'https://cdn.jsdelivr.net',
			'https://extensions.duckdb.org',
			'https://cloudflareinsights.com',
			'https://protomaps.github.io',
		]);
		expect(csp?.directives?.['img-src']).toEqual([
			'self',
			'data:',
			'blob:',
			'https://protomaps.github.io',
		]);
		expect(csp?.directives?.['worker-src']).toEqual(['self', 'blob:']);
	});
});

describe('drift gate / _headers /* block matches kit.config.js and the document headers', () => {
	const fileHeaders = parseHeadersFileGlobBlock();

	it('asset CSP is the document policy, with the script that gives the offline page its language', () => {
		const page = readFileSync(resolve(process.cwd(), 'static/offline.html'), 'utf-8');
		const [, script, ...others] = page.replaceAll('\r\n', '\n').split('<script>');
		expect(others).toEqual([]);
		const [source] = script!.split('</script>');
		const hash = createHash('sha256').update(source!).digest('base64');
		expect(fileHeaders['content-security-policy']).toBe(serialize(cspDirectives(`sha256-${hash}`)));
	});

	it('asset non-CSP headers equal the document headers', () => {
		for (const [name, value] of Object.entries(DOCUMENT_SECURITY_HEADERS)) {
			expect(fileHeaders[name.toLowerCase()], name).toBe(value);
		}
	});
});
