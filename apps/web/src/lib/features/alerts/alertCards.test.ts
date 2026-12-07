import { expect, it } from 'vitest';
import { agencyMessage } from '#lib/site/agencyMessages.ts';
import { noPublishedNotices, noticeLineName, noticesForLines } from '#lib/site/presenter.ts';
import {
	groupAlertCards,
	liveAlertCards,
	liveNoticeCount,
	recordAlertCards,
	sortAlertLineCut,
} from './alertCards';
import { defined } from '../../../tests/defined.ts';

it('groups the same bilingual roadworks notice across lines and retains its published IDs', () => {
	const period = { start: '2026-11-24T17:00:00Z', end: '2026-11-28T04:59:00Z' };
	const message = {
		source: 'fixture',
		version: '1',
		stops: ['52997'],
		header: { en: 'Your stop', fr: 'Votre arrêt' },
		description: {
			en: 'This stop is cancelled due to roadworks, from November 24 2026 at 12h00 until November 27 2026 at 23h59.',
			fr: 'Cet arrêt est annulé en raison de travaux, du 24 novembre 2026 à 12h00 au 27 novembre 2026 à 23h59.',
		},
		periods: [period],
	};
	const cards = recordAlertCards([
		{ ...message, id: 'roadworks-34', routes: ['34'], reissue_ids: ['roadworks-34-fr'] },
		{ ...message, id: 'roadworks-125', routes: ['125'] },
		{
			...message,
			id: 'roadworks-125-reissue',
			routes: ['125'],
			description: {
				...message.description,
				en: ` <p>${message.description.en.replace('due to', 'due&nbsp; to').slice(0, -1)}</p> `,
			},
		},
		{ ...message, id: 'roadworks-353', routes: ['353'] },
		{
			...message,
			id: 'roadworks-353-later',
			routes: ['353'],
			periods: [{ ...period, end: '2026-11-29T04:59:00Z' }],
		},
		{
			...message,
			id: 'roadworks-different-french',
			routes: ['353'],
			description: { ...message.description, fr: 'Cet arrêt est déplacé en raison de travaux.' },
		},
	]);
	const grouped = groupAlertCards(cards);
	expect(grouped.map(({ ids, routes }) => ({ ids, routes }))).toEqual([
		{
			ids: [
				'roadworks-34',
				'roadworks-34-fr',
				'roadworks-125',
				'roadworks-125-reissue',
				'roadworks-353',
			],
			routes: ['34', '125', '353'],
		},
		{ ids: ['roadworks-353-later'], routes: ['353'] },
		{ ids: ['roadworks-different-french'], routes: ['353'] },
	]);
});

it.each([
	[
		'en',
		'Stop Sherbrooke / Davidson is closed.',
		'STM published no notice for this stop on these dates.',
		'Notices for line 361',
	],
	[
		'fr',
		'L’arrêt Sherbrooke / Davidson est fermé.',
		'La STM n’a publié aucun avis pour cet arrêt à ces dates.',
		'Avis pour la ligne 361',
	],
] as const)(
	'names the stop and presents an honest empty period in %s',
	(locale, message, empty, related) => {
		const notice = {
			routes: ['361'],
			header: { en: 'Your stop', fr: 'Votre arrêt' },
			description: { en: 'This stop is closed.', fr: 'Cet arrêt est fermé.' },
		};
		expect(agencyMessage(notice, locale, ['52997'], () => 'Sherbrooke / Davidson').title.text).toBe(
			message,
		);
		expect(noPublishedNotices({ name: 'STM', frenchOf: 'de la STM' }, 'stop', locale)).toBe(empty);
		expect(noticesForLines(['361'], locale)).toBe(related);
	},
);

it('uses a published route number once even when the line name starts with it', () => {
	expect(noticeLineName('37', '37 · Jolicoeur')).toBe('Jolicoeur');
	expect(noticeLineName('37', '37 / 37 · Jolicoeur')).toBe('Jolicoeur');
	expect(noticeLineName('3', '37 · Jolicoeur')).toBe('37 · Jolicoeur');
	expect(noticeLineName('37', '37')).toBeNull();
});

it('ranks line counts before natural published line numbers and keeps unavailable values last', () => {
	const numbers: Record<string, string> = {
		'route-10': '10',
		'route-2': '2',
		'route-1': '1',
		'route-80': '80',
		'route-24': '24',
	};
	const rows = [
		{ key: 'route-10', value: 11 },
		{ key: 'route-2', value: 11 },
		{ key: 'route-1', value: 10 },
		{ key: 'route-80', value: 12 },
		{ key: 'route-24', value: null },
	];
	expect(sortAlertLineCut(rows, 'fr', (id) => defined(numbers[id])).map(({ key }) => key)).toEqual([
		'route-80',
		'route-2',
		'route-10',
		'route-1',
		'route-24',
	]);
});

