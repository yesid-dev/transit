// City picker words. Plain data: Node and Playwright import it without the app's aliases.

export const cityPickerCopy = {
	en: {
		find: 'Find a city',
		hint: 'City, agency or province',
		cities: (n: number) => `${n} ${n === 1 ? 'city' : 'cities'}`,
		none: (query: string) => `No city matches “${query}”.`,
		current: 'current city',
	},
	fr: {
		find: 'Trouver une ville',
		hint: 'Ville, société ou province',
		// French: 0 and 1 are singular.
		cities: (n: number) => `${n} ${n <= 1 ? 'ville' : 'villes'}`,
		none: (query: string) => `Aucune ville ne correspond à «\u00a0${query}\u00a0».`,
		current: 'ville actuelle',
	},
} as const;
