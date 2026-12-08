const states = {
	no_live_data: { glyph: '⊘', en: 'No live data', fr: 'Aucune donnée en direct' },
	not_measured: { glyph: '□', en: 'Not measured', fr: 'Non mesuré' },
	not_published: { glyph: '□', en: 'Not published', fr: 'Non publié' },
	// The agency's file carries the field and its value says it has no information.
	// French stays short: a longer word narrows the table text beside it.
	no_information: { glyph: '⊘', en: 'No information', fr: 'Non précisé' },
	too_few_to_judge: { glyph: '△', en: 'Too few to judge', fr: 'Trop peu de données pour conclure' },
	low_coverage: {
		glyph: '◐',
		en: 'Measured, but too little observed to rank',
		fr: 'Mesuré, mais trop peu observé pour être classé',
	},
	no_frequent_periods: {
		glyph: '⊘',
		en: 'No frequent periods in this selection',
		fr: 'Aucune période de service fréquent dans ce choix',
	},
	unknown: { glyph: '○', en: 'Unknown', fr: 'Inconnu' },
	delay_unknown: { glyph: '○', en: 'Delay unknown', fr: 'Retard inconnu' },
	not_reporting: { glyph: '◇', en: 'Not reporting', fr: 'Sans signalement' },
	alerts_not_tracked: { glyph: '⊠', en: 'Not tracked', fr: 'Non suivi' },
	blocks_not_tracked: { glyph: '⊠', en: 'Not tracked', fr: 'Non suivi' },
	not_tracked: {
		glyph: '⊠',
		en: 'Vehicles are not tracked in this city',
		fr: 'Les véhicules ne sont pas suivis dans cette ville',
	},
} as const;

export type RecordState = keyof typeof states;

export function recordState(state: RecordState) {
	return states[state];
}

export function recordStateFor(state: string | undefined): RecordState {
	switch (state) {
		case 'no_live_data':
		case 'not_tracked':
		case 'not_measured':
		case 'not_published':
		case 'no_information':
		case 'too_few_to_judge':
		case 'low_coverage':
		case 'no_frequent_periods':
		case 'not_reporting':
			return state;
		default:
			return 'unknown';
	}
}
