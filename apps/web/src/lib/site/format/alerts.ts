import { intl, type Locale } from '#lib/i18n/copy.ts';
import { frenchAgency, type AgencyName } from './agency.ts';
import { singularCount } from './units.ts';

export function noticeCount(count: number, locale: Locale) {
	const label = locale === 'fr' ? 'avis' : count === 1 ? 'notice' : 'notices';
	return `${intl.number(locale).format(count)} ${label}`;
}

/**
 * The headline count: notices a reader would call different. A later version of a notice, or the
 * same words repeated for another line or stop, is the same notice.
 */
export function distinctNoticeCount(count: number, locale: Locale) {
	const label =
		locale === 'fr'
			? count < 2
				? 'avis distinct'
				: 'avis distincts'
			: count === 1
				? 'distinct notice'
				: 'distinct notices';
	return `${intl.number(locale).format(count)} ${label}`;
}

/**
 * What the archive lists: each wording of a notice over its periods. A notice changed later is
 * listed once per wording, so this count can be above the distinct notices.
 */
export function noticeWordingCount(count: number, locale: Locale) {
	const label =
		locale === 'fr'
			? count < 2
				? 'formulation d’avis'
				: 'formulations d’avis'
			: count === 1
				? 'notice wording'
				: 'notice wordings';
	return `${intl.number(locale).format(count)} ${label}`;
}

/** Said once over the archive, so its count reads apart from the distinct notices. */
export const noticeWordingNote = {
	en: 'A notice changed later is listed once for each wording or period it was published with.',
	fr: 'Un avis modifié par la suite apparaît une fois pour chaque formulation ou période publiée.',
};

function publishedAlertUnit(count: number, locale: Locale) {
	return locale === 'fr'
		? count === 1
			? 'avis tel que publié'
			: 'avis tels que publiés'
		: count === 1
			? 'notice as published'
			: 'notices as published';
}

export function publishedAlertCount(count: number, locale: Locale) {
	return `${intl.number(locale).format(count)} ${publishedAlertUnit(count, locale)}`;
}

/**
 * The distinct notices and how many times the agency published them. Over past dates that counts
 * every copy and every later version; live, only the copies in effect now, so `live` says copies.
 */
export function noticeCountEvidence(
	grouped: number,
	published: number,
	agency: AgencyName,
	locale: Locale,
	live = false,
) {
	if (grouped === published) return `${distinctNoticeCount(grouped, locale)}.`;
	const total = intl.number(locale).format(published);
	const one = singularCount(grouped, locale);
	const french = frenchAgency(agency);
	const has = french.plural ? 'ont' : 'a';
	// The publication count names what it counts, so it reads apart from the notices and the archive.
	return locale === 'fr'
		? `${distinctNoticeCount(grouped, locale)}. ${french.start} ${one ? `l’${has} publié` : `les ${has} publiés`} ${total} fois, en comptant ${live ? 'chaque copie' : 'chaque copie et chaque version'}.`
		: `${distinctNoticeCount(grouped, locale)}. ${agency.name} published ${one ? 'it' : 'them'} ${total} times, counting every ${live ? 'copy' : 'copy and version'}.`;
}

/** A few notices out of all of them: "5 of 1,230 notices." */
export function noticeSampleEvidence(shown: number, total: number, locale: Locale) {
	if (shown >= total) return `${noticeCount(total, locale)}.`;
	const count = intl.number(locale).format(shown);
	return locale === 'fr'
		? `${count} des ${noticeCount(total, locale)}.`
		: `${count} of ${noticeCount(total, locale)}.`;
}

