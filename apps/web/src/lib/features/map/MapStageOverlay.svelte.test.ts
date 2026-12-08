import { fireEvent, render, within } from '@testing-library/svelte';
import { expect, it, vi } from 'vitest';
import MapStageOverlay from './MapStageOverlay.svelte';

const props = {
	mapFailure: null,
	vehicleMissing: false,
	isRecordLayer: true,
	wide: false,
	copy: {} as never,
	presentation: {} as never,
	activeHover: null,
	hoverPeekBounds: null,
	feedGap: null,
	onCloseDetail: vi.fn(),
	onDismissHover: vi.fn(),
};

it.each([
	['en', 'The record is temporarily unavailable.', 'Try again'],
	['fr', 'Le bilan est temporairement indisponible.', 'Réessayer'],
] as const)(
	'says on the phone map why it is empty and asks again from there (%s)',
	async (locale, text, tryAgain) => {
		const onRecordRetry = vi.fn();
		const { container } = render(MapStageOverlay, {
			...props,
			locale,
			recordStatus: text,
			onRecordRetry,
		});
		const status = container.querySelector<HTMLElement>('[data-slot="map-record-status"]')!;
		expect(within(status).getByRole('status')).toHaveTextContent(text);
		const button = within(status).getByRole('button', { name: tryAgain });
		await fireEvent.click(button);
		expect(onRecordRetry).toHaveBeenCalledOnce();
	},
);

it('offers no button while the map is still waiting for a turn', () => {
	const { container } = render(MapStageOverlay, {
		...props,
		locale: 'en',
		recordStatus: 'Waiting for a turn. The map asks again in a few seconds.',
	});
	const status = container.querySelector<HTMLElement>('[data-slot="map-record-status"]')!;
	expect(within(status).queryByRole('button')).toBeNull();
});

it('says nothing over the map when the Record has an answer', () => {
	const { container } = render(MapStageOverlay, { ...props, locale: 'en', recordStatus: null });
	expect(container.querySelector('[data-slot="map-record-status"]')).toBeNull();
});
