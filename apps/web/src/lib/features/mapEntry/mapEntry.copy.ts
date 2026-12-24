type Line = { readonly number: string | null; readonly label: string };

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
		/** One stop or line, on its map. */
		on: {
			live: (name: string) => `${name} on the live map`,
			record: (name: string) => `${name} on the Record map`,
		},
		/** By the code on its sign. */
		stop: {
			name: (code: string | null) => (code ? `Stop ${code}` : 'This stop'),
			live: 'Vehicles on their way to this stop',
			record: 'Late arrivals here and at nearby stops',
		},
		/** By its number, or by its name when it has none. */
		line: {
			name: ({ number, label }: Line) => (number ? `Line ${number}` : label),
			live: 'Where its vehicles are',
			record: 'Where this line ran late',
		},
		/** The words after a stop's share of late arrivals. */
		lateHere: 'of arrivals here were late',
		/** The words before the minutes left, or before "now" for a vehicle that is due. */
		next: (line: string, due: boolean) => `Next: line ${line}${due ? '' : ' in'}`,
		due: 'now',
		/** The words around the late share of the line's latest stop. */
		mostLate: 'Most late arrivals:',
		atStop: (stop: string) => `at ${stop}`,
		/** The words around the minutes of the line's latest vehicle. */
		furthestBehind: 'Furthest behind:',
		nextStop: (stop: string) => `, next stop ${stop}`,
	},
	fr: {
		network: {
			live: { title: 'Ouvrir la carte en direct', line: 'Où sont les véhicules' },
			record: { title: 'Ouvrir la carte du bilan', line: 'Où le service a été en retard' },
		},
		late: (one: boolean) => (one ? 'véhicule en retard' : 'véhicules en retard'),
		noneLate: 'Aucun véhicule en retard',
		on: {
			live: (name: string) => `${name} sur la carte en direct`,
			record: (name: string) => `${name} sur la carte du bilan`,
		},
		stop: {
			name: (code: string | null) => (code ? `Arrêt ${code}` : 'Cet arrêt'),
			live: 'Véhicules en route vers cet arrêt',
			record: 'Retards ici et aux arrêts voisins',
		},
		line: {
			name: ({ number, label }: Line) => (number ? `Ligne ${number}` : label),
			live: 'Où sont ses véhicules',
			record: 'Où cette ligne a été en retard',
		},
		lateHere: 'des passages ici étaient en retard',
		next: (line: string, due: boolean) =>
			`Prochain véhicule\u00a0: ligne ${line}${due ? '' : ' dans'}`,
		due: 'maintenant',
		mostLate: 'Le plus de retards\u00a0:',
		atStop: (stop: string) => `à l’arrêt ${stop}`,
		furthestBehind: 'Plus en retard\u00a0:',
		nextStop: (stop: string) => `, prochain arrêt ${stop}`,
	},
} as const;