export function alertAnswerSentence(
	count: number,
	locale: Locale,
	live: boolean,
	published = false,
) {
	if (published) return publishedAlertUnit(count, locale) + '.';
	if (locale === 'fr') {
		if (live)
			return count < 2 ? `avis distinct est en vigueur.` : `avis distincts sont en vigueur.`;
		return count < 2
			? 'avis distinct était en vigueur à un moment donné à ces dates.'
			: 'avis distincts étaient en vigueur à un moment donné à ces dates.';
	}
	if (live)
		return count === 1
			? 'distinct notice is in effect now.'
			: 'distinct notices are in effect now.';
	return count === 1
		? 'distinct notice was in effect at some point in these dates.'
		: 'distinct notices were in effect at some point in these dates.';
}

export function dailyAlertsLink(count: number, locale: Locale, published = false) {
	const unit = published ? publishedAlertCount(count, locale) : noticeCount(count, locale);
	return locale === 'fr'
		? `Voir ${unit} dans les avis de service`
		: `See ${unit} in Service alerts`;
}

/** Paging words; `unit` names what is counted (notices, or the archive's notice wordings). */
export function alertPaging(
	locale: Locale,
	unit: false | ((count: number, locale: Locale) => string) = false,
) {
	const { format } = intl.number(locale);
	const counted = (total: number) => (unit ? unit(total, locale) : format(total));
	return {
		showing: (shown: number, total: number) =>
			locale === 'fr'
				? `${format(shown)} sur ${counted(total)}`
				: `Showing ${format(shown)} of ${counted(total)}`,
		more: (count: number) =>
			locale === 'fr' ? `Afficher ${format(count)} de plus` : `Show ${format(count)} more`,
	};
}

/** A route plate already prints the number supplied at the start of some line names. */
export function noticeLineName(number: string, name: string | null) {
	let detail = name?.trim();
	while (detail?.startsWith(number)) {
		const remaining = detail.slice(number.length).match(/^\s*[/·:-]\s*(.+)$/u)?.[1];
		if (!remaining) break;
		detail = remaining;
	}
	return detail && detail !== number ? detail : null;
}

export function noticeStopName(text: string, stop: string, locale: Locale) {
	return locale === 'fr'
		? text.replace(/^Cet arrêt\b/iu, `L’arrêt ${stop}`)
		: text.replace(/^This stop\b/iu, `Stop ${stop}`);
}

export const countedNotice = {
	en: 'Counts distinct notices in effect during these dates. The publication count includes each version.',
	fr: 'Compte les avis distincts en vigueur à ces dates. Le nombre de publications comprend chaque version.',
};

export function noticesForLines(lines: readonly string[], locale: Locale) {
	const list = new Intl.ListFormat(locale).format(lines);
	if (locale === 'fr') return `Avis pour ${lines.length === 1 ? 'la ligne' : 'les lignes'} ${list}`;
	return `Notices for ${lines.length === 1 ? 'line' : 'lines'} ${list}`;
}

export function noLiveStopNotices(agency: AgencyName, locale: Locale) {
	if (locale === 'en') return `${agency.name} has no notice in effect for this stop.`;
	const french = frenchAgency(agency);
	return `${french.start} ${french.plural ? 'n’ont' : 'n’a'} aucun avis en vigueur pour cet arrêt.`;
}

export function noPublishedNotices(
	agency: AgencyName,
	scope: 'stop' | 'line' | 'network',
	locale: Locale,
	complete = true,
) {
	if (!complete)
		return locale === 'fr'
			? 'Aucun avis dans le bilan disponible pour ces dates.'
			: 'No notices in the available record for these dates.';
	if (locale === 'en') {
		return `${agency.name} published no notice${scope === 'network' ? '' : ` for this ${scope}`} on these dates.`;
	}
	const french = frenchAgency(agency);
	const forScope = { stop: ' pour cet arrêt', line: ' pour cette ligne', network: '' }[scope];
	return `${french.start} ${french.plural ? 'n’ont' : 'n’a'} publié aucun avis${forScope} à ces dates.`;
}

export function officialAlertsLabel(locale: Locale) {
	return locale === 'fr' ? 'Consulter les avis officiels' : 'Check the official notices';
}
