<script lang="ts">
	import { Badge, type BadgeVariant } from '@yesid/ui/badge';
	import { DashboardGrid } from '@yesid/ui/layout';
	import { FactList, FactRow } from '@yesid/ui/reporting';
	import type { Locale } from '#lib/i18n/index.ts';
	import type {
		FeedValidationReport,
		FeedValidationStatus,
		RealtimeEndpoint,
	} from '#lib/schemas/feed_validation.ts';
	import { clockTime, longDate, singularCount, type AgencyName } from '#lib/site/presenter.ts';
	import type { Awaitable } from '#lib/site/ready.ts';
	import { providerLocalDateKey } from '#lib/utils/time.ts';
	import RecordCard from '../record/RecordCard.svelte';
	import { choose, tally } from '../record/recordText.ts';
	import {
		FEED_AUDIT_STATES,
		feedAuditReason,
		feedFamilyName,
		realtimeAuditNotices,
		scheduleAuditNotices,
		validatorVersion,
		type AuditNotice,
	} from './feedValidation.ts';

	/*
	 * How the agency formats the files it publishes, as MobilityData's validators read them. It says
	 * nothing about service, so it has its own card and its own date. A city without a published
	 * audit draws nothing at all. The rules stay closed until asked for, so the screen stays calm.
	 */
	let {
		validation,
		locale,
		timeZone = 'UTC',
		agency = null,
	}: {
		/** The city's published audit. Null, or still on its way, draws nothing. */
		validation: Awaitable<FeedValidationReport | null | undefined>;
		locale: Locale;
		/** The city's time zone, for the time of each feed's last capture. */
		timeZone?: string;
		/** Whose files these are, for a check the agency leaves nothing to read. */
		agency?: AgencyName | null;
	} = $props();

	const t = (en: string, fr: string) => choose(locale, en, fr);
	const colon = $derived(t(':', '\u00a0:'));
	const newTab = $derived(t('(opens in a new tab)', '(s’ouvre dans un nouvel onglet)'));

	type Severity = AuditNotice['severity'];
	type Count = { severity: Severity; total: number; rules: number };
	// The kit's own chip variants: a word in each, so the colour never carries the meaning alone.
	const severities = $derived<
		Record<Severity, { variant: BadgeVariant; one: string; many: string }>
	>({
		ERROR: { variant: 'destructive', one: t('Error', 'Erreur'), many: t('Errors', 'Erreurs') },
		WARNING: {
			variant: 'outline',
			one: t('Warning', 'Avertissement'),
			many: t('Warnings', 'Avertissements'),
		},
		INFO: { variant: 'tag', one: t('Info', 'Info'), many: t('Info', 'Infos') },
	});

	/** A check's counts, only where it ran: a check that did not run has no zeros to show. */
	function counts(
		section: FeedValidationReport['schedule'] | FeedValidationReport['realtime'],
	): Count[] | null {
		const found = section.counts;
		if (section.status !== 'ok' || !found) return null;
		return [
			{ severity: 'ERROR', total: found.errors, rules: found.error_types },
			{ severity: 'WARNING', total: found.warnings, rules: found.warning_types },
			...('infos' in found
				? [{ severity: 'INFO' as const, total: found.infos, rules: found.info_types }]
				: []),
		];
	}
	const clean = (rows: Count[]) =>
		rows.every(({ severity, total }) => severity === 'INFO' || total === 0);
	const rulesIn = (rules: number) =>
		t(
			`in ${tally(rules, locale)} ${rules === 1 ? 'rule' : 'rules'}`,
			`dans ${tally(rules, locale)} ${singularCount(rules, locale) ? 'règle' : 'règles'}`,
		);
	const occurrences = (total: number) =>
		t(
			`${tally(total, locale)} ${total === 1 ? 'occurrence' : 'occurrences'}`,
			`${tally(total, locale)} ${singularCount(total, locale) ? 'occurrence' : 'occurrences'}`,
		);
	const capturesChecked = (polls: number) =>
		t(
			`${tally(polls, locale)} ${polls === 1 ? 'received file' : 'received files'} checked`,
			`${tally(polls, locale)} ${singularCount(polls, locale) ? 'fichier reçu vérifié' : 'fichiers reçus vérifiés'}`,
		);
	/** The card's one date style, with the city's clock time where the time matters. */
	const capturedAt = (iso: string) =>
		`${longDate(providerLocalDateKey(iso, timeZone)!, locale)}, ${clockTime(new Date(iso), locale, timeZone)}`;
	/** An endpoint is named by its family; its own id only tells two feeds of one family apart. */
	function endpointName(endpoint: RealtimeEndpoint, all: readonly RealtimeEndpoint[]) {
		return {
			family: feedFamilyName(endpoint.family, locale) ?? endpoint.family,
			id:
				all.filter(({ family }) => family === endpoint.family).length > 1 ? endpoint.endpoint : '',
		};
	}
	const hasControls = (report: FeedValidationReport) =>
		[report.schedule, report.realtime].some(
			(section) =>
				section.validator.source_url !== null ||
				(counts(section) !== null && section.notices.length > 0),
		);
