export type CsvCell = string | number | null | undefined;

/** Text is always quoted and spreadsheet-safe; finite numbers remain numeric. */
export function csvCell(value: CsvCell): string {
	if (typeof value === 'number') return Number.isFinite(value) ? String(value + 0) : '';
	if (value == null) return '';
	const safe = /^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(value) ? "'" + value : value;
	return '"' + safe.replaceAll('"', '""') + '"';
}

export function csvDataHref(csv: string): string {
	const text = csv.startsWith('\ufeff') ? csv : '\ufeff' + csv;
	return 'data:text/csv;charset=utf-8,' + encodeURIComponent(text);
}
