import { defineCopy } from '#lib/i18n/copy.ts';
import { frenchAgency, type AgencyName } from '#lib/site/presenter.ts';

export const footerCopy = defineCopy({
	fr: {
		tagline:
			'Un bilan public et indépendant du service de transport effectué. Pas un planificateur de trajets.',
		/** Who wrote the code, in the owner's words. `link` leads to the repository. */
		aiNote: {
			before:
				'L’IA a écrit la majeure partie du code. Les décisions, c’est moi qui les ai prises. Ça me fait plaisir d’expliquer, et ',
			link: 'le code est ouvert',
			after: ', alors n’hésitez pas à fouiller un peu.',
		},
		navAria: 'Pied de page',
		exploreLabel: 'Explorer',
		providerFallback: 'la société de transport',

		disclaimer: (agency: AgencyName) =>
			`Site non officiel, sans affiliation ${frenchAgency(agency).with}.`,
		legalAttribution:
			'Les droits liés au code ouvert et au contenu tiers sont indiqués dans les conditions, le fichier NOTICE et les crédits de source.',
		auditLabel: 'Vérification',
		reportsLabel: 'Rapports',
		infoLabel: 'Information',
		dataLabel: 'Données',
		shortLinks: {
			'/download': 'Téléchargements',
			'/rankings?kind=departure': 'Trajets et véhicules',
		},
	},
	en: {
		tagline: 'An independent public record of the transit service delivered. Not a trip planner.',
		/** The README has two more sentences between these; a test keeps the shared ones equal. */
		aiNote: {
			before: 'AI built most of the code. I made the decisions. Happy to explain, and ',
			link: 'the code is open',
			after: ', so feel free to poke around.',
		},
		navAria: 'Footer',
		exploreLabel: 'Explore',
		providerFallback: 'the transit agency',

		disclaimer: (agency: AgencyName) => `Unofficial website, not affiliated with ${agency.name}.`,
		legalAttribution:
			'Open-source and third-party rights are identified in the Terms, NOTICE file and source credits.',
		dataLabel: 'Data',
		shortLinks: { '/download': 'Downloads', '/rankings?kind=departure': 'Trips and vehicles' },
		auditLabel: 'Audit',
		reportsLabel: 'Reports',
		infoLabel: 'Information',
	},
});
