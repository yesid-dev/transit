import { fireEvent, render, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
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

afterEach(() => vi.restoreAllMocks());

it('measures the words again when the button arrives, so long text can still be scrolled', async () => {
	// The words fit until the button takes room below them.
	let words = { scroll: 40, client: 40 };
	vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => words.scroll);
	vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => words.client);
	const view = render(MapStageOverlay, {
		...props,
		locale: 'en',
		recordStatus: 'The record is temporarily unavailable.',
	});
	const text = () => view.container.querySelector('[data-slot="map-record-status"] p')!;
	expect(text()).not.toHaveAttribute('data-overflowing');
	words = { scroll: 80, client: 40 };
	await view.rerender({
		...props,
		locale: 'en',
		recordStatus: 'The record is temporarily unavailable.',
		onRecordRetry: vi.fn(),
	});
	expect(text()).toHaveAttribute('data-overflowing');
});

it('lays out a second track only when the button is there, so the waiting notice stays even', async () => {
	const view = render(MapStageOverlay, {
		...props,
		locale: 'en',
		recordStatus: 'Waiting for a turn. The map asks again in a few seconds.',
	});
	const status = () => view.container.querySelector('[data-slot="map-record-status"]')!;
	expect(status()).not.toHaveAttribute('data-with-retry');
	await view.rerender({
		...props,
		locale: 'en',
		recordStatus: 'The record is temporarily unavailable.',
		onRecordRetry: vi.fn(),
	});
	expect(status()).toHaveAttribute('data-with-retry');
});

it('renders a calm spinner beside busy Record and mobile map loading indicators', () => {
	const recordView = render(MapStageOverlay, {
		...props,
		locale: 'fr',
		recordStatus: 'Préparation de la vue 3D…',
		recordStatusBusy: true,
	});
	const recordStatus = recordView.container.querySelector<HTMLElement>(
		'[data-slot="map-record-status"]',
	)!;
	expect(recordStatus).toHaveAttribute('data-busy', 'true');
	expect(within(recordStatus).getByRole('status')).toHaveTextContent('Préparation de la vue 3D…');
	expect(recordStatus.querySelector('[data-slot="loading-spinner"]')).not.toBeNull();

	const liveView = render(MapStageOverlay, {
		...props,
		isRecordLayer: false,
		locale: 'en',
		mapLoading: 'Loading live vehicles…',
	});
	const liveStatus = liveView.container.querySelector<HTMLElement>(
		'[data-slot="map-loading-status"]',
	)!;
	expect(liveStatus).toHaveAttribute('data-busy', 'true');
	expect(within(liveStatus).getByRole('status')).toHaveTextContent('Loading live vehicles…');
	expect(liveStatus.querySelector('[data-slot="loading-spinner"]')).not.toBeNull();
});
