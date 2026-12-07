import { fireEvent, render, screen, within } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import type { MethodEntry } from '#lib/server/engine.ts';
import catalog from '../../../../e2e/method-catalog.json';
import MethodCard from './MethodCard.svelte';
import { buildMethodViews, methodGroups } from './methodCatalogText.ts';
import { defined } from '../../../tests/defined.ts';

const fixtureDelay = catalog.find(({ id }) => id === 'fixture_delay') as MethodEntry;

it('renders a multi-measure family card, invokes disclosure callbacks, and jumps on shared links', async () => {
	const entries: MethodEntry[] = [
		{ ...fixtureDelay, id: 'on_time' },
		{ ...fixtureDelay, id: 'early' },
		{ ...fixtureDelay, id: 'late' },
	];
	const { groups } = methodGroups(entries, 'en');
	const views = buildMethodViews(groups, 'en');
	const earlyLate = views.find((view) => view.group.id === 'early-late')!;
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const onDisclosureChange = vi.fn();
	const onJump = vi.fn();

	render(MethodCard, {
		view: earlyLate,
		byId,
		locale: 'en',
		permalinkLabel: 'Link to this section',
		openDisclosures: {},
		onDisclosureChange,
		onJump,
		showSeparator: true,
	});

	const family = document
		.getElementById('early-late')!
		.closest<HTMLElement>('[data-method-disclosure]')!;
	expect(family).toHaveAttribute('data-method-disclosure', 'early-late');
	expect(within(family).getByRole('heading', { level: 3, name: 'Early share' })).toBeVisible();
	expect(within(family).getByRole('heading', { level: 3, name: 'Late share' })).toBeVisible();

	const sharedLink = defined(
		within(family).getAllByRole('link', { name: 'the on-time share' })[0],
		'the shared measure link',
	);
	await fireEvent.click(sharedLink, { ctrlKey: true });
	expect(onJump).not.toHaveBeenCalled();
	await fireEvent.click(sharedLink);
	expect(onJump).toHaveBeenCalledWith('on_time');

	const familyTrigger = within(family).getByRole('button', { name: 'Early and late' });
	await fireEvent.click(familyTrigger);
	expect(onDisclosureChange).toHaveBeenCalledWith('early-late', false);
});

it('maps the on_time family id to family-on_time with localized heading', () => {
	const entries: MethodEntry[] = [{ ...fixtureDelay, id: 'on_time' }];
	const { groups } = methodGroups(entries, 'fr');
	const views = buildMethodViews(groups, 'fr');
	const byId = new Map(entries.map((entry) => [entry.id, entry]));

	render(MethodCard, {
		view: defined(views[0], 'the first method view'),
		byId,
		locale: 'fr',
		permalinkLabel: 'Lien vers cette section',
		openDisclosures: {},
		onDisclosureChange: vi.fn(),
		onJump: vi.fn(),
	});

	const heading = screen.getByRole('heading', { level: 3, name: 'Ponctualité' });
	expect(heading).toHaveAttribute('id', 'family-on_time');
	expect(heading.closest('[data-method-disclosure]')).toHaveAttribute(
		'data-method-disclosure',
		'family-on_time',
	);
});
