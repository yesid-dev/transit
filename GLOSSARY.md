# transitstats.ca

A public dashboard that tells riders how reliable their transit service is, from live feeds and published history.

## Language

**Edition index**:
The list of one provider's dated schedule editions, each with the checksum of its archived source file.

**Edition in force**:
The schedule edition that applies to one provider on one service day: the newest observed edition on or before that day whose calendar span reaches it within the lookback window, falling back to the newest valid edition when none reaches it; for split schedule endpoints, each endpoint chooses independently before merging.

**Object digest**:
The checksum of the stored bytes of one object.
_Avoid_: content digest, ETag

**Content digest**:
The checksum of what a file means, the same whatever form it is stored in.
_Avoid_: object digest

**Archive copy**:
A compressed, write-once copy of past captures or schedules kept under `archive/` in raw storage.
_Avoid_: the alert archive (a published list of alerts)

**Clean day**:
One city's service day rebuilt from its raw captures and schedule into the tables the Record reads. A rebuild under a newer cleaning version is a new clean edition of the same day.
_Avoid_: shadow build, daily dump

**Verdict**:
Whether a ranked entry is worse than, about the same as, or better than the network, judged from its uncertainty range.
_Avoid_: status, badge

**Too few to judge** (FR _trop peu de données pour conclure_):
There are readings, but fewer than the minimum the measure needs to say anything fair. The count and the minimum are shown.
_Avoid_: tentative, low confidence

**Grain**:
The size of a reporting span: day, week or month.
_Avoid_: mode, resolution

**Window**:
One specific span of closed service days that a reading covers, such as the week of 27 October.
_Avoid_: period, range

**Ranking**:
Lines, stops, departures, segments or vehicles ordered worst first by one measure over one window, with their figures and ranks.
_Avoid_: league table

**Record**:
Published figures for completed days.

**Closed day**:
A provider-local day whose figures are final in the published record.
_Avoid_: finished UTC day, build day

**Day 1** (FR _premier jour_):
A city's first capture day: live data exists but there is no Closed day, so the city has no Record yet. Its Record screens say so once, under their title.
_Avoid_: empty record, new city

**Record outcome**:
The one thing a Record reading lets a screen show: pending, busy, unavailable, Not measured, Not published, not tracked, no Record yet (Day 1), or measured.
_Avoid_: result kind, answer state

**Engine**:
The DuckDB query service (`apps/engine`) that answers historical Record questions over clean Parquet tables in local mirror storage or R2.

**Question catalogue**:
The one list of public questions the Engine declares: each question's name, parameters and their rules, lane, and the cache and warm-up policy the proxy applies, and the one form a city id takes. The proxy and the web each read a generated copy at build time.
_Avoid_: route table, question registry

**Answer contract**:
The shape of each Record answer the web reads, declared once in the Engine: every field, whether it is always sent, whether it can be null, the values it takes, and the count, exclusion and value names each measure family sends. The Engine's tests check real answers against it; the web checks its schemas against a generated copy, so a field the Engine renames fails both.
_Avoid_: response types, API schema

