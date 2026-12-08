import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { afterEach, beforeEach, expect, it } from 'vitest';
import RailCard from './RailCard.svelte';

const children = createRawSnippet(() => ({
	render: () => '<button type="button">Weekdays</button>',
}));

beforeEach(() => localStorage.clear());
afterEach(() => {
	cleanup();
	localStorage.clear();
});

function card(props: { summary?: string; persistKey?: string } = {}) {
	return render(RailCard, { props: { label: 'Days', children, ...props } });
}

it('starts open as a named group of the rail, like ControlsRail', () => {
	card({ summary: 'Weekdays' });
	const group = screen.getByRole('group', { name: 'Days' });
	expect(group).toHaveAttribute('data-slot', 'controls-rail');
	const toggle = screen.getByRole('button', { name: /Days/ });
	expect(toggle).toHaveAttribute('aria-expanded', 'true');
	const body = document.getElementById(toggle.getAttribute('aria-controls')!);
	expect(body).not.toBeNull();
	expect(body).not.toHaveAttribute('hidden');
	expect(screen.getByRole('button', { name: 'Weekdays' })).toBeVisible();
	// The choice is in view, so the summary is not repeated beside the label.
	expect(group.querySelector('[data-slot="rail-card-summary"]')).toBeNull();
});

it('closes to its label and the active choice, and opens again', async () => {
	card({ summary: 'Weekdays' });
	const toggle = screen.getByRole('button', { name: /Days/ });
	await fireEvent.click(toggle);
	expect(toggle).toHaveAttribute('aria-expanded', 'false');
	const body = document.getElementById(toggle.getAttribute('aria-controls')!)!;
	expect(body).toHaveAttribute('hidden');
	expect(screen.queryByRole('button', { name: 'Weekdays' })).toBeNull();
	expect(toggle).toHaveTextContent('Weekdays');
	expect(screen.getByRole('group', { name: 'Days' })).toHaveAttribute('data-state', 'closed');

	await fireEvent.click(toggle);
	expect(toggle).toHaveAttribute('aria-expanded', 'true');
	expect(body).not.toHaveAttribute('hidden');
});

it('remembers the reader’s choice under its key', async () => {
	const first = card({ persistKey: 'transit:rail-days' });
	await fireEvent.click(screen.getByRole('button', { name: /Days/ }));
	expect(localStorage.getItem('transit:rail-days')).toBe('false');
	first.unmount();

	card({ persistKey: 'transit:rail-days' });
	// Open on the first paint, then the saved choice applies.
	await Promise.resolve();
	expect(screen.getByRole('button', { name: /Days/ })).toHaveAttribute('aria-expanded', 'false');
});

it('stays usable when storage refuses', async () => {
	const setItem = Storage.prototype.setItem;
	Storage.prototype.setItem = () => {
		throw new Error('blocked');
	};
	try {
		card({ persistKey: 'transit:rail-days' });
		const toggle = screen.getByRole('button', { name: /Days/ });
		await fireEvent.click(toggle);
		expect(toggle).toHaveAttribute('aria-expanded', 'false');
	} finally {
		Storage.prototype.setItem = setItem;
	}
});

it('follows an open state held outside and shows plain detail inside the toggle', async () => {
	const meta = createRawSnippet(() => ({ render: () => '<span>12</span>' }));
	const view = render(RailCard, { props: { label: 'Quebec', children, meta, open: false } });
	const toggle = screen.getByRole('button', { name: /Quebec/ });
	expect(toggle).toHaveAttribute('aria-expanded', 'false');
	expect(toggle).toHaveTextContent('12');
	expect(screen.queryByRole('button', { name: 'Weekdays' })).toBeNull();

	await view.rerender({ open: true });
	expect(toggle).toHaveAttribute('aria-expanded', 'true');
	expect(toggle).toHaveTextContent('12');
	expect(screen.getByRole('button', { name: 'Weekdays' })).toBeVisible();
});

it('keeps a header action outside the toggle and in view while closed', async () => {
	const action = createRawSnippet(() => ({
		render: () => '<select aria-label="Mode"><option>All</option></select>',
	}));
	render(RailCard, { props: { label: 'View', children, action } });
	const toggle = screen.getByRole('button', { name: /View/ });
	const mode = screen.getByRole('combobox', { name: 'Mode' });
	expect(toggle.contains(mode)).toBe(false);
	await fireEvent.click(toggle);
	expect(toggle).toHaveAttribute('aria-expanded', 'false');
	expect(mode).toBeVisible();
});

it('takes the new key’s saved choice, or opens, when its key changes', async () => {
	localStorage.setItem('transit:rail-a', 'false');
	localStorage.setItem('transit:rail-c', 'false');
	const { rerender } = card({ persistKey: 'transit:rail-a' });
	const toggle = screen.getByRole('button', { name: /Days/ });
	expect(toggle).toHaveAttribute('aria-expanded', 'false');
	// Nothing saved under the new key: the card opens instead of keeping the old key's state.
	await rerender({ persistKey: 'transit:rail-b' });
	expect(toggle).toHaveAttribute('aria-expanded', 'true');
	await rerender({ persistKey: 'transit:rail-c' });
	expect(toggle).toHaveAttribute('aria-expanded', 'false');
	expect(localStorage.getItem('transit:rail-b')).toBeNull();
});
