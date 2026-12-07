import { render, screen, within } from '@testing-library/svelte';
import { expect, it } from 'vitest';
import StopLadder from './StopLadder.svelte';
import { defined } from '../../../../tests/defined.ts';

it('keeps the ordered ladder, stop links, highlight, and missing readings', () => {
	render(StopLadder, {
		props: {
			label: 'Delay by stop',
			max: 10,
			columns: { stop: 'Stop', value: 'Delay' },
			threshold: { value: 5, label: 'Five-minute threshold' },
			highlight: { fromId: 'first', toId: 'second', label: 'Where delay builds' },
			stops: [
				{
					id: 'first',
					name: 'First stop',
					href: '/first',
					code: '201',
					timingPoint: true,
					value: 7,
					valueLabel: '7 minutes late',
				},
				{
					id: 'second',
					name: 'Second stop',
					value: null,
					valueLabel: 'No value',
					state: 'Too few trips',
				},
			],
		},
	});
	const ladder = screen.getByRole('list', { name: 'Delay by stop' });
	const items = within(ladder).getAllByRole('listitem');
	const first = defined(items[0], 'the first stop');
	const second = defined(items[1], 'the second stop');
	expect(ladder.tagName).toBe('OL');
	expect(ladder.getAttribute('data-threshold')).toBe('true');
	expect(first.getAttribute('data-timing-point')).toBe('true');
	expect(first.getAttribute('data-highlighted')).toBe('true');
	expect(second.getAttribute('data-highlighted')).toBe('true');
	expect(within(first).getByRole('link', { name: 'First stop' }).getAttribute('href')).toBe(
		'/first',
	);
	expect(within(first).getByText('201')).toBeInTheDocument();
	expect(within(first).getByText('Where delay builds')).toBeInTheDocument();
	expect(within(first).getByText('7 minutes late')).toBeInTheDocument();
	expect(within(second).getByText('Second stop')).toBeInTheDocument();
	expect(within(second).getByText('Too few trips')).toBeInTheDocument();
	expect(ladder.querySelectorAll('.track[aria-hidden="true"]')).toHaveLength(1);
});

it('puts the threshold label after the list, only when its rule is drawn', async () => {
	const base = {
		label: 'Delay by stop',
		max: 10,
		columns: { stop: 'Stop', value: 'Delay' },
		stops: [{ id: 'first', name: 'First stop', value: 7, valueLabel: '7 minutes late' }],
	};
	const threshold = { value: 7.5, label: 'Five-minute threshold' };
	const view = render(StopLadder, { props: { ...base, threshold } });
	const ladder = screen.getByRole('list', { name: 'Delay by stop' });
	const text = screen.getByText(threshold.label);

	expect(ladder.compareDocumentPosition(text)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
	// The label and the rule are placed from the same fraction of the track.
	expect(text.parentElement!.style.getPropertyValue('--stop-threshold')).toBe('0.75');
	expect(ladder.style.getPropertyValue('--stop-threshold')).toBe('0.75');

	await view.rerender({ ...base, threshold, stops: [] });
	expect(screen.queryByText(threshold.label)).toBeNull();

	await view.rerender({ ...base, threshold: undefined });
	expect(screen.queryByText(threshold.label)).toBeNull();
});
