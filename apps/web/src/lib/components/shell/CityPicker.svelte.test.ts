import { fireEvent, render, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupCityChoices } from '#lib/site/cityChoices.ts';
import CityPicker from './CityPicker.svelte';
import { defined } from '../../../tests/defined.ts';

// Invented cities; two share an operator so each choice must name both.
const groups = (locale: 'en' | 'fr') =>
	groupCityChoices(
		[
			{
				id: 'a',
				city: 'Rivière-Nord',
				operator: 'Réseau Nord',
				href: '/?provider=a',
				geocode_context: 'Rivière-Nord, Québec',
			},
			{
				id: 'b',
				city: 'Lakeside',
				operator: 'Coast Transit',
				href: '/?provider=b',
				geocode_context: 'Lakeside, British Columbia',
			},
			{
				id: 'c',
				city: 'Hillview',
				operator: 'Coast Transit',
				href: '/?provider=c',
				geocode_context: 'Hillview, British Columbia',
			},
			{
				id: 'd',
				city: 'Elsewhere',
				operator: 'Far Transit',
				href: '/?provider=d',
				geocode_context: null,
			},
		],
		locale,
	);

// Mounted, so the provinces have settled to the current one open and the others closed.
async function setup(locale: 'en' | 'fr' = 'en') {
	const view = render(CityPicker, {
		props: {
			label: 'Network: Lakeside · Coast Transit',
			name: 'Lakeside · Coast Transit',
			code: 'Coast Transit',
			currentId: 'b',
			groups: groups(locale),
			locale,
		},
	});
	await tick();
	const trigger = view.getByRole('button', { name: 'Network: Lakeside · Coast Transit' });
	const panel = view.container.querySelector<HTMLElement>('[data-slot="city-picker-panel"]')!;
	const list = panel.querySelector<HTMLElement>('[data-slot="city-picker-list"]')!;
	const field = within(panel).getByLabelText(locale === 'fr' ? 'Trouver une ville' : 'Find a city');
	const province = (name: RegExp) => within(list).getByRole('button', { name });
	const shownLinks = () =>
		within(panel)
			.queryAllByRole('link')
			.map((link) => link.getAttribute('href'));
	return { view, trigger, panel, list, field, province, shownLinks };
}

async function togglePanel(panel: HTMLElement, state: 'open' | 'closed') {
	const event = new Event('toggle');
	Object.defineProperty(event, 'newState', { value: state });
	panel.dispatchEvent(event);
	await tick();
}

const provinces = (panel: HTMLElement) =>
	[...panel.querySelectorAll<HTMLElement>('[data-city-province]')].map((card) => ({
		name: card.getAttribute('aria-label'),
		count: card.querySelector('[data-slot="badge"]')?.textContent?.trim(),
		open: card.querySelector('button')?.getAttribute('aria-expanded') === 'true',
	}));

afterEach(() => vi.useRealTimers());