const liveNow = Date.parse('2026-11-25T12:00:00Z');
const activePeriod: [string | null, string | null][] = [['2026-11-25T00:00:00Z', null]];

function liveAlert(
	id: string,
	header: Record<string, string>,
	description: Record<string, string> = {},
	routes: string[] = ['24'],
) {
	return {
		id,
		header,
		description,
		url: {},
		cause: null,
		effect: null,
		severity: null,
		routes,
		stops: [],
		periods: activePeriod,
	};
}

it('groups a tagged English copy and an untagged copy of identical text into one notice', () => {
	const tagged = liveAlert(
		'alert-en',
		{ en: 'Detour on Main Street' },
		{ en: 'Use temporary stop on 5th.' },
		['24'],
	);
	const untagged = liveAlert(
		'alert-untagged',
		{ '': 'Detour on Main Street' },
		{ '': 'Use temporary stop on 5th.' },
		['55'],
	);
	for (const pair of [
		[tagged, untagged],
		[untagged, tagged],
	]) {
		const grouped = groupAlertCards(liveAlertCards(pair, liveNow));
		expect(grouped).toHaveLength(1);
		expect(grouped[0]?.ids.toSorted()).toEqual(['alert-en', 'alert-untagged']);
		expect(grouped[0]?.routes.toSorted()).toEqual(['24', '55']);
		expect(agencyMessage(grouped[0]!, 'en')).toEqual({
			title: { text: 'Detour on Main Street', lang: 'en' },
			body: { text: 'Use temporary stop on 5th.', lang: 'en' },
		});
		expect(liveNoticeCount(pair, liveNow)).toBe(1);
	}
});

it('groups a tagged French copy and an untagged copy of identical text into one notice', () => {
	const pair = [
		liveAlert('alert-fr', { fr: 'Travaux sur Beaubien' }, { fr: 'Utilisez l’arrêt temporaire.' }),
		liveAlert('alert-raw', { '': 'Travaux sur Beaubien' }, { '': 'Utilisez l’arrêt temporaire.' }),
	];
	const grouped = groupAlertCards(liveAlertCards(pair, liveNow));
	expect(grouped).toHaveLength(1);
	expect(liveNoticeCount(pair, liveNow)).toBe(1);
});

it('shows only-untagged alert text in both locales without labelling it French', () => {
	const alerts = [
		liveAlert(
			'untagged-only',
			{ '': 'STOP CLOSURE - Robb Ave Roadwork' },
			{ '': 'Detour along Cooke Avenue.' },
		),
	];
	const grouped = groupAlertCards(liveAlertCards(alerts, liveNow));
	expect(grouped).toHaveLength(1);
	for (const locale of ['en', 'fr'] as const) {
		const message = agencyMessage(grouped[0]!, locale);
		expect(message.title).toEqual({ text: 'STOP CLOSURE - Robb Ave Roadwork' });
		expect(message.body).toEqual({ text: 'Detour along Cooke Avenue.' });
		expect(message.title.lang).toBeUndefined();
		expect(message.body?.lang).toBeUndefined();
	}
});

it('keeps fully tagged en and fr live notices unchanged', () => {
	const alerts = [
		liveAlert(
			'bilingual-1',
			{ en: 'Bridge closure', fr: 'Fermeture du pont' },
			{ en: 'Use shuttle bus.', fr: 'Prenez la navette.' },
			['10'],
		),
		liveAlert(
			'bilingual-1-dup',
			{ en: 'Bridge closure', fr: 'Fermeture du pont' },
			{ en: 'Use shuttle bus.', fr: 'Prenez la navette.' },
			['12'],
		),
		liveAlert(
			'bilingual-2',
			{ en: 'Bridge closure', fr: 'Fermeture partielle du pont' },
			{ en: 'Use shuttle bus.', fr: 'Prenez la navette.' },
			['15'],
		),
	];
	const grouped = groupAlertCards(liveAlertCards(alerts, liveNow));
	expect(grouped).toHaveLength(2);
	expect(grouped[0]?.routes).toEqual(['10', '12']);
	expect(agencyMessage(grouped[0]!, 'en')).toEqual({
		title: { text: 'Bridge closure', lang: 'en' },
		body: { text: 'Use shuttle bus.', lang: 'en' },
	});
	expect(agencyMessage(grouped[0]!, 'fr')).toEqual({
		title: { text: 'Fermeture du pont', lang: 'fr' },
		body: { text: 'Prenez la navette.', lang: 'fr' },
	});
});