**Answer form**:
Which of the shapes a Record answer takes: one figure for each measure asked, a series of cells, a delay distribution, a ranking, or an open data scorecard. The web names it on each answer as it reads it, so a screen tells answers apart by form instead of probing their fields.
_Avoid_: answer kind (a result's kind is answer, busy, unreachable, timeout or unconfigured)

**Capability statement**:
What the running Engine answers, built from its question catalogue and sent in its cities answer: each question, the parameters and values it accepts, and the map readings it draws. The proxy decides from it, before asking, whether to ask a question as is, ask a narrower form, or answer that it is not available yet. An Engine that sends none is read as the frozen baseline of the last release without one.
_Avoid_: feature flags, version check

**Feed family**:
One kind of live data from a provider, such as vehicle positions, trip updates or alerts.
_Avoid_: feed, tier, source

**Feed health**:
What a rider can trust about a feed family right now: not tracked, never loaded, live, stale, refresh unavailable, retrying, or failed with no data. It is the same whether a page reads the live store or the capture answer. Unknown age counts as stale for a retained snapshot; a family that has never loaded is not stale. Refresh unavailable means data is held but the last refresh failed, whether or not that data is also late. Retrying means another attempt after a failure, even when retained data has an unknown age.
_Avoid_: degraded, freshness

**Whose gap**:
Who a late or missing value is owed to. The agency's only when the live answer says its source failed: it published a file that could not be read, or its feed did not answer. That of transitstats.ca when it could not read its own capture or the page could not refresh. Otherwise unknown, and no one is blamed.
_Avoid_: fault, blame, outage owner

**Capture coverage**:
The share of a period during which transitstats.ca held a fresh, usable copy of a feed. It describes the capture of transitstats.ca, not the agency's service. Screens do not say capture: they say data received (FR _données reçues_).
_Avoid_: uptime, feed health (that is the live state)

**Publication age**:
How old a published file is. A newly written file can still carry old agency data.
_Avoid_: feed age, capture age

**Serving capture age**:
How old the capture behind the data on a page is. A newer download that could not be processed does not make that data current.
_Avoid_: latest download age, publication age

**Live age**:
How old the live vehicle data on a page is: vehicle positions and the live metrics drawn from trip updates. It never includes service alerts, which carry their own age because they are checked less often.
_Avoid_: latest data, headline age, freshness

**Trip** (FR _trajet_):
One scheduled run of a vehicle along a line, from its first stop to its last.
_Avoid_: run, journey; in French, _voyage_

**Stop event** (FR _passage à un arrêt_):
One stop in a trip on one service date. A trip that visits the same stop twice has two stop events there.

**Scheduled departure** (FR _départ prévu_):
A line's scheduled trip slot identified by its direction and first departure time in the service day's schedule.

**Trip under way**:
A scheduled trip between its scheduled start and the last moment its prediction is still ahead, with a vehicle reporting it where the provider links vehicles to trips.
_Avoid_: bus on the road, active trip

**Reading**:
One trip in one minute: the newest prediction the agency published for a trip under way, captured during that minute. Not an arrival, and not a whole trip.
_Avoid_: observation, poll, sample

**On time** (FR _à l'heure_):
Between 1 minute early and 5 minutes late against the schedule, both limits included. The same rule applies live and in history, for every provider.
_Avoid_: punctual, OTP, on schedule

**Early** (FR _en avance_):
More than 1 minute ahead of the schedule.
_Avoid_: ahead, running hot

**Late** (FR _en retard_):
More than 5 minutes behind the schedule.
_Avoid_: severe, severely late, major delay, critical

**Late rate** (FR _taux de retard_):
The share of readings that are late.
_Avoid_: severe-delay rate, severe share

**Reported position**:
Where a vehicle said it was in its latest report.
_Avoid_: raw position, actual position

**Estimated position**:
Where a vehicle probably is now, projected along its route from its reported position and corrected when the next report arrives. Shown only when the rider asks for it.
_Avoid_: motion emulation, smooth mode, dead reckoning, interpolated position

**Live notice**:
The one message that tells a rider how far to trust the live data on a page, chosen from the feed health of the feed families that page shows: nothing to report, report behind, refresh unavailable, partial stall, whole-feed stall, unavailable, or no vehicles. When the data is late it says whose gap it is, naming the agency when the gap is the agency's.
_Avoid_: banner, banner state, edge state, alert (alerts are service messages from the agency)

**Silent trip** (FR _trajet silencieux_):
A trip the schedule says should be running now that has no vehicle reporting for it.
_Avoid_: non-responding trip, ghost bus, missing vehicle

**Cancelled trip** (FR _trajet annulé_):
A scheduled trip the agency announced it would not run.
_Avoid_: dropped trip, deleted trip

**Missing trip** (FR _trajet manquant_):
A trip scheduled on a past service day that never appeared in the agency's live data and was not announced as cancelled, counted only when transitstats.ca was watching.
_Avoid_: silent trip (that is the live state), ghost bus, no-show

**Not reporting**:
A vehicle that has sent no report for 150 seconds or more, plus its provider's source lag. It concerns one vehicle; a silent trip concerns a scheduled trip.
_Avoid_: silent vehicle, stale vehicle, offline

**Source lag**:
How much older than its publication time a provider's live data already is when transitstats.ca captures it, declared per provider (`live_source_lag_seconds`). It extends how long Estimated positions keep moving and when a vehicle counts as Not reporting.
_Avoid_: delay (delay is schedule adherence), latency

**Line without live data**:
A line its provider declares publishes no vehicle positions, such as a metro line. Its trips are left out of the live silent trip count and of every rate, count and ranking. If live data appears for it, the pipeline treats it as live and flags the outdated declaration. The state is decided for each service day and kept.
_Avoid_: dead line, offline line

**Not measured** (FR _non mesuré_):
A figure transitstats.ca could not compute because its own capture or schedule record was incomplete for that day, line or trip. Never shown as zero or as failed service.
_Avoid_: no data, unknown

**Out-of-service vehicle**:
A vehicle that reports a position but is not assigned to any trip, usually parked or returning to the garage. It does not count toward coverage or the fleet in service.
_Avoid_: unknown vehicle, idle bus, ghost

**Partial stall**:
One active feed family is stale while another is current or has not loaded yet. It cannot establish that the whole feed has stopped responding.
_Avoid_: outage, whole-feed stall

**Uncertainty range**:
The lower and upper bounds sent with a ranked reading. They express uncertainty in that reading and do not supply a missing exact count.
_Avoid_: reconstructed count, guaranteed range

**Not published** (FR _non publié_):
A field or signal the agency's published feed omits altogether, such as GTFS `block_id` on a provider that does not publish blocks. Distinguished from Not measured (an incomplete transitstats.ca capture) and Not tracked.
_Avoid_: missing data, zero

**Not tracked** (FR _non suivi_):
A figure with nothing usable behind it: the feed gives its vehicles no stable number, the provider file lists the field under `unpublished_vehicle_fields`, or the clean edition has no such field. A field that a feed fills with one constant is listed there, so a placeholder never becomes a figure: a network that sends "empty" for every vehicle has no crowding figure.
_Avoid_: not measured (that gap belongs to transitstats.ca)

**Declared French form** (FR _forme française déclarée_):
A city's or network's name with the French preposition and article it takes after a noun, written once in its provider declaration (`labels.fr.city_of`: "de la Région de Durham", "du Grand Montréal", "d’Ottawa"). Screens read it instead of guessing an article; where it is absent they use a construction that needs none.
_Avoid_: guessed article, vowel test

**Threshold explorer** (FR _explorateur de seuils_):
An interactive check on the Record page that re-bins a line or network's published `delay_distribution` under alternate early/late limits and optionally counts announced cancelled stops as late, while keeping the canonical `-1 to +5 min` headline of transitstats.ca separate.
_Avoid_: custom OTP, alternate standard

**Schedule change diff** (FR _comparaison d'horaires_):
A comparison of two dated published GTFS schedules from `scheduled_stop_times` and `schedule_sha256`, showing added, removed and changed trips plus departure headway shifts isolated by `(direction_id, first_stop_id)`.
_Avoid_: timetable delta, service cut estimate

**Fleet supply** (FR _flotte en service_):
A time-slot comparison between time-weighted mean concurrent vehicles in service on scheduled trips and time-weighted mean scheduled live-tracked trips (15-minute or 60-minute slots), gated at 80% or higher `vehicle_positions` capture coverage. Excludes out-of-service vehicles and added unscheduled trips.
_Avoid_: fleet utilization, bus shortage guess

**Block** (FR _bloc de service_):
The GTFS `block_id` sequence of consecutive scheduled trips assigned to one piece of rolling stock on a service day, stored in `trip_days.parquet`. Explored alongside linked vehicles via bounded `block_id` / `vehicle_id` traversal so mid-block swaps stay visible.
_Avoid_: run, vehicle assignment (one vehicle can cover parts of several blocks, and one block can be split across vehicles)

**Vehicle shift** (FR _quart de véhicule_):
The sequence of scheduled trips observed for one `vehicle_id` on a service day, including layovers and mid-block swaps, available also for providers that do not publish `block_id`.
_Avoid_: block, driver shift

**Partial day** (FR _journée partielle_):
A service day where fewer than 90% of scheduled service hours had at least 80% continuous live feed capture (`hours_covered`). Flagged beside on-time readings across Record screens; days with fewer than 25% of scheduled stops observed are excluded from multi-day punctuality totals.
_Avoid_: missing day, bad data

**Vehicle silent vs. feed down** (FR _véhicule muet vs flux indisponible_):
The missing-data split separating scheduled stop arrivals and trips where live feeds were arriving normally but no vehicle reported (`bus_silent`) from periods where no usable live feed was captured (`feed_down`, combining upstream outages, empty or frozen feeds, and collection gaps).
_Avoid_: ghost bus, agency failure

**GPS position check** (FR _vérification des positions GPS_):
Objective per-day diagnostic (`GET /gps-integrity`) over archived vehicle positions flagging physically impossible coordinates: near `(0, 0)` ("null island"), outside the provider's declared service bounds, or consecutive readings implying a jump of at least 500 m at over 130 km/h. Reports facts without speculating on cause.
_Avoid_: spoofed GPS, fake bus

**Frozen DuckLake catalog** (FR _catalogue DuckLake figé_):
A read-only DuckDB 2.0 / DuckLake 1.1 metadata file (`open-data/v1/transit.ducklake` and immutable snapshots) pointing via relative HTTPS URLs to existing public clean Parquet files served over HTTP Range requests (`https://data.yesid.dev/v2/open-data/*`) without rewriting Parquet bytes or executing arbitrary SQL on the engine VM.
_Avoid_: public SQL server, database dump

**Live arrivals API** (FR _API d'arrivées en direct_):
The public CORS-enabled multi-stop endpoint (`GET /v2/{city}/live-arrivals?stops=...`) merging upcoming arrivals across up to 10 stops from the city's ranged trip bundle with 5-second Edge caching, designed for low-power e-ink displays, Home Assistant, and external add-ons.
_Avoid_: private feed, scrape endpoint

**Live origin** (FR _origine en direct_):
The publisher's local `live/v2` tree (`/var/lib/transit-live/public`), written every tick and served read-only by `transit-live-origin.service` through its own Cloudflare Tunnel ingress. The data proxy reads it first when `LIVE_ORIGIN` is set and falls back to the copy in R2, refreshed at most once an hour, when the origin fails, has no copy or has not published for 90 seconds; the newer `published_at_utc` wins. Trip ranges come from immutable content-addressed bundles (`live/v2/bundles/{city}/trips.<sha12>.bin`) named by the index's `bundle` field, and the newest three generations stay on disk.
_Avoid_: live database, engine origin

**Publication target** (FR _cible de publication_):
One destination where live publication writes a city's `live/v2` snapshot, trip bundles and trip index, with its own write, presence-check and bundle-pruning behaviour: the local origin tree, object storage, or an in-memory target in tests.
_Avoid_: live destination, storage sink

**Map entry card**:
The one door from a page to the map: a link, the city's basemap picture and one sentence or figure. It sits on the Overview, Network, stop, line and departure pages and opens the map in the view the page shows.

**Frame route table**:
The one table in `apps/web` that declares each screen once: how its URL and SvelteKit route id are matched, its Live or Record mode, its controls rail, Record stamp, server-hook streaming and data-loading needs, and its SEO metadata, and builds mode-carrying links to it.
_Avoid_: route list, path table

**Staging** (FR _préproduction_):
The copy of the website and data proxy that every merge reaches first, on transit1.yesid.dev and data1.yesid.dev. It asks the same Engine and live origin as production.
_Avoid_: preview (a pull request's own version of the staging website)

**Promotion** (FR _mise en production_):
The deliberate act that moves production to a commit staging has served. A merge is never a promotion, and a back-end release is a separate act.
_Avoid_: deploy (a merge also deploys, to staging)

**Released commit**:
The commit the back-end services were last released at. The clean-day builders run it: the VM and the backup clean-day builder on GitHub. The monthly basemap refresh builds from main.
_Avoid_: latest main

**Vehicle display label** (FR _numéro affiché du véhicule_):
The rider-facing fleet number from a feed's `vehicle.label` when a provider declares `vehicle_label_source: label` and the label is non-empty, differs from `vehicle_id`, and is unique within that city's service day. Shown in copy, tables, cards and search; `vehicle_id` remains the canonical vehicle identity in URLs, API parameters, filters and joins. Downloads carry both: Vehicle ID (FR _Identifiant du véhicule_) holds `vehicle_id`, and Vehicle number (FR _Numéro de véhicule_) holds the display label, empty where there is none.
_Avoid_: vehicle ID, bus ID (those name `vehicle_id`)
