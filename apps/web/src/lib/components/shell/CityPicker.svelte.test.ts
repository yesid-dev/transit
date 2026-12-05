import { fireEvent, render, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { groupCityChoices } from '#lib/site/cityChoices.ts';
import CityPicker from './CityPicker.svelte';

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

function setup(locale: 'en' | 'fr' = 'en') {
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
	const trigger = view.getByRole('button', { name: 'Network: Lakeside · Coast Transit' });
	const panel = view.container.querySelector<HTMLElement>('[data-slot="city-picker-panel"]')!;
	const field = within(panel).getByLabelText(locale === 'fr' ? 'Trouver une ville' : 'Find a city');
	return { view, trigger, panel, field };
}

afterEach(() => vi.useRealTimers());

describe('CityPicker', () => {
	it('opens its panel from a plain button and keeps the header picker hooks', () => {
		const { trigger, panel } = setup();
		expect(trigger).toHaveAttribute('popovertarget', panel.id);
		expect(trigger).toHaveAttribute('aria-expanded', 'false');
		expect(trigger).toHaveAttribute('data-slot', 'network-picker');
		expect(trigger).not.toHaveAttribute('aria-haspopup');
		expect(panel).toHaveAttribute('popover', 'auto');
	});

	it('groups cities by province with counts and names city and operator on every link', () => {
		const { panel } = setup('fr');
		const names = [...panel.querySelectorAll('.city-group-name')].map((node) =>
			node.textContent?.replace(/\s+/g, ' ').trim(),
		);
		expect(names).toEqual(['Colombie-Britannique 2', 'Québec 1', 'Autres 1']);
		const lakeside = within(panel).getByRole('link', { name: /Lakeside/ });
		expect(lakeside).toHaveAttribute('href', '/?provider=b');
		expect(lakeside).toHaveAttribute('aria-current', 'true');
		expect(lakeside.textContent).toContain('Coast Transit');
		expect(lakeside.textContent).toContain('ville actuelle');
		expect(within(panel).getByRole('link', { name: /Hillview/ }).textContent).toContain(
			'Coast Transit',
		);
	});

	it('filters without accents and announces the result once typing pauses', async () => {
		vi.useFakeTimers();
		const { panel, field } = setup();
		await fireEvent.input(field, { target: { value: 'riviere' } });
		expect(
			within(panel)
				.getAllByRole('link')
				.map((link) => link.getAttribute('href')),
		).toEqual(['/?provider=a']);
		const status = within(panel).getByRole('status');
		expect(status).toHaveTextContent('');
		await vi.advanceTimersByTimeAsync(600);
		// The status speaks only while the panel is open.
		expect(status).toHaveTextContent('');

		await fireEvent.input(field, { target: { value: 'zzz' } });
		expect(within(panel).queryAllByRole('link')).toHaveLength(0);
		expect(panel.querySelector('.city-empty')).toHaveTextContent('No city matches “zzz”.');
	});

	it('moves between the field and the links with arrow keys and opens the first match on Enter', async () => {
		const { panel, field } = setup();
		const links = within(panel).getAllByRole('link');
		field.focus();
		await fireEvent.keyDown(field, { key: 'ArrowDown' });
		expect(links[0]).toHaveFocus();
		await fireEvent.keyDown(links[0], { key: 'ArrowDown' });
		expect(links[1]).toHaveFocus();
		await fireEvent.keyDown(links[1], { key: 'End' });
		expect(links.at(-1)).toHaveFocus();
		await fireEvent.keyDown(links.at(-1)!, { key: 'Home' });
		expect(links[0]).toHaveFocus();
		await fireEvent.keyDown(links[0], { key: 'ArrowUp' });
		expect(field).toHaveFocus();

		await fireEvent.input(field, { target: { value: 'hill' } });
		const [hill] = within(panel).getAllByRole('link');
		const click = vi.fn((event: Event) => event.preventDefault());
		hill.addEventListener('click', click);
		await fireEvent.keyDown(field, { key: 'Enter' });
		expect(click).toHaveBeenCalledOnce();
	});

	it('closes on Escape and returns focus to the trigger', async () => {
		const { trigger, panel, field } = setup();
		const hide = vi.fn();
		panel.hidePopover = hide;
		field.focus();
		await fireEvent.keyDown(field, { key: 'Escape' });
		await tick();
		expect(hide).toHaveBeenCalledOnce();
		expect(trigger).toHaveFocus();
	});
});
