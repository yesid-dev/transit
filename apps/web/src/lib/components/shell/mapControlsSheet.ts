export const mapControlsSheetContext = Symbol('map controls sheet');

export interface MapControlsSheetContext {
	open: () => boolean;
	setOpen: (value: boolean) => void;
}
