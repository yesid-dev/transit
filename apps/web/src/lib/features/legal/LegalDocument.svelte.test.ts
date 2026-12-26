import { render, within } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import LegalDocument, { addressParts } from './LegalDocument.svelte';
import {
	LEGAL_EFFECTIVE_DATES,
	legalCopy,
	legalDocument,
	REASONS_COUNTED_ON,
	RENAMED_ON,
} from './legal.copy';
import { longDate } from '#lib/site/presenter.ts';

const cases = [
	{ locale: 'fr' as const, kind: 'privacy' as const, title: 'Politique de confidentialité' },
	{ locale: 'fr' as const, kind: 'terms' as const, title: 'Conditions d’utilisation' },
	{ locale: 'en' as const, kind: 'privacy' as const, title: 'Privacy Policy' },
	{ locale: 'en' as const, kind: 'terms' as const, title: 'Terms of Use' },
] as const;

describe('LegalDocument', () => {
	it('exports factual bilingual footer attribution', () => {
		expect(legalCopy.en.footerAttribution).toContain('NOTICE');
		expect(legalCopy.fr.footerAttribution).toContain('NOTICE');
		expect(legalCopy.en.footerAttribution).not.toContain('review');
		expect(legalCopy.fr.footerAttribution).not.toContain('révision');
	});

	it.each(cases)(
		'renders the complete static $locale $kind document',
		({ locale, kind, title }) => {
			const { getByTestId } = render(LegalDocument, { props: { locale, kind } });
			const page = getByTestId('legal-document');
			const copy = legalDocument(locale, kind);

			expect(within(page).getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
			expect(within(page).getAllByRole('heading', { level: 2 })).toHaveLength(copy.sections.length);
			expect(within(page).getByText(copy.effectiveDate)).toHaveAttribute(
				'datetime',
				LEGAL_EFFECTIVE_DATES[kind],
			);
			expect(within(page).queryByRole('button')).not.toBeInTheDocument();
			// jest-dom turns no-break spaces into spaces, so read the raw text.
			expect(page.querySelector('[data-slot="reading-frame-updated"]')?.textContent).toContain(
				copy.effectiveLabel + (locale === 'fr' ? '\u00a0:' : ':'),
			);
		},
	);

	it.each(['en', 'fr'] as const)(
		'lets %s addresses wrap between their parts without changing the text',
		(locale) => {
			const { getByTestId } = render(LegalDocument, { props: { locale, kind: 'privacy' } });
			const page = getByTestId('legal-document');
			const copy = legalDocument(locale, 'privacy');
			const texts = [...page.querySelectorAll('section p, section li')].map(
				(element) => element.textContent,
			);
			for (const section of copy.sections)
				for (const text of [
					...section.paragraphs,
					...(section.bullets ?? []),
					...(section.links ?? []).map(({ label }) => label),
				])
					expect(texts).toContain(text);
			const contact = [...page.querySelectorAll('section p, section li')].filter((element) =>
				element.textContent?.includes('contact@yesid.dev'),
			);
			expect(contact.length).toBeGreaterThan(0);
			for (const text of contact)
				expect(text.innerHTML.replaceAll('<!---->', '')).toContain('contact@<wbr>yesid.<wbr>dev');
			expect(addressParts('static.cloudflareinsights.com, 2.5 km. Next')).toEqual([
				'static.',
				'cloudflareinsights.',
				'com, 2.5 km. Next',
			]);
			// The product's name is never cut at its dot.
			expect(addressParts('Email transitstats.ca at contact@yesid.dev')).toEqual([
				'Email transitstats.ca at contact@',
				'yesid.',
				'dev',
			]);
		},
	);

	it('keeps the privacy and licensing claims concrete in both languages', () => {
		for (const locale of ['en', 'fr'] as const) {
			const privacy = JSON.stringify(legalDocument(locale, 'privacy'));
			const terms = JSON.stringify(legalDocument(locale, 'terms'));

			expect(privacy).toContain('Cloudflare');
			expect(privacy).toContain('Cloudflare Web Analytics');
			expect(privacy).toContain('static.cloudflareinsights.com');
			expect(privacy).toContain('Geo.ca');
			expect(privacy).toContain('contact@yesid.dev');
			expect(terms).toContain('MIT');
			expect(terms).toContain('NOTICE');
			expect(terms).toContain('ODbL');
			expect(terms).toContain(
				locale === 'fr' ? 'les sociétés de transport ou les villes' : 'any transit agency or city',
			);
			expect(`${privacy}${terms}`.toLowerCase()).not.toContain('placeholder');
		}
		expect(JSON.stringify(legalDocument('en', 'privacy'))).toMatch(
			/URL.*withdraw.*outside Quebec.*30 days/su,
		);
		expect(JSON.stringify(legalDocument('fr', 'privacy'))).toMatch(
			/URL.*retirer.*extérieur du Québec.*30 jours/su,
		);
		expect(JSON.stringify(legalDocument('en', 'privacy'))).toContain('When this policy is amended');
		expect(JSON.stringify(legalDocument('fr', 'privacy'))).toContain(
			'Lorsque la présente politique est modifiée',
		);
		const enPrivacy = JSON.stringify(legalDocument('en', 'privacy'));
		const frPrivacy = JSON.stringify(legalDocument('fr', 'privacy'));
		expect(enPrivacy).toContain('fingerprint of the address, made with a secret key');
		expect(enPrivacy).toContain('midnight UTC');
		expect(enPrivacy).toContain('one-minute counting window');
		expect(enPrivacy).toContain('Search, Map and Live pages');
		expect(enPrivacy).toContain('insert the script');
		expect(enPrivacy).toContain('Pause live updates choice in sessionStorage');
		expect(enPrivacy).toContain('public data address (data.yesid.dev)');
		expect(enPrivacy).toContain('the time Cloudflare received it');
		expect(enPrivacy).toContain('kept indefinitely');
		expect(enPrivacy).toContain('after about three months');
		expect(frPrivacy).toContain('empreinte de l’adresse calculée avec une clé secrète');
		expect(frPrivacy).toContain('minuit UTC');
		expect(frPrivacy).toContain('fenêtre de comptage est d’une minute');
		expect(frPrivacy).toContain('pages Recherche, Carte et En direct');
		expect(frPrivacy).toContain('insérer le script');
		expect(frPrivacy).toContain('choix Suspendre les mises à jour dans sessionStorage');
		expect(frPrivacy).toContain('adresse publique de données (data.yesid.dev)');
		expect(frPrivacy).toContain('l’heure à laquelle Cloudflare la reçoit');
		expect(frPrivacy).toContain('conservés indéfiniment');
		expect(frPrivacy).toContain('après environ trois mois');
		expect(enPrivacy).toContain('public website');
		expect(enPrivacy).not.toContain('public service');
		expect(frPrivacy).toContain('accessible au public');
		expect(frPrivacy).toContain('site public');
		expect(frPrivacy).not.toContain('projet public d’information');
		expect(frPrivacy).not.toContain('service public');
	});

	it.each(['privacy', 'terms'] as const)('keeps EN/FR %s sections aligned', (kind) => {
		const en = legalDocument('en', kind);
		const fr = legalDocument('fr', kind);

		expect(fr.sections.map(({ id }) => id)).toEqual(en.sections.map(({ id }) => id));
		for (const document of [en, fr]) {
			expect(document.sections.length).toBeGreaterThanOrEqual(7);
			expect(
				document.sections.every(({ title, paragraphs }) => title && paragraphs.length > 0),
			).toBe(true);
		}
	});

	it('binds both localized documents to the actual publication date, written as the app writes dates', () => {
		expect(LEGAL_EFFECTIVE_DATES).toEqual({
			privacy: REASONS_COUNTED_ON,
			terms: RENAMED_ON,
			accessibility: RENAMED_ON,
		});
		expect(RENAMED_ON).toMatch(/^\d{4}-\d{2}-\d{2}$/);
		expect(legalDocument('en', 'privacy').effectiveDate).toBe(longDate(REASONS_COUNTED_ON, 'en'));
		expect(legalDocument('en', 'terms').effectiveDate).toBe(longDate(RENAMED_ON, 'en'));
		expect(legalDocument('fr', 'privacy').effectiveDate).toBe(longDate(REASONS_COUNTED_ON, 'fr'));
		expect(legalDocument('fr', 'terms').effectiveDate).toBe(longDate(RENAMED_ON, 'fr'));
	});

	it.each([
		['en', 'Pause live updates', 'until you press Enter', longDate(RENAMED_ON, 'en')],
		['fr', 'Suspendre les mises à jour', 'avant la touche Entrée', longDate(RENAMED_ON, 'fr')],
	] as const)(
		'names the live pause and the city picker on the %s Accessibility page',
		(locale, pause, picker, date) => {
			const page = legalDocument(locale, 'accessibility');
			const text = JSON.stringify(page.sections);
			expect(text).toContain(pause);
			expect(text).toContain(picker);
			expect(page.effectiveDate).toBe(date);
		},
	);

	it.each([
		[
			'en',
			'Use Search and the line, stop and vehicle lists to find a service without using the map.',
			'Exact vehicle positions and some map readings are available on the map.',
		],
		[
			'fr',
			'Utilisez la recherche et les listes de lignes, d’arrêts et de véhicules pour trouver un service sans utiliser la carte.',
			'Les positions exactes des véhicules et certaines mesures sont offertes sur la carte.',
		],
	] as const)(
		'gives the %s keyboard path without promising the lists show everything the map does',
		(locale, path, limit) => {
			const text = JSON.stringify(legalDocument(locale, 'accessibility').sections);
			expect(text).toContain(path);
			expect(text).toContain(limit);
			expect(text).not.toMatch(
				/what the map shows|same information|ce que montre la carte|même information/u,
			);
		},
	);

	it('keeps both Privacy policies free of internal service terms', () => {
		for (const locale of ['en', 'fr'] as const) {
			const text = JSON.stringify(legalDocument(locale, 'privacy').sections);
			expect(text).not.toMatch(/Workers (?:Issues|Logs)|workflow|service worker|suivi d’un lien/u);
		}
		const en = JSON.stringify(legalDocument('en', 'privacy').sections);
		expect(en).toContain('Cloudflare’s error reports are turned off');
		expect(en).toContain('Cloudflare keeps these error logs for at most seven days');
		expect(en).toContain('a link to the automated check');
		expect(en).toContain('A browser offline module can keep on your device');
		const fr = JSON.stringify(legalDocument('fr', 'privacy').sections);
		expect(fr).toContain('le clic sur un lien vers yesid.dev');
		// Both policies name seeing and opening a map card and the two things it adds.
		expect(en).toContain('seeing a map card, opening the map from a map card');
		expect(en).toContain('a map card adds the map view and the kind of page');
		expect(fr).toContain(
			'l’affichage d’une vignette de carte, l’ouverture de la carte depuis une vignette',
		);
		expect(fr).toContain('une vignette, la vue de la carte et le type de page');
		// Both policies cover browser error and retry reports without visitor input.
		expect(en).toContain(
			'When a page or one of its files fails in your browser, or a failed request for page data is tried again',
		);
		expect(en).toContain(
			'when present, the status, the transit network, the route pattern and a position in the site’s own script file',
		);
		expect(fr).toContain(
			'Lorsqu’une page ou l’un de ses fichiers échoue dans votre navigateur, ou qu’une requête de données de page est relancée après un échec',
		);
		expect(fr).toContain(
			'le cas échéant, le statut, le réseau de transport, le modèle de route et une position dans le fichier script du site',
		);
		// Both policies name what picks the first network, and who serves the SQL Explorer's program.
		expect(en).toContain('approximate coordinates, country, province and city Cloudflare derives');
		expect(en).toContain('or the closest network when none matches');
		expect(fr).toContain('les coordonnées approximatives, le pays, la province et la ville');
		expect(fr).toContain('ou le réseau le plus proche si aucune zone ne correspond');
		for (const text of [en, fr]) expect(text.match(/jsDelivr/g)).toHaveLength(2);
		// The log names pages that were slow, not only those that failed.
		expect(en).toContain(
			'Application log entries describe which page or request failed or was slow to load,',
		);
		expect(fr).toContain('décrivent quelle page ou demande a échoué ou tardé à se charger,');
		// Error reports are limited by IP address, as analytics requests are.
		expect(en).toContain(
			'receives analytics requests or error reports, it uses Cloudflare’s rate limiter',
		);
		expect(fr).toContain('reçoit des requêtes d’analyse ou des rapports d’erreur');
		// Both policies end what stays on the device with Cloudflare's robot check outside Canada.
		const lastOnDevice = (locale: 'en' | 'fr') =>
			legalDocument(locale, 'privacy')
				.sections.find(({ id }) => id === 'device-storage')!
				.paragraphs.at(-1);
		expect(lastOnDevice('en')).toBe(
			'If you visit from outside Canada, Cloudflare may first check that you are not a robot. Once you pass, it places a cookie in your browser, for about 30 minutes, so that it does not ask again.',
		);
		expect(lastOnDevice('fr')).toBe(
			'Si vous visitez le site depuis l’extérieur du Canada, Cloudflare peut d’abord vérifier que vous n’êtes pas un robot. Une fois la vérification réussie, l’entreprise dépose un témoin dans votre navigateur, pendant environ 30 minutes, pour ne pas vous demander de la refaire.',
		);
		// Both policies name everything the browser keeps.
		expect(en).toMatch(/localStorage to remember [^.]*which panels you left open or closed\./u);
		expect(en).toContain(
			'It also notes, while the tab is open, the address of a page that was just reloaded, and when.',
		);
		expect(fr).toMatch(
			/localStorage pour mémoriser [^.]*les panneaux laissés ouverts ou fermés\./u,
		);
		expect(fr).toContain(
			'tant que l’onglet est ouvert, l’adresse d’une page qui vient d’être rechargée et le moment du rechargement.',
		);
	});

	it('describes only what this app stores and sends, without the old site', () => {
		for (const locale of ['en', 'fr'] as const) {
			const text = JSON.stringify([
				legalDocument(locale, 'privacy'),
				legalDocument(locale, 'terms'),
			]);
			for (const gone of ['receipt', 'reçu', ' /v1', ' /data', 'sections-choice', 'snapshot'])
				expect(text).not.toContain(gone);
			expect(text).not.toContain('instantané');
			expect(text).toContain('localStorage');
			expect(text).toContain('sessionStorage');
		}
		expect(JSON.stringify(legalDocument('en', 'privacy'))).toContain('map legend');
		expect(JSON.stringify(legalDocument('fr', 'privacy'))).toContain(
			'Tout déplier ou Tout replier',
		);
	});
});

describe('generated source credits', () => {
	const licence = (name: string, source: { en: string; fr: string }) => ({
		attribution: { en: `${name} attribution`, fr: `Attribution ${name}` },
		name: { en: `${name} Licence`, fr: `Licence ${name}` },
		url: { en: `https://example.org/${name}/en`, fr: `https://example.org/${name}/fr` },
		source,
	});
	const providers = [
		{ download_licence: licence('Alpha', { en: 'the Alpha Agency', fr: 'de l’Agence Alpha' }) },
		{ download_licence: null },
		{ download_licence: licence('Beta', { en: 'Beta Transit', fr: 'de Beta Transit' }) },
	];

	it('links each published network’s licence on the terms page, in both languages', () => {
		const en = legalDocument('en', 'terms', providers).sections.find(({ id }) => id === 'licenses');
		const fr = legalDocument('fr', 'terms', providers).sections.find(({ id }) => id === 'licenses');
		expect(en?.links?.slice(0, 2)).toEqual([
			{ href: 'https://example.org/Alpha/en', label: 'Data from the Alpha Agency: Alpha Licence' },
			{ href: 'https://example.org/Beta/en', label: 'Data from Beta Transit: Beta Licence' },
		]);
		expect(fr?.links?.slice(0, 2)).toEqual([
			{
				href: 'https://example.org/Alpha/fr',
				label: 'Données de l’Agence Alpha\u00a0: Licence Alpha',
			},
			{ href: 'https://example.org/Beta/fr', label: 'Données de Beta Transit\u00a0: Licence Beta' },
		]);
		expect(en?.links?.length).toBe(
			(legalDocument('en', 'terms').sections.find(({ id }) => id === 'licenses')?.links?.length ??
				0) + 2,
		);
	});

	it('names no network that is not in the published list', () => {
		for (const locale of ['en', 'fr'] as const) {
			const text = JSON.stringify(legalDocument(locale, 'terms', providers));
			expect(text).not.toMatch(/inacti|aucune donnée|no .* data is published/i);
			expect(legalDocument(locale, 'privacy', providers)).toEqual(legalDocument(locale, 'privacy'));
		}
	});

	it('renders the credits as links', () => {
		const { getByRole } = render(LegalDocument, {
			props: { locale: 'en', kind: 'terms', providers },
		});
		expect(getByRole('link', { name: 'Data from Beta Transit: Beta Licence' })).toHaveAttribute(
			'href',
			'https://example.org/Beta/en',
		);
	});

	it('deduplicates identical source credits and allows distinct agencies sharing a licence URL', () => {
		const sharedCcBy = (source: { en: string; fr: string }) => ({
			download_licence: {
				attribution: { en: 'CC BY attribution', fr: 'Attribution CC BY' },
				name: { en: 'CC BY 4.0', fr: 'CC BY 4.0' },
				url: {
					en: 'https://creativecommons.org/licenses/by/4.0/',
					fr: 'https://creativecommons.org/licenses/by/4.0/deed.fr',
				},
				source,
			},
		});
		const multi = [
			sharedCcBy({ en: 'exo', fr: 'd’exo' }),
			sharedCcBy({ en: 'exo', fr: 'd’exo' }),
			sharedCcBy({ en: 'STM', fr: 'de la STM' }),
		];
		const { getAllByRole, getByRole } = render(LegalDocument, {
			props: { locale: 'en', kind: 'terms', providers: multi },
		});
		expect(getAllByRole('link', { name: 'Data from exo: CC BY 4.0' })).toHaveLength(1);
		expect(getByRole('link', { name: 'Data from STM: CC BY 4.0' })).toHaveAttribute(
			'href',
			'https://creativecommons.org/licenses/by/4.0/',
		);
	});
});

it.each([
	[
		'en',
		`Changed on ${longDate(REASONS_COUNTED_ON, 'en')}: the count of data requests now also notes why the service could not answer. On 25 December, this site took the name transitstats.ca, moved to that address and began to count when a map card is seen. Since 24 December, it also receives a short technical report when a page fails or retries in your browser, counts clicks that open the map from a map card, and uses the country, province and city of your connection to pick your first network. Since 17 December, visitors from outside Canada may go through a Cloudflare robot check, which sets a short-lived cookie. Since 4 December, the SQL Explorer downloads its program from jsDelivr and DuckDB. Nothing else about what it collects, why, or who handles it has changed. Choices saved in your browser at the old address, such as the theme, do not carry over.`,
	],
	[
		'fr',
		`Modifié le ${longDate(REASONS_COUNTED_ON, 'fr')}\u00a0: le décompte des requêtes de données note maintenant aussi pourquoi le service n’a pas pu répondre. Le 25 décembre, ce site a pris le nom transitstats.ca, a déménagé à cette adresse et a commencé à compter l’affichage des vignettes qui mènent à la carte. Depuis le 24 décembre, il reçoit aussi un court rapport technique lorsqu’une page échoue ou redemande des données dans votre navigateur, compte les clics qui ouvrent la carte depuis une vignette et utilise le pays, la province et la ville de votre connexion pour choisir votre premier réseau. Depuis le 17 décembre, les personnes qui visitent le site depuis l’extérieur du Canada peuvent passer par une vérification antirobot de Cloudflare, qui dépose un témoin de courte durée. Depuis le 4 décembre, l’explorateur SQL télécharge son programme depuis jsDelivr et DuckDB. Rien d’autre n’a changé dans les renseignements recueillis, leur utilisation ou les fournisseurs. Les choix enregistrés dans votre navigateur à l’ancienne adresse, comme le thème, ne suivent pas.`,
	],
] as const)('says what the last privacy amendment changed, in %s', (locale, notice) => {
	const { container, unmount } = render(LegalDocument, { props: { kind: 'privacy', locale } });
	const shown = container.querySelector('[data-slot="legal-amendment"]')!;
	expect(shown.textContent!.replace(/[ \n\t]+/g, ' ').trim()).toBe(notice);
	unmount();
	const terms = render(LegalDocument, { props: { kind: 'terms', locale } });
	expect(terms.container.querySelector('[data-slot="legal-amendment"]')).toBeNull();
});
