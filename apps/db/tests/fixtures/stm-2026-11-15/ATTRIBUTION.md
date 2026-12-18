# STM service day fixture

Contains data from the Société de transport de Montréal (STM), made available
under [Creative Commons Attribution 4.0](https://creativecommons.org/licenses/by/4.0/).
[STM open data](https://www.stm.info/a-propos/documents-donnees/donnees-ouvertes)

This extract covers all trips on STM lines 70 and 183 for service day
2026-11-15. The schedule ZIP retains the matching GTFS route, trip, stop time,
stop and calendar rows. The original schedule was captured on 2026-11-04 and
has SHA-256 `ce03a0a0b1fe5fbb9fb4d74ed574185b2400b00e469de4bb59e58820dab4609b`.

Each compressed JSON line stores the feed family, UTC capture timestamp and
base64 GTFS-Realtime protobuf. The extract keeps selected trip or route
entities with their original feed headers and capture timestamps, including
the overnight vehicle evidence. Polls containing only unrelated entities are
omitted. This fixture exercises trip and stop evidence. It does not establish
full-network poll coverage.

`expected.json` records the v11 comparison for those lines. The extract includes
stopped reports, so both methods record zero GPS proximity observations. Both
methods agree on the service day, including six Saturday trips that v8 added on Sunday
(47 stop rows) and six Sunday trips that v8 lost when the feed labelled their
observations Monday (31 stop rows).

Both methods accept a stop field that passes over scheduled stops only when the
vehicle's position agrees. On trip `302219279` the vehicle drives to its origin
while naming stop 10, and on trip `302218769` it names stop 12 while still at
stop 10; trusting those fields would lose the origin departure and the stops the
vehicle had not passed yet.

Three stops differ. On trips `302218773` (stop sequence 4), `302042646` (7) and
`302219279` (2), the cleaner discards a forecast that would reverse the order of
two observed stop times.
