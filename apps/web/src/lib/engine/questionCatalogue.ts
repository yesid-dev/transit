// The Question catalogue the Engine declares, read from the web's generated copy. Refresh
// question-catalogue.json from apps/engine with
// `uv run --locked python -m transit_engine.question_catalogue`; never edit it by hand.
// The web keeps its own copy because the Engine host builds the warm runner from apps/web alone.
import catalogue from './question-catalogue.json' with { type: 'json' };

export type CatalogueRule = {
	kind: 'one_of' | 'pattern' | 'integer' | 'schedule_id' | 'date' | 'line_ids' | 'id_list';
	values?: string[];
	pattern?: string;
	minimum?: number;
	maximum?: number;
};

export type CatalogueParam = {
	name: string;
	required: boolean;
	rule?: CatalogueRule;
	/** The Engine's value when the parameter is left out. */
	default?: string;
	/** False for a parameter only the proxy reads. */
	forwarded?: false;
};

export type CatalogueQuestion = {
	name: string;
	/** "path": asked as /v2/{city}/{name}; "none": /v2/{name}. */
	city: 'path' | 'none';
	params: CatalogueParam[];
};

export const QUESTIONS: ReadonlyMap<string, CatalogueQuestion> = new Map(
	(catalogue.questions as CatalogueQuestion[]).map((question) => [question.name, question]),
);

/** One parameter of a catalogue question; a missing one is a stale copy, so it throws. */
export function catalogueParam(question: string, name: string): CatalogueParam {
	const param = QUESTIONS.get(question)?.params.find((entry) => entry.name === name);
	if (!param) throw new Error(`question-catalogue.json: ${question} has no ${name}`);
	return param;
}

/** The steps, in minutes, a Fleet supply question may ask for. */
export const FLEET_SUPPLY_STEPS = [15, 60] as const;
export type FleetSupplyStep = (typeof FLEET_SUPPLY_STEPS)[number];

const step = catalogueParam('fleet-supply', 'step');
if (step.rule?.values?.join() !== FLEET_SUPPLY_STEPS.join() || !step.default) {
	throw new Error('question-catalogue.json: Fleet supply steps differ from the web');
}

/** The step the Engine takes when a Fleet supply question leaves it out. */
export const DEFAULT_FLEET_SUPPLY_STEP = Number(step.default) as FleetSupplyStep;
