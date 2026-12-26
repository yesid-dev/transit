<script lang="ts">
	import type { Awaitable, Ready } from '#lib/site/ready.ts';
	import { page } from '$app/state';
	import { RoutePlate, type StampProps } from '@yesid/ui/brand';
	import { StateNotice } from '@yesid/ui/feedback';
	import { Surface } from '@yesid/ui/layout';
	import { DataTable, type DataTableColumn } from '@yesid/ui/table';
	import { localizeHref } from '#lib/i18n/routing.ts';
	import type { Locale } from '#lib/i18n/index.ts';
	import type { CityId } from '#lib/schemas/types.ts';
	import type {
		RecordAnswer as EngineAnswer,
		EngineResult,
		RecordEvidence,
		RecordMeasure,
	} from '#lib/server/engine.ts';
	import type { loadAlertRecord } from '#lib/server/alertRecord.ts';
	import {
		agencyName,
		alertAnswerSentence,
		alertPaging,
		alertsNotPublished,
		alertsNotTrackedOnDates,
		officialAlertsLabel,
		captureAge,
		citeDates,
		citePrefix,
		countedNotice,
		dateRange,
		frenchAgency,
		noticeEffectNotListed,
		tickingLiveStamp,
		noPublishedNotices,
		noticeCount,
		noticeCountEvidence,
		noticeLineName,
		noticeWordingNote,
		publishedAlertCount,
		publishesInEnglishOnly,
		recordStamp,
	} from '#lib/site/presenter.ts';
	import { transitDisplay } from '#lib/site/transitDisplayContext.ts';
	import LiveCapture from '#lib/live/LiveCapture.svelte';
	import { captureFamily, type CaptureSnapshot } from '#lib/live/captureSnapshot.ts';
	import { captureFeedHealth } from '#lib/live/feedHealth.ts';
	import { pauseNotice } from '#lib/live/liveNotice.ts';
	import { liveStamp, stampText } from '#lib/live/stamp.ts';
	import type { DateWindow } from '#lib/record/window.ts';
	import AboutFigures from '../record/AboutFigures.svelte';
	import { aboutMethodField, aboutTransitHref } from '../record/aboutMethodRow.ts';
	import AboutLiveFigures from '../record/AboutLiveFigures.svelte';
	import RecordActionGroup from '../record/RecordActionGroup.svelte';
	import CiteBlock from '../record/CiteBlock.svelte';
	import RecordAnswer from '../record/RecordAnswer.svelte';
	import RecordCard from '../record/RecordCard.svelte';
	import RecordEvidenceLine from '../record/RecordEvidenceLine.svelte';
	import RecordGroup from '../record/RecordGroup.svelte';
	import RecordPending from '../record/RecordPending.svelte';
	import RecordUnavailable from '../record/RecordUnavailable.svelte';
	import RecordScreen from '../record/RecordScreen.svelte';
	import ScreenTitle from '../record/ScreenTitle.svelte';
	import StateMark from '../record/StateMark.svelte';
	import { healthReason } from '../record/dataHealthText.ts';
	import { recordSectionLinks } from '../record/recordLinks.ts';
	import { pinnedRecordUrl } from '../record/recordScreen.ts';
	import { recordStateFor } from '../record/recordStates.ts';
	import { choose, lastGoodNote, recordMessage, tally } from '../record/recordText.ts';
	import {
		alertDetailsAllowed,
		alertDetailsLimit,
		alertReadings,
		alertSections,
	} from './alertRecord.ts';
	import {
		alertEffect,
		groupAlertCards,
		type AlertCard,
		liveAlertCards,
		liveAlertCut,
		noticeTotal,
		recordAlertCards,
		recordNoticeCards,
		recordAlertCut,
		sortAlertLineCut,
		unstatedEffect,
		type AlertCut,
	} from './alertCards.ts';
	import AlertFiltersWaiting from './AlertFiltersWaiting.svelte';
	import AlertList from './AlertList.svelte';
	import NoticeSection from './NoticeSection.svelte';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';

	let {
		data,
		locale,
	}: {
		data: {
			mode: 'live' | 'record';
			period: DateWindow | null;
			downloadPeriod: DateWindow | null;
			tracked: boolean;
			officialAlertsUrl?: string;
			city: CityId;
			timeZone?: string;
			cityName: string;
			operator?: string;
			/** The French form of the agency after "de", as the city declares it. */
			operatorOf?: string | null;
			capture: Awaitable<CaptureSnapshot | null> | null;
			sections: Ready<ReturnType<typeof loadAlertRecord>>;
		};
		locale: Locale;
	} = $props();
	const t = (en: string, fr: string) => choose(locale, en, fr);
	const title = $derived(t('Service alerts', 'Avis de service'));
	const subtitle = $derived([data.operator, data.cityName].filter(Boolean).join(', '));
	const operator = $derived({ name: data.operator ?? data.cityName, frenchOf: data.operatorOf });
	// Said where no notice shown has an effect. Notices alone do not say whose gap that is.
	const effectNotListed = $derived(noticeEffectNotListed(locale));
	const liveMode = $derived(data.mode === 'live');
	const display = transitDisplay();
	const section = (id: string) => data.sections.find(({ section }) => section === id)?.answer;
	const answer = $derived(section('answer'));
	const messages = $derived(section('messages'));
	const stamp: StampProps | undefined = $derived(
		data.period ? { kind: 'record', label: recordStamp(data.period, locale) } : undefined,
	);
	const share = $derived(
		pinnedRecordUrl(page.shallow?.url ?? page.url, {
			city: data.city,
			mode: data.mode,
			period: data.period,
		}),
	);
	const files = $derived.by(() => {
		if (!data.downloadPeriod) return [];
		const target = pinnedRecordUrl(share, { mode: 'record', period: data.downloadPeriod });
		return Object.entries(alertSections)
			.filter(([key]) => key !== 'messages' || alertDetailsAllowed(data.downloadPeriod!))
			.map(([key, label]) => ({
				label: liveMode ? t(`Record: ${label.en}`, `Bilan\u00a0: ${label.fr}`) : label[locale],
				href: recordSectionLinks(target, key).csv,
			}));
	});
	const scope = $derived(
		t(
			`The agency writes these messages. ${PRODUCT_NAME} keeps each one in full, with its dates, lines and stops.`,
			`La société de transport rédige ces avis. ${PRODUCT_NAME} conserve chacun en entier, avec ses dates, ses lignes et ses arrêts.`,
		),
	);
	const unavailable = $derived(t('Unavailable', 'Indisponible'));
	const noAlerts = $derived(t('No notices in effect.', 'Aucun avis en vigueur.'));
	const linePageSize = 6;
	const lineShape = { shape: 'rows', count: linePageSize, lines: 1 } as const;
	const noticesShape = { shape: 'notice', count: 5 } as const;
	const effectShape = { shape: 'facts', count: 2 } as const;
	// The answer says what was counted and what the agency writes: two lines under the figure.
	const answerWaiting = { shape: 'answer', comparison: true } as const;
	const paging = $derived(alertPaging(locale));

	function formatCitation(key: keyof typeof alertSections, result: EngineAnswer, lastGood?: true) {
		const evidence = result.evidence;
		return [
			`${citePrefix(`${title}, ${data.cityName}`)} ${alertSections[key][locale]}. ${citeDates({ from: evidence.start_date, to: evidence.end_date }, locale)}.`,
			key === 'answer' && result.form === 'measure' && result.state === 'measured'
				? alertReadings(result, locale)
						.map(({ label, reading }) => `${label}${locale === 'fr' ? '\u00a0' : ''}: ${reading}.`)
						.join(' ')
				: '',
			lastGood ? lastGoodNote[locale] : '',
			recordSectionLinks(share, key).share,
		]
			.filter(Boolean)
			.join(' ');
	}
	function groupDateRanges(
		days: readonly string[],
		reasonFor?: (day: string) => string | undefined,
	) {
		const ranges: { from: string; to: string; reason: string | undefined }[] = [];
		for (const day of [...new Set(days)].sort()) {
			const reason = reasonFor?.(day);
			const previous = ranges.at(-1);
			if (
				previous &&
				previous.reason === reason &&
				Date.parse(day) - Date.parse(previous.to) === 86_400_000
			) {
				previous.to = day;
			} else {
				ranges.push({ from: day, to: day, reason });
			}
		}
		return ranges;
	}

	const formatAlertDays = (
		days: readonly string[] | undefined,
		reasons?: Readonly<Record<string, string>>,
	) =>
		groupDateRanges(days ?? [], reasons ? (day) => reasons[day] : undefined).map((range) => {
			const span = dateRange({ from: range.from, to: range.to }, locale);
			return reasons ? `${span} · ${healthReason(range.reason, locale)}` : span;
		});
