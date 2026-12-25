import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { footerCopy } from './footer.copy.ts';

const README = resolve(import.meta.dirname, '../../../../../../README.md');

it('the README opens and closes its paragraph on the code with the sentences of the footer', () => {
	const { before, link, after } = footerCopy.en.aiNote;
	const [opening, closing] = (before + link + after).split(/(?=Happy)/);
	const paragraphs = readFileSync(README, 'utf8')
		.split('\n\n')
		.map((text) => text.replace(/\s+/g, ' ').trim());
	const [paragraph, ...others] = paragraphs.filter((text) => text.startsWith(opening!));
	expect(others).toEqual([]);
	expect(paragraph!.endsWith(' ' + closing!)).toBe(true);
});
