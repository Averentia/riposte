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

export const keyCache = {
  now: (): number => Date.now(),
  hitTtlMs: 60_000,
  missTtlMs: 10_000,
  maxEntries: 10_000,
  entries: new Map<string, { value: KeyRecord | null; expires: number }>(),
};

export function clearKeyCache(): void {
  keyCache.entries.clear();
}

function remember(hash: string, value: KeyRecord | null): void {
  const { entries } = keyCache;
  const at = keyCache.now();
  if (entries.size >= keyCache.maxEntries && !entries.has(hash)) {
    for (const [h, e] of entries) if (e.expires <= at) entries.delete(h);
    // Still full of live entries: drop the oldest insertion.
    if (entries.size >= keyCache.maxEntries) entries.delete(entries.keys().next().value!);
  }
  entries.delete(hash);
  entries.set(hash, { value, expires: at + (value ? keyCache.hitTtlMs : keyCache.missTtlMs) });
}

export async function lookupKey(db: D1Database, rawKey: string): Promise<KeyRecord | null> {
  const hash = await hashKey(rawKey);
  const cached = keyCache.entries.get(hash);
  if (cached && cached.expires > keyCache.now()) return cached.value;
  const value = await db
    .prepare("SELECT id, name FROM keys WHERE key_hash = ? AND revoked_at IS NULL")
    .bind(hash)
    .first<KeyRecord>();
  remember(hash, value);
  return value;
}
