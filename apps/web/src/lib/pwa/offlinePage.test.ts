import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import tokens from '@yesid/tokens/tokens.json';
import { PRODUCT_NAME } from '#lib/site/deployment.ts';

const page = readFileSync(new URL('../../../static/offline.html', import.meta.url), 'utf8');

it('gives each language its own heading and retry action', () => {
	expect(page).toContain('<h1>Vous êtes hors ligne</h1>');
	expect(page).toContain('le bilan du service');
	expect(page).toContain('<a href="">Réessayer</a>');
	expect(page).toContain('<h1>You are offline</h1>');
	expect(page).toContain('<a href="">Try again</a>');
	expect(page).toContain('document.documentElement.lang');
	expect(page).toContain('prefers-color-scheme');
});

it('names the site in the title and the text of each language', () => {
	expect(page).toContain(`<title>Offline · ${PRODUCT_NAME}</title>`);
	expect(page).toContain(`document.title = "Hors ligne · ${PRODUCT_NAME}"`);
	expect(page).toContain(`<p>${PRODUCT_NAME} needs a connection`);
	expect(page).toContain(`<p>${PRODUCT_NAME} a besoin d’une connexion`);
});

it('opens with the mark, its dot in the brand orange of each theme', () => {
	const [, label, drawn] = /<p class="mark" role="img" aria-label="([^"]+)">(.+)<\/p>/.exec(page)!;
	expect(label).toBe(PRODUCT_NAME);
	expect(drawn).toBe(PRODUCT_NAME.replace('.', '<span>.</span>'));
	const dots = [...page.matchAll(/--mark-dot: (#[0-9a-f]{6});/g)].map(([, colour]) => colour);
	const orange = (theme: 'dark' | 'light') => tokens.color[theme].primary.$value.toLowerCase();
	expect(dots).toEqual([orange('dark'), orange('light')]);
});
