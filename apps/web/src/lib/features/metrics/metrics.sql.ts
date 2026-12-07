export interface MetricSqlSource {
	readonly sql: string;
	readonly codeLanguage?: 'python';
}

export const METRIC_SQL_SOURCES = {
	otp: {
		sql: `-- Route population; omit the route filter for a network receipt.
SELECT
    SUM(on_time_observation_count) AS on_time,
    SUM(delay_observation_count) AS known
FROM gold.route_delay_spine
WHERE provider_id = :provider_id AND route_id = :route_id
  AND provider_local_date BETWEEN :win_start AND :win_end;

# Equivalent publication rounding (gold.reader.rates.otp_pct):
from decimal import Decimal, ROUND_HALF_UP

def otp_pct(on_time, known):
    if on_time is None or not known or known <= 0:
        return None
    pct = 100.0 * float(on_time) / float(known)
    return int(Decimal(str(pct)).quantize(Decimal('1'), rounding=ROUND_HALF_UP))`,
	},
	avgDelay: {
		sql: `SELECT
    rd.provider_id,
    rd.route_id,
    (rd.period_start_utc AT TIME ZONE dp.timezone)::date AS local_date,
    CASE WHEN BOOL_AND(
        rd.usable_delay_observation_count IS NOT NULL
        AND (rd.usable_delay_observation_count = 0
             OR rd.usable_delay_sum_seconds IS NOT NULL)
    ) THEN SUM(rd.usable_delay_sum_seconds)::numeric
           / NULLIF(SUM(rd.usable_delay_observation_count), 0)
    END AS avg_delay_seconds
FROM gold.route_delay_hourly AS rd
JOIN gold.dim_provider AS dp ON dp.provider_id = rd.provider_id
GROUP BY rd.provider_id, rd.route_id, local_date;`,
	},
	p50p90: {
		sql: `-- p50/p90 (DAY grain only), gold.route_delay_percentile_daily, computed per closed local day over raw facts:
INSERT INTO gold.route_delay_percentile_daily (...)
SELECT f.provider_id, :local_date, f.route_id,
       COUNT(*)::integer,
       ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY f.delay_seconds)::numeric, 2),
       ROUND(percentile_cont(0.9) WITHIN GROUP (ORDER BY f.delay_seconds)::numeric, 2),
       :built_at_utc
FROM gold.fact_trip_delay_snapshot AS f
INNER JOIN gold.dim_provider AS dp ON dp.provider_id = f.provider_id
WHERE f.provider_id = :provider_id
  AND f.route_id IS NOT NULL
  AND f.delay_seconds IS NOT NULL
  AND ABS(f.delay_seconds) <= 3600            -- GHOST_DELAY_ABS_SECONDS
  AND timezone(dp.timezone, f.captured_at_utc)::date = :local_date
GROUP BY f.provider_id, f.route_id;`,
	},
	severe: {
		sql: `-- Route population: outliers remain in the denominator.
COUNT(delay_seconds) AS known,
COUNT(*) FILTER (
    WHERE delay_seconds > 300 AND delay_seconds <= 3600
) AS severe

-- Stop population: apply this filter before counting or summing.
WHERE delay_seconds IS NOT NULL AND ABS(delay_seconds) <= 3600

# Equivalent publication rounding (gold.reader.rates.severe_pct):
from decimal import Decimal, ROUND_HALF_UP

def severe_pct(observations, severe):
    if not observations or observations <= 0:
        return None
    pct = 100.0 * float(severe or 0) / float(observations)
    return float(Decimal(str(pct)).quantize(Decimal('0.1'), rounding=ROUND_HALF_UP))`,
	},
	weakStops: {
		sql: `-- Summary window: latest closed stop-delay date minus 29 days through that date.
SELECT stop_id,
       SUM(observation_count) AS observations,
       SUM(sum_delay_seconds) AS total_delay_seconds,
       SUM(severe_delay_count) AS severe
FROM gold.stop_delay_spine
WHERE provider_id = :provider_id AND route_id = :route_id
  AND provider_local_date BETWEEN :win_start AND :win_end
GROUP BY stop_id;

# Period view: require observations >= 30.
# Sort by (wilson_lo(observations - severe, observations), -avg_delay_min, stop_id).
# Retain at most 15; bars show 100 * severe / observations.
# Wilson bounds use gold.reader.rates.wilson_lo/hi with z=1.96.

# Summary fallback: ignore empty groups.
mean_seconds = total_delay_seconds / observations
# Sort by (-mean_seconds, stop_id); the default publication cap is 100.
# Published minutes use gold.reader.rates.avg_delay_min (ties away from zero).`,
	},
	regularityCov: {
		codeLanguage: 'python',
		sql: `# Pool daily count and moments over the selected direction, shift and window.
mean = sum_gap / n if n else None
variance = max((sum_gap_sq - sum_gap**2 / n) / (n - 1), 0) if n >= 2 else None
cov = round_half_away(math.sqrt(variance) / mean, 4) if variance is not None and mean > 0 else None

# Bunching is re-estimated from pooled bins, never summed from daily bunched counts.
bunched = bunched_pct(pooled_gap_histogram, gap_edges, published_median)
bunched_pct_value = round_half_away(bunched, 1) if bunched is not None else None`,
	},
	headway: {
		codeLanguage: 'python',
		sql: `# Windowed observations: pool histogram counts, then estimate one median.
observed_min = round_half_away(cdf_percentile(pooled_gap_histogram, 0.5, gap_edges), 1)

# Current scheduled reference: distinct first-stop departure minutes within one shift.
minutes = sorted(set(departure_minutes))
gaps = [right - left for left, right in zip(minutes, minutes[1:])]
scheduled_min = round_half_away(statistics.median(gaps), 1) if gaps else None`,
	},
	excessWait: {
		sql: `-- Windowed per-shift model, calculated during publication:
-- awt = sum_gap_sq_min / (2 * sum_gap_min)
-- excess = round(max(0.0, awt - scheduled / 2.0), 1)
-- Older scalar rows without moments: max(0.0, observed - scheduled)
-- scheduled = median gap of distinct first-stop departure minutes per shift`,
	},
	cancellation: {
		sql: `WITH trip_day AS (
    SELECT
        f.provider_id, f.route_id, f.trip_id,
        f.start_date AS service_date,
        MAX((COALESCE(f.trip_schedule_relationship, 0) = 3)::int) AS was_canceled
    FROM gold.fact_trip_delay_snapshot AS f
    INNER JOIN gold.dim_provider AS dp ON dp.provider_id = f.provider_id
    WHERE f.provider_id = :provider_id
      AND f.route_id IS NOT NULL
      AND f.trip_id IS NOT NULL
      AND f.start_date IS NOT NULL
      AND timezone(dp.timezone, f.captured_at_utc)::date = :local_date
    GROUP BY f.provider_id, f.route_id, f.trip_id, f.start_date
)
INSERT INTO gold.route_cancellation_daily (... total_trip_days, canceled_trip_days, cancellation_rate_pct ...)
SELECT
    provider_id, :local_date, route_id,
    COUNT(*)::integer,
    COUNT(*) FILTER (WHERE was_canceled = 1)::integer,
    ROUND(100.0 * COUNT(*) FILTER (WHERE was_canceled = 1) / NULLIF(COUNT(*), 0), 2),
    :built_at_utc
FROM trip_day
GROUP BY provider_id, route_id
ON CONFLICT (provider_id, provider_local_date, route_id) DO UPDATE SET ...`,
	},
	skippedStop: {
		sql: `-- gold/rollups.py UPSERT_ROUTE_SKIPPED_STOP_DAILY (essential aggregation):
SELECT
    f.provider_id,
    :local_date,
    f.route_id,
    SUM(f.stop_time_update_count)::bigint,
    SUM(f.skipped_stop_count)::bigint,
    ROUND(
        100.0 * SUM(f.skipped_stop_count) / NULLIF(SUM(f.stop_time_update_count), 0),
        2
    ),
    :built_at_utc
FROM gold.fact_trip_delay_snapshot AS f
INNER JOIN gold.dim_provider AS dp ON dp.provider_id = f.provider_id
WHERE f.provider_id = :provider_id
  AND f.route_id IS NOT NULL
  AND timezone(dp.timezone, f.captured_at_utc)::date = :local_date
GROUP BY f.provider_id, f.route_id

-- gold/marts.py fact ETL, where the carried counts originate:
count(*)::integer AS stop_time_update_count,
-- GTFS-RT StopTimeUpdate.ScheduleRelationship SKIPPED = 1 (stop-level,
-- distinct from the trip-level CANCELED = 3); NULL = SCHEDULED.
count(*) FILTER (WHERE stc.schedule_relationship = 1)::integer
    AS skipped_stop_count`,
	},
	serviceSpan: {
		sql: `-- service_date = the just-completed GTFS service day = :local_date - 1; read a 2-day
-- INDEXED window {date_key(service_date), date_key(:local_date)} dates received only; later reports are outside this window.
WITH trip_starts AS (
    SELECT f.provider_id, f.route_id, f.trip_id,
           MIN(f.captured_at_utc) AS trip_start_utc,
           (ARRAY_AGG(f.delay_seconds ORDER BY f.captured_at_utc ASC, f.entity_index ASC))[1]  AS first_obs_delay,
           (ARRAY_AGG(f.delay_seconds ORDER BY f.captured_at_utc DESC, f.entity_index DESC))[1] AS last_obs_delay
    FROM gold.fact_trip_delay_snapshot AS f
    WHERE f.provider_id = :provider_id AND f.route_id IS NOT NULL AND f.trip_id IS NOT NULL
      AND f.snapshot_date_key IN (
          to_char((CAST(:local_date AS date) - 1), 'YYYYMMDD')::integer, :date_key)
      AND f.start_date = (CAST(:local_date AS date) - 1)   -- bucket by GTFS service day, not the day received
    GROUP BY f.provider_id, f.route_id, f.trip_id
),
ranked AS (
    SELECT provider_id, route_id, trip_start_utc, first_obs_delay, last_obs_delay,
           ROW_NUMBER() OVER (PARTITION BY provider_id, route_id ORDER BY trip_start_utc ASC, first_obs_delay ASC) AS rn_first,
           ROW_NUMBER() OVER (PARTITION BY provider_id, route_id ORDER BY trip_start_utc DESC, first_obs_delay ASC) AS rn_last
    FROM trip_starts
)
SELECT provider_id, (CAST(:local_date AS date) - 1), route_id,
       MIN(trip_start_utc), MAX(trip_start_utc),
       ROUND(EXTRACT(EPOCH FROM (MAX(trip_start_utc) - MIN(trip_start_utc))) / 60.0)::integer,
       MAX(first_obs_delay) FILTER (WHERE rn_first = 1),   -- first trip: its first-obs delay
       MAX(last_obs_delay)  FILTER (WHERE rn_last  = 1),   -- last trip: its latest received report’s delay
       COUNT(*)::integer, :built_at_utc
FROM ranked
GROUP BY provider_id, route_id`,
	},
	occupancy: {
		sql: `-- gold/rollups.py UPSERT_ROUTE_OCCUPANCY_BAND_DAILY (the defining daily reduction)
INSERT INTO gold.route_occupancy_band_daily (
    provider_id, provider_local_date, route_id,
    observation_count, empty_count, many_seats_count,
    few_seats_count, standing_count, full_count, built_at_utc
)
SELECT
    f.provider_id,
    :local_date,
    COALESCE(f.route_id, '__unrouted__'),
    COUNT(*) FILTER (WHERE f.occupancy_status IN (0, 1, 2, 3, 4, 5))::integer,  -- observation_count
    COUNT(*) FILTER (WHERE f.occupancy_status = 0)::integer,        -- empty
    COUNT(*) FILTER (WHERE f.occupancy_status = 1)::integer,        -- many_seats
    COUNT(*) FILTER (WHERE f.occupancy_status = 2)::integer,        -- few_seats
    COUNT(*) FILTER (WHERE f.occupancy_status IN (3, 4))::integer,  -- standing (CRUSHED folds in)
    COUNT(*) FILTER (WHERE f.occupancy_status = 5)::integer,        -- full
    :built_at_utc
FROM gold.fact_vehicle_snapshot AS f
INNER JOIN gold.dim_provider AS dp ON dp.provider_id = f.provider_id
WHERE f.provider_id = :provider_id
  AND timezone(dp.timezone, f.captured_at_utc)::date = :local_date
GROUP BY f.provider_id, COALESCE(f.route_id, '__unrouted__')
ON CONFLICT (provider_id, provider_local_date, route_id) DO UPDATE SET ... ;

-- shares + honest-None: historic.py _occupancy_mix_from_bands
counts = {band: int(row[band] or 0) for band in _OCCUPANCY_BANDS}
total = sum(counts.values())
if not total: return None        # honest-None, never an all-zero mix`,
	},
	habits: {
		sql: `-- ROUTE_HABIT_SPINE_SQL (gold/reader/projector.py), reconciled S14 2026-07-02: ONE reader-owned
-- formula (gold/reader/score.py REPEAT_PROBLEM_SCORE_EXPR) over gold.route_delay_spine. The old
-- gold.route_habit_score mart was DROPPED (migration 0076); the scalar 7x24 matrix runs this SQL
-- with an all-time window [1970-01-01 .. spine anchor], the by-grain matrices run the SAME SQL
-- with trailing day/week/month windows.
SELECT
    EXTRACT(ISODOW FROM provider_local_date)::integer AS day_of_week_iso,
    hour_of_day_local,
    SUM(delay_observation_count)::bigint AS known_obs,
    LEAST(
        ROUND(
            SUM(severe_delay_count)::numeric * 10
            + GREATEST(COALESCE(ROUND(
                SUM(sum_delay_seconds)::numeric
                / NULLIF(SUM((SELECT COALESCE(SUM(x), 0) FROM unnest(delay_histogram) AS x)), 0),
                2), 0), 0) / 60,
            4),
        9999.9999) AS repeat_problem_score   -- overflow guard, not a real magnitude
FROM gold.route_delay_spine
WHERE provider_id = :provider_id AND route_id = :route_id
  AND provider_local_date >= :win_start AND provider_local_date <= :win_end
GROUP BY 1, 2

-- Per-route [0,1] normalization at publish time (_helpers.py _build_habits_matrix):
-- observed = [v for v in cells if v is not None]; route_max = max(observed) or 0.0
-- cell = None if v is None else (round_half_away(v / route_max, 4) if route_max > 0 else 0.0)`,
	},
	seasonality: {
		sql: `-- route.spine.dow (gold/reader/projector.py PROJECT_TEMPLATE, dims = ISO weekday),
-- reconciled S14 2026-07-02: read at build time from gold.route_delay_spine over the
-- WHOLE accrual (NO window clause -> 730-day retention), replacing the dropped
-- gold.route_delay_day_of_week fold over gold.route_delay_hourly (migration 0064). The
-- count/share SUMs are byte-identical to the fold; avg_delay_min is the allowed pooled
-- rebaseline. avg_delay_min / severe_pct / observation_count are then derived in Python
-- from these SUMs (hist_and_avg + _severe_pct); the 21 delay_histogram bin SUMs are the
-- in-clamp (ghost-excluded) denominator, condensed here to unnest() for readability.
SELECT
    EXTRACT(ISODOW FROM provider_local_date)::integer AS day_of_week_iso,
    SUM(observation_count)::bigint         AS obs,
    SUM(delay_observation_count)::bigint   AS known_obs,       -- severe_pct denominator
    SUM(severe_delay_count)::bigint        AS severe,
    SUM(sum_delay_seconds)::bigint         AS sum_delay_sec,   -- pooled-avg numerator
    SUM((SELECT COALESCE(SUM(x), 0)
         FROM unnest(delay_histogram) AS x))::bigint AS in_clamp  -- 21-bin SUM = pooled-avg denominator
FROM gold.route_delay_spine
WHERE provider_id = :provider_id AND route_id = :route_id
GROUP BY 1
ORDER BY 1;`,
	},
} as const satisfies Record<string, MetricSqlSource>;