describe('CityPicker', () => {
	it('opens its panel from a plain button and keeps the header picker hooks', async () => {
		const { trigger, panel } = await setup();
		expect(trigger).toHaveAttribute('popovertarget', panel.id);
		expect(trigger).toHaveAttribute('aria-expanded', 'false');
		expect(trigger).toHaveAttribute('data-slot', 'network-picker');
		expect(trigger).not.toHaveAttribute('aria-haspopup');
		expect(panel).toHaveAttribute('popover', 'auto');
	});

	it.each([
		['en', '4 cities', ['British Columbia', 'Quebec', 'Other'], /British Columbia 2 cities/],
		['fr', '4 villes', ['Colombie-Britannique', 'Québec', 'Autres'], /Québec 1 ville$/],
	] as const)(
		'shows each province as a rail card with its count, under the total, in %s',
		async (locale, total, names, spoken) => {
			const { panel, list, province } = await setup(locale);
			expect(panel.querySelector('[data-slot="city-picker-count"]')).toHaveTextContent(total);
			expect(provinces(panel).map(({ name, count }) => `${name} ${count}`)).toEqual([
				`${names[0]} 2`,
				`${names[1]} 1`,
				`${names[2]} 1`,
			]);
			for (const card of list.querySelectorAll('[data-city-province]')) {
				expect(card).toHaveAttribute('data-slot', 'controls-rail');
				expect(card).toHaveAttribute('role', 'group');
				// The toggle holds words only: no link or control nested inside the button.
				expect(card.querySelector('button :is(a, button, input, select)')).toBeNull();
			}
			expect(province(spoken)).toHaveAttribute('aria-controls');
		},
	);

	it('opens the province of the current city, closes the others, and follows the toggles', async () => {
		const { panel, province, shownLinks } = await setup();
		expect(provinces(panel).map(({ open }) => open)).toEqual([true, false, false]);
		expect(shownLinks()).toEqual(['/?provider=c', '/?provider=b']);

		await fireEvent.click(province(/Quebec/));
		expect(province(/Quebec/)).toHaveAttribute('aria-expanded', 'true');
		expect(shownLinks()).toEqual(['/?provider=c', '/?provider=b', '/?provider=a']);

		await fireEvent.click(province(/British Columbia/));
		expect(province(/British Columbia/)).toHaveAttribute('aria-expanded', 'false');
		expect(shownLinks()).toEqual(['/?provider=a']);

		// Each opening starts again from the current city's province.
		await togglePanel(panel, 'open');
		expect(provinces(panel).map(({ open }) => open)).toEqual([true, false, false]);
	});

	it('names city and operator on every link and marks the current city as the kit does', async () => {
		const { panel, province } = await setup('fr');
		const lakeside = within(panel).getByRole('link', { name: /Lakeside/ });
		expect(lakeside).toHaveAttribute('href', '/?provider=b');
		expect(lakeside).toHaveAttribute('aria-current', 'page');
		expect(lakeside.textContent).toContain('Coast Transit');
		// A check beside the name, so the current city is not told by colour alone.
		expect(lakeside.querySelector('svg[aria-hidden="true"]')).not.toBeNull();

		const hillview = within(panel).getByRole('link', { name: /Hillview/ });
		expect(hillview).not.toHaveAttribute('aria-current');
		expect(hillview.querySelector('svg')).toBeNull();
		expect(hillview.textContent).toContain('Coast Transit');

		await fireEvent.click(province(/Québec/));
		expect(panel.querySelectorAll('[aria-current]')).toHaveLength(1);
	});

	it('opens every matching province while searching and restores the reader’s choices after', async () => {
		const { panel, field, province, shownLinks } = await setup();
		// The reader closes the current province and opens another before searching.
		await fireEvent.click(province(/British Columbia/));
		await fireEvent.click(province(/Other/));
		expect(provinces(panel).map(({ open }) => open)).toEqual([false, false, true]);

		// Accents are ignored; provinces without a match leave the list.
		await fireEvent.input(field, { target: { value: 'riviere' } });
		expect(provinces(panel)).toEqual([{ name: 'Quebec', count: '1', open: true }]);
		expect(shownLinks()).toEqual(['/?provider=a']);
		expect(panel.querySelector('[data-slot="city-picker-count"]')).toHaveTextContent('1 city');

		await fireEvent.input(field, { target: { value: 'transit' } });
		expect(provinces(panel)).toEqual([
			{ name: 'British Columbia', count: '2', open: true },
			{ name: 'Other', count: '1', open: true },
		]);
		// A province closed during a search opens again for the next query.
		await fireEvent.click(province(/British Columbia/));
		expect(province(/British Columbia/)).toHaveAttribute('aria-expanded', 'false');
		await fireEvent.input(field, { target: { value: 'coast' } });
		expect(provinces(panel)).toEqual([{ name: 'British Columbia', count: '2', open: true }]);

		await fireEvent.input(field, { target: { value: '' } });
		expect(provinces(panel).map(({ open }) => open)).toEqual([false, false, true]);
		expect(panel.querySelector('[data-slot="city-picker-count"]')).toHaveTextContent('4 cities');
	});

	it('announces the result once typing pauses, only while the panel is open', async () => {
		vi.useFakeTimers();
		const { panel, field } = await setup();
		const status = within(panel).getByRole('status');
		expect(within(panel).getAllByRole('status')).toHaveLength(1);

		await fireEvent.input(field, { target: { value: 'riviere' } });
		await vi.advanceTimersByTimeAsync(600);
		expect(status).toHaveTextContent('');

		await fireEvent.input(field, { target: { value: 'zzz' } });
		expect(within(panel).queryAllByRole('link')).toHaveLength(0);
		expect(panel.querySelector('.city-empty')).toHaveTextContent('No city matches “zzz”.');

		await togglePanel(panel, 'open');
		expect((field as HTMLInputElement).value).toBe('');

		await fireEvent.input(field, { target: { value: 'riviere' } });
		await vi.advanceTimersByTimeAsync(400);
		expect(status).toHaveTextContent('');
		await vi.advanceTimersByTimeAsync(150);
		expect(status).toHaveTextContent('1 city');

		await fireEvent.input(field, { target: { value: 'zzz' } });
		await vi.advanceTimersByTimeAsync(550);
		expect(status).toHaveTextContent('No city matches “zzz”.');

		await togglePanel(panel, 'closed');
		expect((field as HTMLInputElement).value).toBe('');
	});

	it('moves between the field, the provinces and the open links with arrow keys', async () => {
		const { panel, field, province } = await setup();
		const links = within(panel).getAllByRole('link');
		const hillview = defined(links[0], 'the first city link');
		const lakeside = defined(links[1], 'the second city link');
		field.focus();
		await fireEvent.keyDown(field, { key: 'ArrowDown' });
		expect(province(/British Columbia/)).toHaveFocus();
		await fireEvent.keyDown(province(/British Columbia/), { key: 'ArrowDown' });
		expect(hillview).toHaveFocus();
		await fireEvent.keyDown(hillview, { key: 'ArrowDown' });
		expect(lakeside).toHaveFocus();
		// The links of a closed province are skipped.
		await fireEvent.keyDown(lakeside, { key: 'ArrowDown' });
		expect(province(/Quebec/)).toHaveFocus();
		await fireEvent.keyDown(province(/Quebec/), { key: 'End' });
		expect(province(/Other/)).toHaveFocus();
		await fireEvent.keyDown(province(/Other/), { key: 'Home' });
		expect(province(/British Columbia/)).toHaveFocus();
		await fireEvent.keyDown(province(/British Columbia/), { key: 'ArrowUp' });
		expect(field).toHaveFocus();

		await fireEvent.input(field, { target: { value: 'hill' } });
		const hill = defined(within(panel).getAllByRole('link')[0], 'the matching city link');
		const click = vi.fn((event: Event) => event.preventDefault());
		hill.addEventListener('click', click);
		await fireEvent.keyDown(field, { key: 'Enter' });
		expect(click).toHaveBeenCalledOnce();
	});

	it('closes on Escape and on plain left-click of a city link, preserving ArrowUp in field', async () => {
		const { trigger, panel, field } = await setup();
		const hide = vi.fn();
		panel.hidePopover = hide;
		field.focus();
		const arrowUp = new KeyboardEvent('keydown', {
			key: 'ArrowUp',
			cancelable: true,
			bubbles: true,
		});
		field.dispatchEvent(arrowUp);
		expect(arrowUp.defaultPrevented).toBe(false);

		const current = within(panel).getByRole('link', { name: /Lakeside/ });
		current.addEventListener('click', (event) => event.preventDefault());
		await fireEvent.click(current, { button: 0 });
		expect(hide).toHaveBeenCalledTimes(1);

		await fireEvent.click(current, { button: 0, ctrlKey: true });
		expect(hide).toHaveBeenCalledTimes(1);

		await fireEvent.keyDown(field, { key: 'Escape' });
		await tick();
		expect(hide).toHaveBeenCalledTimes(2);
		expect(trigger).toHaveFocus();
	});

	it('keeps the search outside the list, the one region that scrolls', async () => {
		const { panel, list, field } = await setup();
		expect(panel.querySelectorAll('[data-slot="city-picker-list"]')).toHaveLength(1);
		expect(list.contains(field)).toBe(false);
		// Every province card sits directly in the list: no scroll wrapper in between or inside.
		const cards = [...panel.querySelectorAll('[data-city-province]')];
		expect(cards.every((card) => card.parentElement === list)).toBe(true);
		expect(panel.querySelector('[data-slot^="scroll-area"]')).toBeNull();
	});
});
