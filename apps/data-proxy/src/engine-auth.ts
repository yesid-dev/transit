const HMAC_ALGO = { name: "HMAC", hash: "SHA-256" } as const;
const encoder = new TextEncoder();

interface CachedBearer {
  token: string;
  ready: Promise<{ key: CryptoKey; expected: ArrayBuffer }>;
}

let cachedBearer: CachedBearer | undefined;

function expectedBearer(token: string): Promise<{ key: CryptoKey; expected: ArrayBuffer }> {
  if (cachedBearer?.token !== token) {
    const entry: CachedBearer = {
      token,
      ready: crypto.subtle.importKey("raw", encoder.encode(token), HMAC_ALGO, false, ["sign", "verify"])
        .then(async (key) => ({
          key,
          expected: await crypto.subtle.sign(HMAC_ALGO, key, encoder.encode(`Bearer ${token}`)),
        }))
        .catch((error: unknown) => {
          if (cachedBearer === entry) cachedBearer = undefined;
          throw error;
        }),
    };
    cachedBearer = entry;
  }
  return cachedBearer.ready;
}

export async function hasEngineBearer(request: Request, token: string | undefined): Promise<boolean> {
  const header = request.headers.get("authorization");
  if (!token || !header) return false;
  const { key, expected } = await expectedBearer(token);
  return crypto.subtle.verify(HMAC_ALGO, key, expected, encoder.encode(header));
}
