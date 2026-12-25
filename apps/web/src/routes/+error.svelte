<script lang="ts">
	import { page } from '$app/state';
	import { ErrorPage } from '@yesid/ui/layout';
	import { getLocalizeHref, pathLocale, type Locale } from '#lib/i18n/index.ts';
	import { detailNotFound, errorDocumentHead, errorPageCopy } from '#lib/site/errorPage.ts';
	import { PRODUCT_NAME } from '#lib/site/deployment.ts';
	import { trackEvent } from '#lib/site/analytics.ts';

	const localizeHref = getLocalizeHref();

	const locale = $derived<Locale>(pathLocale(page.url?.pathname ?? '/'));
	const status = $derived(page.status);
	const is404 = $derived(status === 404);

	const copy = $derived(errorPageCopy[locale]);
	const detailSign = { signLabel: 'STATION' } as const;
	const localized = (suggestions: readonly { label: string; href: string }[]) =>
		suggestions.map((suggestion) => ({
			...suggestion,
			href: localizeHref(suggestion.href, locale),
		}));
	const view = $derived.by(() => {
		const code = is404 ? page.error?.code : undefined;
		if (code === 'TRIP_ENDED') {
			// The server already localized the line's address and kept its city.
			const line = page.error?.line;
			return {
				heading: copy.tripEnded.heading,
				body: copy.tripEnded.body,
				illustration: 'none' as const,
				suggestions: [
					...(line ? [{ href: line, label: copy.tripEnded.line }] : []),
					...localized(copy.tripEnded.suggestions),
				],
			};
		}
		if (code === 'TRIP_UNAVAILABLE')
			return {
				heading: copy.tripUnavailable.heading,
				body: copy.tripUnavailable.body,
				illustration: 'none' as const,
				suggestions: localized(copy.tripUnavailable.suggestions),
			};
		if (code === 'STOP_NOT_FOUND')
			return {
				heading: copy.stopNotFound.heading,
				body: copy.stopNotFound.body,
				...detailSign,
				suggestions: localized(copy.stopNotFound.suggestions),
			};
		const detail = detailNotFound(code, locale);
		if (detail) {
			const departure = code === 'DEPARTURE_NOT_FOUND' && page.error?.line;
			return {
				heading: detail.heading,
				body: departure ? (page.error?.message ?? detail.body) : detail.body,
				...detailSign,
				suggestions: departure
					? [
							{
								href: departure,
								label:
									locale === 'fr' ? 'Voir les départs de la ligne' : 'See departures for this line',
							},
						]
					: localized(detail.suggestions),
			};
		}
		if (is404)
			return {
				heading: copy.notFound.heading,
				body: copy.notFound.description,
				signLabel: 'STATION',
				suggestions: localized(copy.notFound.suggestions),
			};
		const retrySuggestions = [
			{
				href: page.url.origin + page.url.pathname + page.url.search,
				label: locale === 'fr' ? 'Réessayer' : 'Try again',
			},
			{ href: localizeHref('/', locale), label: copy.generic.home },
		];
		if (status === 503 && page.error?.code === 'TEMPORARILY_UNAVAILABLE')
			return {
				heading: page.error.message || copy.unavailable.heading,
				body: copy.unavailable.body,
				illustration: 'none' as const,
				suggestions: retrySuggestions,
			};
		return {
			label: copy.generic.label,
			heading: copy.generic.heading,
			body: copy.generic.body,
			detail: status < 500 ? page.error?.message : undefined,
			suggestions: retrySuggestions,
		};
	});

	const documentHead = $derived(errorDocumentHead(status, locale, page.error?.code));
	let tracked404: string | undefined;
	$effect(() => {
		const path = page.url.pathname;
		if (is404 && path !== tracked404) {
			tracked404 = path;
			trackEvent('404');
		}
	});
</script>

<svelte:head>
	<title>{documentHead.title} · {PRODUCT_NAME}</title>
</svelte:head>

<div data-sveltekit-reload={is404 ? undefined : true}>
	<ErrorPage {status} suggestionsLabel={copy.suggestionsLabel} {...view} />
</div>
