// These scenarios change the catalogue or timetable behind the same upstream URL.
// Requests for each scenario need their own application cache.
export const fixtureWorkerBindings = {
	alerts: 'FIXTURE_ALERTS',
	'cold-city': 'FIXTURE_COLD_CITY',
	'first-day': 'FIXTURE_FIRST_DAY',
	'lines-named': 'FIXTURE_LINES_NAMED',
	'long-credit': 'FIXTURE_LONG_CREDIT',
	'neutral-labels': 'FIXTURE_NEUTRAL_LABELS',
	'record-yesterday': 'FIXTURE_RECORD_YESTERDAY',
	'schedule-isolation': 'FIXTURE_SCHEDULE_ISOLATION',
	stops: 'FIXTURE_STOPS',
	'stops-pagination': 'FIXTURE_STOPS_PAGINATION',
	'stops-volume': 'FIXTURE_STOPS_VOLUME',
};
