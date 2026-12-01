import { sameNullableSelection, type MapSelection } from './mapSelection';

export interface MapSelectionController {
	get selected(): MapSelection | null;
	get hovered(): MapSelection | null;
	get detailOpen(): boolean;
	set detailOpen(next: boolean);
	selectPicked(next: MapSelection): void;
	selectFromDetail(next: MapSelection): void;
	setHovered(next: MapSelection | null): boolean;
	close(): void;
}

export function createMapSelectionController(): MapSelectionController {
	let selected = $state<MapSelection | null>(null);
	let hovered = $state<MapSelection | null>(null);
	let detailOpen = $state(false);

	function select(next: MapSelection): void {
		selected = next;
		detailOpen = true;
	}

	function setHovered(next: MapSelection | null): boolean {
		if (sameNullableSelection(hovered, next)) return false;
		hovered = next;
		return true;
	}

	function close(): void {
		detailOpen = false;
		selected = null;
	}

	return {
		get selected() {
			return selected;
		},
		get hovered() {
			return hovered;
		},
		get detailOpen() {
			return detailOpen;
		},
		set detailOpen(next: boolean) {
			if (next) detailOpen = true;
			else close();
		},
		selectPicked: select,
		selectFromDetail: select,
		setHovered,
		close,
	};
}