</script>

{#snippet actions(
	result?: EngineResult<EngineAnswer>,
	liveTime?: string | null,
	published?: number,
)}
	{#snippet figures()}
		{#each data.sections.filter(({ section }) => section !== 'answer') as { section, answer } (section)}
			{#await answer then cut}
				{#if cut.kind === 'answer'}
					<CiteBlock {locale} text={formatCitation(section, cut.answer, cut.lastGood)} />
				{/if}
			{/await}
		{/each}
	{/snippet}
	<RecordActionGroup
		{locale}
		href={share.href}
		{files}
		figures={!liveMode && result?.kind === 'answer' ? figures : undefined}
	>
		{#snippet citation()}
			{#if liveMode}
				<CiteBlock
					{locale}
					text={[
						citePrefix(`${title}, ${data.cityName}`),
						`${t('Live now', 'En direct')}.`,
						published == null ? '' : publishedAlertCount(published, locale) + '.',
						liveTime ?? '',
						share.href,
					]
						.filter(Boolean)
						.join(' ')}
				/>
			{:else if result?.kind === 'answer'}
				<CiteBlock {locale} text={formatCitation('answer', result.answer, result.lastGood)} />
			{/if}
		{/snippet}
	</RecordActionGroup>
{/snippet}

{#snippet evidenceFooter(evidence?: RecordEvidence, count?: number | null, note?: string)}
	{@const sample = count == null ? null : noticeCount(count, locale)}
	{#if evidence}
		<RecordEvidenceLine {sample} {note} />
	{:else if sample}
		<RecordEvidenceLine {sample} {note} />
	{/if}
{/snippet}

{#snippet lineCell(row: AlertCut)}
	{#if row.key}
		<a
			class="flex min-h-11 min-w-11 flex-wrap items-center gap-x-2 text-primary underline"
			href={localizeHref(`/lines/${encodeURIComponent(row.key)}`, locale, data.city)}
		>
			<span class="w-12"><RoutePlate code={display.line(row.key)} /></span>
			<span>{noticeLineName(display.line(row.key), display.lineName(row.key).name)}</span>
		</a>
	{:else}
		<StateMark state="unknown" {locale} />
	{/if}
{/snippet}

{#snippet cutRows(rows: AlertCut[], group: 'effect' | 'line')}
	{#if rows.length}
		{#if group === 'effect'}
			<dl class="grid grid-cols-1 gap-x-4 gap-y-3 sm:grid-cols-2 lg:grid-cols-4">
				{#each rows as row, index (index)}
					<div class="min-w-0">
						<dt class="wrap-break-word">{alertEffect(row.key, locale)}</dt>
						<dd class={row.value != null ? 'font-heading text-heading font-extrabold' : undefined}>
							{@render cutValue(row)}
						</dd>
					</div>
				{/each}
			</dl>
			{#if rows.some((row) => row.key !== unstatedEffect && row.value != null)}
				<p class="mt-2 text-small text-muted-foreground">
					{t(
						'Effects are the agency’s own categories, kept as published.',
						'Les effets sont les catégories publiées par la société de transport.',
					)}
				</p>
			{/if}
		{:else}
			<DataTable
				caption={alertSections.line[locale]}
				columns={[
					{ key: 'line', header: t('Line', 'Ligne'), rowHeader: true, cell: lineCell },
					{
						key: 'count',
						header: t('Notices', 'Avis'),
						numeric: true,
						cell: cutValue,
					},
				] satisfies readonly DataTableColumn<AlertCut>[]}
				rows={sortAlertLineCut(rows, locale, display.line)}
				key={(row, index) => (row.key ? `line:${row.key}` : `unknown:${index}`)}
				responsive={{ mode: 'rows', primary: 'line', value: 'count', labels: false }}
				pageSize={rows.length > linePageSize ? linePageSize : undefined}
				pageLabels={paging}
				rowAlign="middle"
			/>
		{/if}
	{:else}
		<p>
			{group === 'effect'
				? noAlerts
				: t(
						'No line-specific notices in this view.',
						'Aucun avis propre à une ligne dans cette vue.',
					)}
		</p>
	{/if}
{/snippet}

{#snippet effectCard(
	promise: Awaitable<EngineResult<EngineAnswer>>,
	result?: EngineResult<EngineAnswer>,
)}
	{@const rows =
		result?.kind === 'answer' &&
		result.answer.form === 'series' &&
		result.answer.state === 'measured'
			? recordAlertCut(result.answer, 'effect')
			: null}
	{@const stated = rows?.some(({ key, value }) => key !== unstatedEffect && value != null)}
	<!-- The reserve holds the effects while they load; a one-sentence answer keeps no empty space. -->
	<RecordCard
		title={alertSections.effect[locale]}
		{stamp}
		stampRule
		reserve={stated ? effectShape : undefined}
	>
		<!-- Notices with no effect: the card waits as one line, the height of the sentence that says so. -->
		{#if result === undefined}<RecordPending {locale} answer={promise} />
		{:else if rows}
			{#if stated}{@render cutRows(rows, 'effect')}{:else}<p>{effectNotListed}</p>{/if}
		{:else}{@render resultState(result)}{/if}
	</RecordCard>
{/snippet}

{#snippet recordEffects(promise: Awaitable<EngineResult<EngineAnswer>>)}
	<div id="effect" class="scroll-mt-24">
		{#await promise}{@render effectCard(promise)}{:then result}{@render effectCard(
				promise,
				result,
			)}{/await}
	</div>
{/snippet}

{#snippet cutValue(row: AlertCut)}
	{#if row.value == null}<StateMark state={recordStateFor(row.state ?? 'not_measured')} {locale} />
	{:else}{tally(row.value, locale)}{/if}
{/snippet}

{#snippet resultState(
	result: EngineResult<EngineAnswer>,
	shape?: import('../record/recordWaiting.ts').RecordWaiting,
)}
	{#if result.kind === 'busy'}
		<RecordPending {locale} {shape} busy />
	{:else if result.kind === 'unreachable' && result.retry}
		<RecordUnavailable {locale} retry={result.retry} />
	{:else if result.kind === 'answer' && result.answer.state === 'not_tracked'}
		<p>{alertsNotTrackedOnDates(operator, locale)}</p>
	{:else if result.kind === 'answer'}
		<StateMark state={recordStateFor(result.answer.state ?? 'not_measured')} {locale} />
	{:else}
		<StateNotice presentation="frameless" title={recordMessage(result, locale) ?? unavailable} />
	{/if}
{/snippet}

{#snippet recordLines()}
	{@const promise = section('line')}
	{#snippet cutCard(result?: EngineResult<EngineAnswer>)}
		{@const reading =
			result?.kind === 'answer' &&
			result.answer.form === 'series' &&
			(result.answer.cells.length || result.answer.state === 'measured')
				? result.answer
				: null}
		{@const rows = reading ? recordAlertCut(reading, 'line') : []}
		<RecordCard
			interactive
			title={alertSections.line[locale]}
			{stamp}
			stampRule
			reserve={!result || result.kind === 'busy' || rows.length ? lineShape : undefined}
		>
			{#if reading}
				{@render cutRows(rows, 'line')}
			{:else if result}
				{@render resultState(result, lineShape)}
			{:else if promise}
				{#key promise}<RecordPending {locale} answer={promise} shape={lineShape} />{/key}
			{/if}
			{#snippet evidence()}
				{#if reading}
					{@render evidenceFooter(
						reading.evidence,
						rows.length === 1 ? rows[0]?.value : undefined,
						result?.kind === 'answer' && result.lastGood ? lastGoodNote[locale] : undefined,
					)}
				{/if}
			{/snippet}
		</RecordCard>
	{/snippet}
	<div id="line" class="scroll-mt-24">
		{#await promise}{@render cutCard()}{:then result}{@render cutCard(result)}{/await}
	</div>
{/snippet}

{#snippet messageList(cards: AlertCard[], live: boolean)}
	<AlertList
		{cards}
		{locale}
		city={data.city}
		timeZone={data.timeZone}
		{live}
		counted={live ? 'notices' : 'wordings'}
		pageSize={noticesShape.count}
	/>
{/snippet}

{#snippet archive(result?: EngineResult<EngineAnswer>)}
	{@const reading =
		result?.kind === 'answer' &&
		result.answer.form === 'measure' &&
		result.answer.state === 'measured'
			? result.answer
			: null}
	{#if reading}
		{#if noticeTotal(reading.value) === 0}
			<p>
				{noPublishedNotices(
					operator,
					'network',
					locale,
					!reading.evidence.days_not_measured.length && !reading.evidence.days_not_tracked?.length,
				)}
			</p>
		{:else if reading.evidence.alert_messages?.length}
			<p class="mb-3 text-small text-muted-foreground" data-slot="notice-wording-note">
				{noticeWordingNote[locale]}
			</p>
			{#key messages}
				{@render messageList(recordAlertCards(reading.evidence.alert_messages), false)}
			{/key}
		{:else}
			<p>{t('Message text is unavailable.', 'Le texte des avis est indisponible.')}</p>
		{/if}
		{@render evidenceFooter(
			reading.evidence,
			undefined,
			result?.kind === 'answer' && result.lastGood ? lastGoodNote[locale] : undefined,
		)}
	{:else if result}
		{@render resultState(result, noticesShape)}
	{:else if messages}
		<AlertFiltersWaiting {locale} />
		{#key messages}<RecordPending shape={noticesShape} {locale} answer={messages} />{/key}
	{:else}
		<p>{alertDetailsLimit[locale]}</p>
	{/if}
{/snippet}

{#snippet recordAbout(reading?: RecordMeasure)}
	{@const evidence = reading?.evidence}
	{@const missing = formatAlertDays(
		evidence?.days_not_measured,
		evidence?.days_not_measured_reasons,
	)}
	{@const untracked = formatAlertDays(evidence?.days_not_tracked)}
	<div>
		<span id="day"></span><span id="hour"></span><span id="stop"></span><span id="cause"></span>
		<AboutFigures
			title={t('About these figures', 'À propos de ces chiffres')}
			compact
			fields={[
				{
					key: 'period',
					label: t('Period', 'Période'),
					text: data.period ? dateRange(data.period, locale) : null,
				},
				{
					key: 'counts',
					label: t('Counted', 'Ce qui est compté'),
					text: countedNotice[locale],
				},
				{
					key: 'coverage',
					label: t('Coverage', 'Couverture'),
					text: reading?.coverage_note?.[locale] ?? null,
				},
				{
					key: 'missing',
					label: t('Days not measured', 'Jours non mesurés'),
					text: missing.join(' · '),
				},
				{
					key: 'untracked',
					label: t(
						`Days ${PRODUCT_NAME} has no record of notices`,
						`Jours où ${PRODUCT_NAME} n’a aucune archive des avis`,
					),
					text: untracked.join(' · '),
				},
				aboutMethodField(localizeHref('/metrics', locale, data.city), locale),
				{
					key: 'source',
					label: t('Source', 'Source'),
					text: data.operator
						? t(
								`Notices published by ${data.operator}.`,
								[
									`Avis publiés par ${frenchAgency(operator).subject}.`,
									agencyName(data.operator, page.data.provider).englishOnly
										? publishesInEnglishOnly(operator)
										: null,
								]
									.filter(Boolean)
									.join(' '),
							)
						: null,
				},
			]}
		/>
	</div>
{/snippet}

{#snippet recordLead(result: EngineResult<EngineAnswer>, count: number, published: number)}
	{#snippet recordActions()}{@render actions(result)}{/snippet}
	<RecordAnswer
		value={tally(count, locale)}
		sentence={alertAnswerSentence(count, locale, false)}
		{locale}
		time={stamp}
		evidence={{
			sample: count === published ? '' : noticeCountEvidence(count, published, operator, locale),
			lastGood: result.kind === 'answer' && result.lastGood,
		}}
		actions={recordActions}
		fullWidthContext
	>
		{#snippet meta()}<p>{scope}</p>{/snippet}
	</RecordAnswer>
{/snippet}

{#snippet liveAbout(age: string | null)}
	<AboutLiveFigures
		{locale}
		operator={locale === 'fr' && data.operator ? frenchAgency(operator).subject : data.operator}
		healthLink={localizeHref('/status', locale, data.city)}
		errorLink={aboutTransitHref(localizeHref('/metrics', locale, data.city))}
		scope={t(
			`Notices in effect at this moment, in the data ${PRODUCT_NAME} last received.`,
			'Les avis en vigueur en ce moment, dans les dernières données reçues.',
		)}
		statusLabel={t('How a notice counts', 'Quand un avis compte')}
		definition={t(
			'A notice counts when this moment falls inside one of its published periods, or when the agency gives no period.',
			'Un avis compte quand ce moment se trouve dans une de ses périodes publiées, ou quand la société de transport ne publie aucune période.',
		)}
		captureText={t(`Notices: ${age ?? 'unavailable'}.`, `Avis\u00a0: ${age ?? 'indisponibles'}.`)}
	/>
{/snippet}

<Surface>
	<RecordScreen>
		{#if data.tracked && !answer && !data.capture}<RecordGroup
				><ScreenTitle {title} {subtitle} /></RecordGroup
			>{/if}
		<div class="contents" data-slot="screen-content">
			{#if !data.tracked}
				<RecordGroup>
					<ScreenTitle {title} {subtitle} />
					<div data-slot="screen-state" class="max-w-[42rem]">
						<StateNotice
							title={t('Not published', 'Non publié')}
							glyph="□"
							role="status"
							body={alertsNotPublished(
								{ name: data.operator ?? data.cityName, frenchOf: data.operatorOf },
								locale,
								Boolean(data.officialAlertsUrl),
							)}
						>
							{#snippet action()}
								{#if data.officialAlertsUrl}
									<a
										class="inline-flex min-h-11 max-w-[calc(100cqi-2.5rem)] items-center text-primary underline"
										href={data.officialAlertsUrl}
									>
										{officialAlertsLabel(locale)}
									</a>
								{/if}
							{/snippet}</StateNotice
						>
					</div>
				</RecordGroup>
			{:else if liveMode && data.capture}
				<LiveCapture city={data.city} capture={data.capture}>
					{#snippet pending()}
						<RecordGroup density="compact"
							><ScreenTitle {title} {subtitle} />
							<div data-slot="screen-answer">
								<RecordPending {locale} live shape={answerWaiting} />
							</div>
							<RecordCard title={alertSections.effect[locale]} stampRule
								><RecordPending {locale} live /></RecordCard
							></RecordGroup
						>
						<RecordGroup density="compact">
							<NoticeSection
								id="alerts-log-waiting"
								title={t('In effect now', 'En vigueur maintenant')}
							>
								<AlertFiltersWaiting {locale} />
								<RecordPending {locale} live shape={noticesShape} />
							</NoticeSection>
							<RecordCard title={alertSections.line[locale]} stampRule reserve={lineShape}
								><RecordPending {locale} live shape={lineShape} /></RecordCard
							>
						</RecordGroup>
						<RecordGroup density="compact">{@render liveAbout(null)}</RecordGroup>
					{/snippet}
					{#snippet children(snapshot, now)}
						{@const alertFeed = captureFamily(snapshot, 'alerts')}
						{@const alertHealth = captureFeedHealth(alertFeed, now)}
						{@const alertPaused = pauseNotice([alertHealth], locale)}
						{@const age = captureAge(alertFeed?.captured_at ?? null, now, locale, { short: false })}
						{@const alertReady = !!(
							snapshot?.alerts &&
							alertFeed?.captured_at &&
							alertHealth.state === 'live'
						)}
						{@const liveCards = alertReady ? liveAlertCards(snapshot?.alerts ?? [], now) : []}
						{@const liveNotices = groupAlertCards(liveCards)}
						{@const missingEffect = Boolean(
							liveCards?.length && liveCards.every(({ effect }) => !effect),
						)}
						{#if alertReady && alertFeed?.captured_at}
							{@const lineCount = liveNotices.filter(({ routes }) => routes.length).length}
							{@const liveStamp = tickingLiveStamp(new Date(alertFeed.captured_at), locale)}
							{#snippet liveActions()}{@render actions(
									undefined,
									alertFeed.captured_at,
									liveCards.length,
								)}{/snippet}
							<RecordGroup density="compact">
								<ScreenTitle {title} {subtitle} />
								<div id="alerts-window" data-slot="screen-answer">
									<RecordAnswer
										value={tally(liveNotices.length, locale)}
										sentence={alertAnswerSentence(liveNotices.length, locale, true)}
										{locale}
										time={liveStamp}
										actions={liveActions}
									>
										{#snippet meta()}
											<p>
												{t('Counted:', 'Ce qui est compté\u00a0:')}
												{noticeCountEvidence(
													liveNotices.length,
													liveCards.length,
													operator,
													locale,
													true,
												)}
											</p>
											<p>{scope}</p>
										{/snippet}
									</RecordAnswer>
								</div>
								<div id="alerts-breakdown">
									<RecordCard
										title={alertSections.effect[locale]}
										stampRule
										reserve={missingEffect ? undefined : effectShape}
									>
										{#if missingEffect}<p>{effectNotListed}</p>{:else}{@render cutRows(
												liveAlertCut(liveNotices, 'effect'),
												'effect',
											)}{/if}
									</RecordCard>
								</div>
							</RecordGroup>
							<RecordGroup density="compact">
								<NoticeSection id="alerts-log" title={t('In effect now', 'En vigueur maintenant')}>
									{@render messageList(liveCards, true)}
								</NoticeSection>
								<RecordCard
									interactive
									title={alertSections.line[locale]}
									stampRule
									reserve={lineShape}
								>
									{@render cutRows(liveAlertCut(liveNotices, 'line'), 'line')}
									{#snippet evidence()}
										<RecordEvidenceLine sample={noticeCount(lineCount, locale)} />
									{/snippet}
								</RecordCard>
							</RecordGroup>
						{:else if alertPaused}
							{@const pausedStamp = {
								kind: 'live' as const,
								label: stampText(
									liveStamp({
										subject: 'alerts',
										ageSeconds: null,
										pausedLabel: alertPaused.short,
									}),
									locale,
									undefined,
								),
								late: false,
							}}
							<RecordGroup>
								<ScreenTitle {title} {subtitle} />
								<div id="alerts-window" data-slot="screen-answer">
									<RecordAnswer
										value={null}
										{locale}
										time={pausedStamp}
										sentence={alertPaused.message}
									/>
								</div>
							</RecordGroup>
						{:else}
							<RecordGroup>
								<ScreenTitle {title} {subtitle} />
								<div data-slot="screen-state">
									<p>
										<StateMark state="no_live_data" {locale} hiddenLabel />
										{t(
											`${PRODUCT_NAME} could not get current service alerts.`,
											`${PRODUCT_NAME} n’a pas pu obtenir les avis de service en vigueur.`,
										)}
									</p>
								</div>
							</RecordGroup>
						{/if}
						<RecordGroup density="compact">
							{@render liveAbout(age)}
						</RecordGroup>
					{/snippet}
				</LiveCapture>
			{:else if answer}
				{@const effect = section('effect')}
				<RecordGroup density="compact">
					<ScreenTitle {title} {subtitle} />
					<div id="answer" data-slot="screen-answer" class="min-w-0 scroll-mt-24">
						{#await answer}
							<div data-slot="screen-state">
								<RecordPending shape={answerWaiting} {locale} {answer} fullWidthContext />
							</div>
						{:then result}
							{#if result.kind === 'answer' && result.answer.form === 'measure' && result.answer.state === 'measured' && noticeTotal(result.answer.value) != null}
								{@const count = noticeTotal(result.answer.value) ?? 0}
								{@const published = result.answer.value.alert_versions ?? count}
								{#if result.answer.value.notices != null}
									{@render recordLead(result, count, published)}
								{:else}
									<!-- An engine from before the notice count: group the listed notices. -->
									{#await messages}
										{@render recordLead(result, count, published)}
									{:then detail}
										{@const reading =
											detail?.kind === 'answer' &&
											detail.answer.form === 'measure' &&
											detail.answer.state === 'measured'
												? detail.answer
												: null}
										{@render recordLead(
											result,
											(reading && recordNoticeCards(reading)?.length) ?? count,
											reading?.value.alert_versions ?? published,
										)}
									{/await}
								{/if}
							{:else}
								<div data-slot="screen-state">{@render resultState(result)}</div>
							{/if}
						{/await}
					</div>
					{#if effect}{@render recordEffects(effect)}{/if}
				</RecordGroup>
				<RecordGroup density="compact">
					<NoticeSection
						id="messages"
						title={t('Archive for these dates', 'Archives pour ces dates')}
					>
						{#await messages}{@render archive()}{:then result}{@render archive(result)}{/await}
					</NoticeSection>
					{@render recordLines()}
				</RecordGroup>
				<RecordGroup density="compact"
					>{#await answer}{@render recordAbout()}{:then result}{@render recordAbout(
							result.kind === 'answer' && result.answer.form === 'measure'
								? result.answer
								: undefined,
						)}{/await}</RecordGroup
				>
			{:else}
				<RecordGroup>
					<p data-slot="screen-state">
						{t(
							'Choose a period to see the record.',
							'Choisissez une période pour consulter le bilan.',
						)}
					</p>
				</RecordGroup>
			{/if}
		</div>
	</RecordScreen>
</Surface>
