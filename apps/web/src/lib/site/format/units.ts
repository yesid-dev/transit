import { intl, type Locale } from '#lib/i18n/copy.ts';
import { presenterCopy } from '../presenter.copy.ts';

export function searchCount(value: number, locale: Locale): string {
	return intl.number(locale).format(value);
}

export function singularCount(value: number, locale: Locale) {
	return locale === 'fr' ? value < 2 : value === 1;
}

export function minuteReading(
	minutes: number | null | undefined,
	locale: Locale,
	signed = false,
): string | null {
	if (minutes == null || !Number.isFinite(minutes)) return null;
	const number = intl
		.number(locale, {
			maximumFractionDigits: 1,
			signDisplay: signed ? 'exceptZero' : 'auto',
		})
		.format(minutes === 0 ? 0 : minutes);
	return presenterCopy[locale].minutes(number.replace(/^-/, '−'));
}

export function distanceReading(distanceM: number, locale: Locale): string {
	const separator = locale === 'fr' ? '\u00a0' : ' ';
	if (distanceM < 1_000) return `${intl.number(locale).format(Math.round(distanceM))}${separator}m`;
	return `${intl.number(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(distanceM / 1_000)}${separator}km`;
}

export function chartDatumValue(value: number | null | undefined, unit: string, locale: Locale) {
	if (value == null || !Number.isFinite(value))
		return locale === 'fr' ? 'Non mesuré' : 'Not measured';
	const suffix = unit.trim();
	if (suffix === '%') {
		return intl.number(locale, { style: 'percent', maximumFractionDigits: 6 }).format(value / 100);
	}
	const number = intl.number(locale, { maximumFractionDigits: 6 }).format(value);
	return suffix ? number + (locale === 'fr' ? '\u00a0' : ' ') + suffix : number;
}

export function recordPercent(value: number, locale: Locale) {
	const between = value > 0 && value < 1;
	const digits =
		value === 0 || value === 1 ? 0 : between && (value < 0.0005 || value >= 0.9995) ? 2 : 1;
	const format = intl.number(locale, {
		style: 'percent',
		minimumFractionDigits: digits,
		maximumFractionDigits: digits,
	});
	if (between && value < 0.00005) return `<${format.format(0.0001)}`;
	if (between && value >= 0.99995) return `>${format.format(0.9999)}`;
	return format.format(value);
}

export function countedLabel(locale: Locale): string {
	return locale === 'fr' ? 'Ce qui est compté\u00a0:' : 'Counted:';
}

export function countedUnit(
	value: number,
	unit:
		| 'line'
		| 'stop'
		| 'stop-served'
		| 'event'
		| 'trip'
		| 'trip-ran'
		| 'trip-scheduled'
		| 'trip-observed'
		| 'trip-per-vehicle'
		| 'day'
		| 'vehicle'
		| 'reading'
		| 'distinct-alert'
		| 'measured-day',
	locale: Locale,
) {
	const labels = {
		line: { en: ['line', 'lines'], fr: ['ligne', 'lignes'] },
		stop: { en: ['stop', 'stops'], fr: ['arrêt', 'arrêts'] },
		// Counts are named for what they count, so two screens never show one word for two sums.
		'stop-served': {
			en: ['stop served', 'stops served'],
			fr: ['arrêt desservi', 'arrêts desservis'],
		},
		event: {
			en: ['stop arrival', 'stop arrivals'],
			fr: ['passage à un arrêt', 'passages aux arrêts'],
		},
		trip: { en: ['trip', 'trips'], fr: ['trajet', 'trajets'] },
		'trip-ran': {
			en: ['trip that ran', 'trips that ran'],
			fr: ['trajet effectué', 'trajets effectués'],
		},
		'trip-scheduled': {
			en: ['scheduled trip', 'scheduled trips'],
			fr: ['trajet prévu', 'trajets prévus'],
		},
		'trip-observed': {
			en: ['observed trip', 'observed trips'],
			fr: ['trajet observé', 'trajets observés'],
		},
		'trip-per-vehicle': {
			en: ['trip counted per vehicle', 'trips counted per vehicle'],
			fr: ['trajet compté par véhicule', 'trajets comptés par véhicule'],
		},
		day: { en: ['day', 'days'], fr: ['jour', 'jours'] },
		'measured-day': { en: ['measured day', 'measured days'], fr: ['jour mesuré', 'jours mesurés'] },
		vehicle: { en: ['vehicle', 'vehicles'], fr: ['véhicule', 'véhicules'] },
		reading: {
			en: ['vehicle reading', 'vehicle readings'],
			fr: ['relevé de véhicule', 'relevés de véhicules'],
		},
		'distinct-alert': {
			en: ['distinct notice', 'distinct notices'],
			fr: ['avis distinct', 'avis distincts'],
		},
	};
	if (locale === 'fr' && value === 0 && unit === 'event') return 'aucun passage aux arrêts';
	const plural = !singularCount(value, locale);
	return `${intl.number(locale).format(value)} ${labels[unit][locale][Number(plural)]}`;
}

