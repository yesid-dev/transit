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
	},
	fr: {
		network: {
			live: { title: 'Ouvrir la carte en direct', line: 'Où sont les véhicules' },
			record: { title: 'Ouvrir la carte du bilan', line: 'Où le service a été en retard' },
		},
		late: (one: boolean) => (one ? 'véhicule en retard' : 'véhicules en retard'),
		noneLate: 'Aucun véhicule en retard',
	},
} as const;
