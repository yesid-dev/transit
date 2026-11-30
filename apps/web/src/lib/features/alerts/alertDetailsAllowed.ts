import type { DateWindow } from '#lib/record/window.ts';

export function alertDetailsAllowed({ from, to }: DateWindow): boolean {
	const elapsed = Date.parse(to) - Date.parse(from);
	return elapsed >= 0 && elapsed < 7 * 86_400_000;
}