export function recordRatio(count: number, total: string, locale: Locale) {
	return `${intl.number(locale).format(count)} ${recordDenominator(total, locale)}`;
}

export function recordDenominator(total: string, locale: Locale) {
	return `${locale === 'fr' ? 'sur' : 'of'} ${total}`;
}

export function sampleWithMinimum(sample: string, minimum: number, locale: Locale) {
	const number = intl.number(locale).format(minimum);
	return `${sample} (${locale === 'fr' ? 'minimum de' : 'minimum'} ${number})`;
}

/** Vehicle time in whole hours ("596 h"); under ten hours it keeps a tenth ("2.5 h"). */
export function vehicleHours(seconds: number, locale: Locale) {
	const hours = seconds / 3600;
	const digits = hours < 10 ? 1 : 0;
	return `${intl.number(locale, { maximumFractionDigits: digits }).format(hours)}\u00a0h`;
}

export function hoursReading(hours: number, locale: Locale) {
	return `${intl.number(locale, { maximumFractionDigits: 1 }).format(hours)}\u00a0h`;
}

export function recordHours(hours: number, locale: Locale) {
	return intl.number(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(hours);
}

export function fileSize(bytes: number | null | undefined, locale: Locale): string | null {
	if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return null;
	return intl
		.number(locale, {
			style: 'unit',
			unit: 'megabyte',
			unitDisplay: 'short',
			maximumSignificantDigits: 3,
		})
		.format(bytes / 1_000_000);
}

/** The bulk link names what it downloads: a text list of addresses, not the data itself. */
export function fileAddressesLabel(count: number, locale: Locale) {
	const n = intl.number(locale).format(count);
	if (locale === 'fr')
		return count === 1 ? 'Télécharger l’adresse (.txt)' : `Télécharger les ${n} adresses (.txt)`;
	return count === 1 ? 'Download 1 file address (.txt)' : `Download ${n} file addresses (.txt)`;
}

/** What those addresses reach: "56 data files, 351 MB total." */
export function dataFilesSummary(count: number, bytes: number, locale: Locale) {
	const n = intl.number(locale).format(count);
	const size = fileSize(bytes, locale);
	if (locale === 'fr')
		return `${n} ${count === 1 ? 'fichier' : 'fichiers'} de données, ${size} au total.`;
	return `${n} data ${count === 1 ? 'file' : 'files'}, ${size} total.`;
}

export function versionNumber(value: string | number | null | undefined): string | null {
	if (value == null) return null;
	const raw = String(value).trim();
	const number = /(?:^v?|[-_]v)(\d+(?:\.\d+)*)$/i.exec(raw)?.[1];
	return number ? `v${number}` : raw || null;
}

export function methodEvidence(
	{
		method_version,
		cleaning_versions,
	}: { method_version: string; cleaning_versions?: readonly number[] },
	locale: Locale,
	compact = false,
): string {
	const copy = presenterCopy[locale];
	const method = copy.method(versionNumber(method_version) ?? copy.unknownVersion);
	const text = cleaning_versions
		? `${method}, ${copy.cleaning(cleaning_versions.map(versionNumber).join(', ') || copy.unknownVersion)}`
		: method;
	return compact ? text.charAt(0).toLocaleLowerCase(locale) + text.slice(1) : `${text}.`;
}

/** Registry descriptions can document raw sub-minute inputs and export columns. */
export function registryUnitText(text: string, locale: Locale) {
	return presenterCopy[locale].registryUnitText(text);
}

/** The cities Transit covers, each once, alphabetically: "Montréal and Ottawa". */
export function cityList(cities: readonly string[], locale: Locale): string | null {
	const names = [...new Set(cities.map((city) => city.trim()).filter(Boolean))].sort((a, b) =>
		a.localeCompare(b, locale),
	);
	return names.length ? new Intl.ListFormat(locale).format(names) : null;
}

/** A sentence's first letter in capitals, as when generated text opens it. */
export function sentenceStart(text: string): string {
	return text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/** The muted second line of a phone row: the secondary facts as one sentence, no labels. */
export function rowSentence(parts: readonly (string | null | undefined | false)[], locale: Locale) {
	const text = parts.filter(Boolean).join(', ');
	return text ? text.charAt(0).toLocaleUpperCase(locale) + text.slice(1) : null;
}

export function showAllStops(count: number, locale: Locale) {
	const number = intl.number(locale).format(count);
	return locale === 'fr' ? `Afficher les ${number} arrêts` : `Show all ${number} stops`;
}

/**
 * Count templates with the number already formatted ("8,630 stops", "8 630 arrêts"). The kit's
 * filterCountText fills `{count}` with the bare number, so the templates arrive pre-filled.
 */
export function countLabels(
	count: number,
	labels: { singular: string; plural: string },
	locale: Locale,
) {
	const number = intl.number(locale).format(count);
	return {
		singular: labels.singular.replace('{count}', number),
		plural: labels.plural.replace('{count}', number),
	};
}
