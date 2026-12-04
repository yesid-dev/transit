interface Env {
  TRANSIT1_ENGINE_ACCESS_TOKEN?: string;
  TRANSIT1_R2_ENDPOINT?: string;
  TRANSIT1_R2_READ_ACCESS_KEY_ID?: string;
  TRANSIT1_R2_READ_SECRET_ACCESS_KEY?: string;
  TRANSIT1_LIVE_ENABLED?: string;
}

interface JSON {
  rawJSON?: (text: string) => unknown;
}
