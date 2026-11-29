export type RecordMapLayer = 'live' | 'stops' | 'corridors' | 'clear-run' | 'speed' | 'waits';

export function isStretchLayer(layer: string | null): layer is 'clear-run' | 'speed' {
	return layer === 'clear-run' || layer === 'speed';
}

export function isReadingsLayer(layer: string | null): layer is 'clear-run' | 'speed' | 'waits' {
	return layer === 'clear-run' || layer === 'speed' || layer === 'waits';
}

export function mapLayerFor(params: Pick<URLSearchParams, 'get'>): RecordMapLayer {
	const layer = params.get('mapLayer');
	if (
		layer === 'stops' ||
		layer === 'corridors' ||
		layer === 'clear-run' ||
		layer === 'speed' ||
		layer === 'waits'
	)
		return layer;
	if (layer === null && params.get('frameMode') === 'record') return 'stops';
	return 'live';
}
