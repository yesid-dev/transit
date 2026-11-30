import type { DateWindow } from './state';

export function resolveWindow(
	window: DateWindow | undefined,
	availableDates: ReadonlySet<string>,
): DateWindow | undefined {
	if (!window) return undefined;
	if (!availableDates.has(window.from) || !availableDates.has(window.to)) return undefined;
	return window;
}
