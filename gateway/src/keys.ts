export type KeyRecord = { id: string; name: string };

const BEARER = /^bearer (\S+)$/i;
const TOKEN = /^rpst_[0-9a-f]{48}$/;

export async function hashKey(rawKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rawKey));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function parseBearer(header: string | null): string | null {
  const token = header?.match(BEARER)?.[1];
  return token && TOKEN.test(token) ? token : null;
}

export async function lookupKey(db: D1Database, rawKey: string): Promise<KeyRecord | null> {
  return db
    .prepare("SELECT id, name FROM keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(await hashKey(rawKey))
    .first<KeyRecord>();
}
