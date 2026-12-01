const HMAC_ALGO = { name: "HMAC", hash: "SHA-256" };
const encoder = new TextEncoder();
let cachedBearer;

function expectedBearer(token) {
  if (cachedBearer?.token !== token) {
    const entry = {
      token,
      ready: crypto.subtle.importKey("raw", encoder.encode(token), HMAC_ALGO, false, ["sign", "verify"])
        .then(async (key) => ({
          key,
          expected: await crypto.subtle.sign(HMAC_ALGO, key, encoder.encode(`Bearer ${token}`)),
        }))
        .catch((error) => {
          if (cachedBearer === entry) cachedBearer = undefined;
          throw error;
        }),
    };
    cachedBearer = entry;
  }
  return cachedBearer.ready;
}

export async function hasEngineBearer(request, token) {
  const header = request.headers.get("authorization");
  if (!token || !header) return false;
  const { key, expected } = await expectedBearer(token);
  return crypto.subtle.verify(HMAC_ALGO, key, expected, encoder.encode(header));
}