</script>

{#snippet externalLink(href: string, label: string, standalone: boolean)}
	<a
		class={[
			'text-primary underline [overflow-wrap:anywhere]',
			standalone && 'inline-flex min-h-11 max-w-full items-center',
		]}
		{href}
		target="_blank"
		rel="noopener noreferrer">{label}<span class="sr-only">{' ' + newTab}</span></a
	>
{/snippet}

{#snippet validatorLine(validator: FeedValidationReport['schedule']['validator'])}
	{@const version = validatorVersion(validator.version)}
	<p class="text-small text-muted-foreground" data-slot="feed-audit-validator">
		{t('Checked with', 'Vérifié avec')}
		{#if validator.source_url}{@render externalLink(
				validator.source_url,
				validator.name,
				false,
			)}{:else}{validator.name}{/if}{#if version}, version <span class="tabular-nums"
				>{version}</span
			>{/if}.
	</p>
{/snippet}

{#snippet stateLine(status: FeedValidationStatus, error: string | null)}
	<p>
		<span class="inline-flex min-w-0 items-baseline gap-2 font-semibold" data-audit-state={status}>
			<span class="font-mono text-muted-foreground" aria-hidden="true"
				>{FEED_AUDIT_STATES[status].glyph}</span
			>
			<span>{FEED_AUDIT_STATES[status][locale]}</span>
		</span>
	</p>
	<p class="text-small text-muted-foreground">{feedAuditReason(error, locale, agency)}</p>
{/snippet}

{#snippet countRows(rows: Count[], praise: string, complete: boolean)}
	{@const allClean = complete && clean(rows)}
	{@const shown = allClean ? rows.filter(({ total }) => total > 0) : rows}
	{#if allClean}
		<p class="font-semibold" data-slot="feed-audit-clean">
			{t('0 errors, 0 warnings.', '0 erreur, 0 avertissement.')}
			<span class="font-normal">{praise}</span>
		</p>
	{/if}
	{#if shown.length}
		<FactList>
			{#each shown as row (row.severity)}
				<FactRow
					label={severities[row.severity].many}
					detail={row.total > 0 ? rulesIn(row.rules) : undefined}
				>
					<span class="font-semibold" data-count={row.severity}>{tally(row.total, locale)}</span>
				</FactRow>
			{/each}
		</FactList>
	{/if}
{/snippet}

{#snippet noticeList(notices: AuditNotice[], label: string)}
	{#if notices.length}
		<details class="min-w-0" data-slot="feed-audit-notices">
			<!-- The summary keeps its own display, so the browser draws the disclosure marker. -->
			<summary class="min-h-11 cursor-pointer content-center py-2 font-semibold">
				<span>{label}</span>
				<span class="font-normal text-muted-foreground tabular-nums"
					>· {tally(notices.length, locale)}</span
				>
			</summary>
			<ul class="grid min-w-0 gap-4 pt-2" role="list">
				{#each notices as notice (notice.code)}
					<li
						class="grid min-w-0 gap-1 [overflow-wrap:anywhere]"
						data-rule={notice.code}
						data-severity={notice.severity}
					>
						<p class="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
							<Badge variant={severities[notice.severity].variant} size="xs"
								>{severities[notice.severity].one}</Badge
							>
							<code class="min-w-0 font-mono text-small" lang={locale === 'fr' ? 'en' : undefined}
								>{notice.code}</code
							>
							<!-- The rule's name is the validator's own, in English. -->
							<span class="min-w-0 font-semibold" lang={locale === 'fr' ? 'en' : undefined}
								>{notice.title}</span
							>
						</p>
						<p class="text-small text-muted-foreground">
							<span class="tabular-nums">{occurrences(notice.total)}</span>
							{#if notice.families.length}<span>· {notice.families.join(', ')}</span>{/if}
						</p>
						{#if notice.description}
							<p class="text-small" lang={locale === 'fr' ? 'en' : undefined}>
								{notice.description}
							</p>
						{/if}
						{#if notice.intervalNote}
							<p class="text-small" data-slot="feed-audit-interval-note">
								{t(
									'Transit waits more than 35 seconds between requests for this feed, to respect the agency’s usage limits. This warning reflects how often Transit asks for it, not necessarily a slow feed.',
									'Transit attend plus de 35 secondes entre deux demandes de ce flux pour respecter les limites d’utilisation de la société de transport. Cet avertissement reflète la fréquence des demandes de Transit, et pas nécessairement un flux lent.',
								)}
							</p>
						{/if}
						{#if notice.samples.length}
							<div class="grid min-w-0 gap-1 text-small">
								<p class="text-muted-foreground">
									{t('Examples from the validator', 'Exemples fournis par le validateur')}{colon}
								</p>
								<ul
									class="grid min-w-0 gap-1 ps-4"
									role="list"
									lang={locale === 'fr' ? 'en' : undefined}
								>
									{#each notice.samples as sample, index (index)}
										<li class="min-w-0 list-disc font-mono">{sample}</li>
									{/each}
								</ul>
							</div>
						{/if}
						{#if notice.rulesUrl}
							<p>
								{@render externalLink(
									notice.rulesUrl,
									t(`About rule ${notice.code}`, `À propos de la règle ${notice.code}`),
									true,
								)}
							</p>
						{/if}
					</li>
				{/each}
			</ul>
		</details>
	{/if}
{/snippet}

{#await validation}
	<!-- Pending streamed audit renders no placeholder so absent cities do not shift layout. -->
{:then report}
	{#if report}
		{@const schedule = report.schedule}
		{@const realtime = report.realtime}
		{@const scheduleCounts = counts(schedule)}
		{@const realtimeCounts = counts(realtime)}
		<section id="feed-audit" class="min-w-0" data-slot="feed-validation">
			<RecordCard
				title={t('Feed specification audit', 'Audit de conformité des flux')}
				interactive={hasControls(report)}
			>
				<p>
					{t(
						'How the agency formats the timetable and live files it publishes, checked with MobilityData’s open-source validators. This is about file format, not about whether vehicles ran on time.',
						'La façon dont la société de transport structure les fichiers d’horaire et de données en direct qu’elle publie, vérifiée avec les validateurs à code source ouvert de MobilityData. Il s’agit du format des fichiers, et non de la ponctualité des véhicules.',
					)}
				</p>
				<p class="mt-2 text-small text-muted-foreground">
					{t('Files checked for', 'Fichiers vérifiés pour le')}
					<time class="whitespace-nowrap" datetime={report.service_date}
						>{longDate(report.service_date, locale)}</time
					>.
				</p>
				<!-- The grid sets its own margins, so the space above it belongs to this wrapper. -->
				<div class="mt-4 min-w-0">
					<!-- Each check spans two shared rows, so both rule lists open from one line. -->
					<DashboardGrid gutter={false} minTile="20rem" class="items-start">
						<div class="row-span-2 grid min-w-0 grid-rows-subgrid gap-y-3" data-audit="schedule">
							<div class="grid min-w-0 content-start gap-3">
								<h3 class="font-semibold">
									{t('Timetable', 'Horaire')}
								</h3>
								{@render validatorLine(schedule.validator)}
								{#if schedule.edition}
									<p class="text-small text-muted-foreground" data-slot="feed-audit-edition">
										{t('Timetable in effect since', 'Horaire en vigueur depuis le')}
										<time class="whitespace-nowrap" datetime={schedule.edition.effective_date}
											>{longDate(schedule.edition.effective_date, locale)}</time
										>.
										{#if schedule.edition.merged_parts > 1}
											{t(
												`Combined from ${tally(schedule.edition.merged_parts, locale)} timetable files the agency publishes.`,
												`Regroupe ${tally(schedule.edition.merged_parts, locale)} fichiers d’horaire publiés par la société de transport.`,
											)}
										{/if}
									</p>
								{/if}
								{#if scheduleCounts}
									{@render countRows(
										scheduleCounts,
										t(
											'The timetable files pass the validator’s checks.',
											'Les fichiers d’horaire passent les vérifications du validateur.',
										),
										!schedule.system_error_count,
									)}
									{#if schedule.system_error_count}
										<p class="text-small" data-slot="feed-audit-system-errors">
											{t(
												`The validator also reported ${tally(schedule.system_error_count, locale)} internal ${schedule.system_error_count === 1 ? 'error' : 'errors'} of its own, so this check may be incomplete.`,
												`Le validateur a aussi signalé ${tally(schedule.system_error_count, locale)} ${singularCount(schedule.system_error_count, locale) ? 'erreur interne' : 'erreurs internes'}. Cette vérification peut donc être incomplète.`,
											)}
										</p>
									{/if}
								{:else}
									{@render stateLine(
										schedule.status === 'ok' ? 'unavailable' : schedule.status,
										schedule.error,
									)}
								{/if}
							</div>
							{#if scheduleCounts}
								{@render noticeList(
									scheduleAuditNotices(schedule.notices, locale),
									t('Timetable rules reported', 'Règles signalées pour l’horaire'),
								)}
							{/if}
						</div>
						<div class="row-span-2 grid min-w-0 grid-rows-subgrid gap-y-3" data-audit="realtime">
							<div class="grid min-w-0 content-start gap-3">
								<h3 class="font-semibold">
									{t('Live feeds', 'Flux en direct')}
								</h3>
								{@render validatorLine(realtime.validator)}
								{#if realtimeCounts}
									{@render countRows(
										realtimeCounts,
										t(
											'The live feeds pass the validator’s checks.',
											'Les flux en direct passent les vérifications du validateur.',
										),
										realtime.endpoints.length > 0 &&
											realtime.endpoints.every(({ status }) => status === 'ok'),
									)}
								{:else}
									{@render stateLine(
										realtime.status === 'ok' ? 'unavailable' : realtime.status,
										realtime.error,
									)}
								{/if}
								{#if realtime.endpoints.length}
									<div class="grid min-w-0 gap-2">
										<p class="text-small text-muted-foreground">
											{t('Feeds checked', 'Flux vérifiés')}{colon}
										</p>
										<ul class="grid min-w-0 gap-2" role="list" data-slot="feed-audit-endpoints">
											{#each realtime.endpoints as endpoint (endpoint.endpoint)}
												{@const name = endpointName(endpoint, realtime.endpoints)}
												<!-- The mark keeps its own column, so a long name wraps beside it, never under it. -->
												<li
													class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 [overflow-wrap:anywhere]"
													data-endpoint={endpoint.endpoint}
													data-state={endpoint.status}
												>
													<span class="font-mono text-muted-foreground" aria-hidden="true"
														>{FEED_AUDIT_STATES[endpoint.status].glyph}</span
													>
													<span class="grid min-w-0">
														<span>
															{name.family}{colon}
															<span class="font-semibold"
																>{FEED_AUDIT_STATES[endpoint.status][locale]}</span
															>
														</span>
														{#if name.id}
															<code class="font-mono text-small text-muted-foreground"
																>{name.id}</code
															>
														{/if}
														<span class="text-small text-muted-foreground">
															{#if endpoint.status === 'ok'}
																<span class="tabular-nums"
																	>{capturesChecked(endpoint.poll_count)}</span
																>
																{#if endpoint.latest_captured_at_utc}
																	<span>
																		· {t('last received', 'dernière réception')}{colon}
																		<time
																			class="whitespace-nowrap tabular-nums"
																			datetime={endpoint.latest_captured_at_utc}
																			>{capturedAt(endpoint.latest_captured_at_utc)}</time
																		>
																	</span>
																{/if}
															{:else}{feedAuditReason(endpoint.error, locale, agency)}{/if}
														</span>
													</span>
												</li>
											{/each}
										</ul>
									</div>
								{/if}
							</div>
							{#if realtimeCounts}
								{@render noticeList(
									realtimeAuditNotices(realtime.notices, locale),
									t('Live feed rules reported', 'Règles signalées pour les flux en direct'),
								)}
							{/if}
						</div>
					</DashboardGrid>
				</div>
			</RecordCard>
		</section>
	{/if}
{:catch}
	<!-- Treat a dropped stream the same as no audit. -->
{/await}
