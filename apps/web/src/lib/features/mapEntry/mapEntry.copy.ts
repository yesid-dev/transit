/** The map entry card's words. No trailing full stops: a line has to fit beside the picture. */
export const mapEntryCopy = {
	en: {
		/** The whole city: each map's door, and the line under it when there is no live fact. */
		network: {
			live: { title: 'Open the live map', line: 'Where vehicles are' },
			record: { title: 'Open the Record map', line: 'Where service ran late' },
		},
		/** The words after the count of late vehicles. */
		late: (one: boolean) => (one ? 'vehicle late now' : 'vehicles late now'),
		noneLate: 'No vehicle late now',
		/** One stop, by the code on its sign. */
		stop: {
			live: {
				title: (code: string | null) => `${code ? `Stop ${code}` : 'This stop'} on the live map`,
				line: 'Vehicles on their way to this stop',
			},
			record: {
				title: (code: string | null) => `${code ? `Stop ${code}` : 'This stop'} on the Record map`,
				line: 'Late arrivals here and at nearby stops',
			},
		},
		/** The words after a stop's share of late arrivals. */
		lateHere: 'of arrivals here were late',
		/** The words before the minutes left, or before "now" for a vehicle that is due. */
		next: (line: string, due: boolean) => `Next: line ${line}${due ? '' : ' in'}`,
		due: 'now',
	},
	fr: {
		network: {
			live: { title: 'Ouvrir la carte en direct', line: 'Où sont les véhicules' },
			record: { title: 'Ouvrir la carte du bilan', line: 'Où le service a été en retard' },
		},
		late: (one: boolean) => (one ? 'véhicule en retard' : 'véhicules en retard'),
		noneLate: 'Aucun véhicule en retard',
		stop: {
			live: {
				title: (code: string | null) =>
					`${code ? `Arrêt ${code}` : 'Cet arrêt'} sur la carte en direct`,
				line: 'Véhicules en route vers cet arrêt',
			},
			record: {
				title: (code: string | null) =>
					`${code ? `Arrêt ${code}` : 'Cet arrêt'} sur la carte du bilan`,
				line: 'Retards ici et aux arrêts voisins',
			},
		},
		lateHere: 'des passages ici étaient en retard',
		next: (line: string, due: boolean) =>
			`Prochain véhicule\u00a0: ligne ${line}${due ? '' : ' dans'}`,
		due: 'maintenant',
	},
} as const;
