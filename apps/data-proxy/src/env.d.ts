interface Env {
  TRANSIT1_ENGINE_ACCESS_TOKEN?: string;
  TRANSIT1_R2_ENDPOINT?: string;
  TRANSIT1_R2_READ_ACCESS_KEY_ID?: string;
  TRANSIT1_R2_READ_SECRET_ACCESS_KEY?: string;
  TRANSIT1_LIVE_ENABLED?: string;
  SHARED_CACHE_MIN_ENGINE_MS?: string;
  SHARED_CACHE_MAX_WRITES_PER_MINUTE?: string;
  LIVE_ORIGIN?: string;
  TRANSIT1_LIVE_ORIGIN_TOKEN?: string;
}

interface JSON {
  rawJSON?: (text: string) => unknown;
}
