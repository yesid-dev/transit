<script lang="ts">
	import { StateNotice } from '@yesid/ui/feedback';
	import type { Locale } from '#lib/i18n/index.ts';
	import { captureFamily, type CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
	import { captureFeedHealth } from '#lib/live/feedHealth.ts';
	import { pauseNotice } from '#lib/live/liveNotice.ts';
	import { liveStamp, stampText } from '#lib/live/stamp.ts';
	import { sortAgencyMessages } from '#lib/site/agencyMessages.ts';
	import { page } from '$app/state';
	import {
		agencyName,
		alertsNotPublishedLine,
		tickingLiveStamp,
		noLiveStopNotices,
		noticesForLines,
		officialAlertsLabel,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import { groupAlertCards, liveAlertCards, type NoticeCard } from '../alerts/alertCards.ts';
	import NoticeRows from '../alerts/NoticeRows.svelte';
	import { choose } from '../record/recordText.ts';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';

	let {
		snapshot,
		now,
		locale,
		scope,
		operator,
		tracked,
		timeZone,
		href,
		stopNames = {},
		pending = false,
	}: {
		snapshot: CaptureSnapshot | null;
		now: number;
		locale: Locale;
		scope: { kind: 'line'; id: string } | { kind: 'stop'; id: string; lines: readonly string[] };
		operator?: string;
		tracked: boolean;
		pending?: boolean;
		timeZone: string;
		href: string;
		stopNames?: Readonly<Record<string, string>>;
	} = $props();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	// The city's declaration names its official alerts page; Transit links to it when there is no open feed.
	const city = $derived(page.data.provider);
	const display = transitDisplay();
	const agency = $derived(agencyName(operator ?? '', city));
	const stopName = (id: string) =>
		Object.hasOwn(stopNames, id) && stopNames[id] ? display.readName(stopNames[id], locale) : id;
	const officialAlertsUrl = $derived(city?.alert_links?.[locale]);
	const feed = $derived(captureFamily(snapshot, 'alerts'));
	const health = $derived(captureFeedHealth(feed, now));
	const paused = $derived(tracked ? pauseNotice([health], locale) : null);
	const ready = $derived(tracked && health.state === 'live' && snapshot?.alerts != null);
	const stamp = $derived(
		paused
			? {
					kind: 'live' as const,
					label: stampText(
						liveStamp({ subject: 'alerts', ageSeconds: null, pausedLabel: paused.short }),
						locale,
						undefined,
					),
					late: false,
				}
			: ready && feed?.captured_at
				? tickingLiveStamp(new Date(feed.captured_at), locale, { now })
				: undefined,
	);
	const cards = $derived(ready ? liveAlertCards(snapshot?.alerts ?? [], now) : []);
	const notices = $derived(
		sortAgencyMessages(
			groupAlertCards(
				cards.filter((card) =>
					scope.kind === 'line' ? card.routes.includes(scope.id) : card.stops.includes(scope.id),
				),
			),
			locale,
			display.line,
		).slice(0, 4),
	);
	const related = $derived.by(() => {
		if (scope.kind !== 'stop') return [];
		const { id, lines } = scope;
		const groups: Record<string, { lines: string[]; notices: NoticeCard[] }> = Object.create(null);
		for (const notice of sortAgencyMessages(
			groupAlertCards(
				cards.filter(
					(card) => !card.stops.includes(id) && card.routes.some((route) => lines.includes(route)),
				),
			),
			locale,
			display.line,
		)) {
			const affected = lines.filter((line) => notice.routes.includes(line)).map(display.line);
			const key = JSON.stringify(affected);
			const group = groups[key];
			if (group) group.notices.push(notice);
			else groups[key] = { lines: affected, notices: [notice] };
		}
		return Object.values(groups);
	});
</script>

{#snippet empty(message: string)}
	{#if scope.kind === 'stop'}
		<StateNotice title={message} presentation="row" role="status" />
	{:else}
		<p>{message}</p>
	{/if}
{/snippet}

<RecordCard
	interactive={tracked || !!officialAlertsUrl}
	title={scope.kind === 'stop'
		? t('Notices for this stop', 'Avis pour cet arrêt')
		: t('Service alerts', 'Avis de service')}
	{stamp}
>
	{#if pending}
		<RecordPending {locale} live shape={{ shape: 'notice', count: 2 }} />
	{:else if !tracked}
		{@render empty(alertsNotPublishedLine(agency, locale, Boolean(officialAlertsUrl)))}
	{:else if paused}
		{@render empty(paused.message)}
	{:else if !ready}
		{@render empty(
			t(
				`${PRODUCT_NAME} could not get current service alerts.`,
				`${PRODUCT_NAME} n’a pas pu obtenir les avis de service en vigueur.`,
			),
		)}
	{:else if notices.length}
		<NoticeRows cards={notices} {locale} {timeZone} {stopName} live />
	{:else}
		{@render empty(
			scope.kind === 'stop' && operator
				? noLiveStopNotices(agency, locale)
				: t(
						'No agency notices in effect for this line.',
						'Aucun avis de la société de transport en vigueur pour cette ligne.',
					),
		)}
	{/if}
	{#snippet links()}
		{#if tracked}
			<a class="inline-flex min-h-11 items-center text-primary underline" {href}
				>{t('All notices in effect', 'Tous les avis en vigueur')}</a
			>
		{:else if officialAlertsUrl}
			<a class="inline-flex min-h-11 items-center text-primary underline" href={officialAlertsUrl}
				>{officialAlertsLabel(locale)}</a
			>
		{/if}
	{/snippet}
</RecordCard>

<!-- The same alerts feed as the card above, which carries its one Live stamp. -->
{#each related as group (group.lines.join(','))}
	<RecordCard title={noticesForLines(group.lines, locale)}>
		<NoticeRows cards={group.notices.slice(0, 4)} {locale} {timeZone} {stopName} live />
	</RecordCard>
{/each}
