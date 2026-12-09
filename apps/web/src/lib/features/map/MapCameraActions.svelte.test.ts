import { fireEvent, render } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import { mapCopy } from './map.copy';
import MapCameraActions from './MapCameraActions.svelte';

describe('MapCameraActions', () => {
	it('renders zoom controls, square whole-network icon, and invokes callbacks', async () => {
		const onZoomIn = vi.fn();
		const onZoomOut = vi.fn();
		const onWholeNetwork = vi.fn();
		const onResetNorth = vi.fn();
		const view = render(MapCameraActions, {
			props: {
				wide: true,
				hasFailure: false,
				disabled: false,
				locale: 'en',
				copy: mapCopy('en', 'Montréal'),
				bearing: 0,
				pitch: 0,
				northStatus: '',
				onZoomIn,
				onZoomOut,
				onWholeNetwork,
				onResetNorth,
			},
		});

		await fireEvent.click(view.getByRole('button', { name: 'Zoom in' }));
		await fireEvent.click(view.getByRole('button', { name: 'Zoom out' }));
		const reset = view.getByRole('button', { name: 'Whole network' });
		expect(reset.querySelector('svg.lucide-maximize')).not.toBeNull();
		expect(reset.querySelector('svg.lucide-rotate-ccw')).toBeNull();
		await fireEvent.click(reset);
		expect(onZoomIn).toHaveBeenCalledTimes(1);
		expect(onZoomOut).toHaveBeenCalledTimes(1);
		expect(onWholeNetwork).toHaveBeenCalledTimes(1);
	});

	it('reveals and rotates compass when bearing or pitch is non-zero', async () => {
		const onResetNorth = vi.fn();
		const copy = mapCopy('en', 'Montréal');
		const view = render(MapCameraActions, {
			props: {
				wide: false,
				hasFailure: false,
				disabled: false,
				locale: 'en',
				copy,
				bearing: 32,
				pitch: 0,
				northStatus: 'Facing north',
				onZoomIn: () => {},
				onZoomOut: () => {},
				onWholeNetwork: () => {},
				onResetNorth,
			},
		});

		const compass = view.getByRole('button', { name: copy.northControl });
		expect(compass).toBeEnabled();
		expect(compass.querySelector('.map-camera-compass-dial')?.getAttribute('style')).toContain(
			'rotate(-32deg)',
		);
		await fireEvent.click(compass);
		expect(onResetNorth).toHaveBeenCalledTimes(1);
	});
});
