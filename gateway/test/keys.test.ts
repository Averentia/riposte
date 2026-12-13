import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { clearKeyCache, hashKey, keyCache, lookupKey, parseBearer } from "../src/keys";

const HEX48 = "0123456789abcdef".repeat(3);
const KEY = `rpst_${HEX48}`;

describe("hashKey", () => {
  it("matches the shared test vector", async () => {
    expect(await hashKey(`rpst_${"0".repeat(48)}`)).toBe(
      "8fdd4bb179ef67545d30054d50da2254cbf43dd6e98bb70fd3bf0137744fe2af",
    );
  });
});

describe("parseBearer", () => {
  it("returns the token for a well-formed header, any scheme case", () => {
    expect(parseBearer(`Bearer ${KEY}`)).toBe(KEY);
    expect(parseBearer(`bearer ${KEY}`)).toBe(KEY);
  });

  it.each([
    ["null", null],
    ["empty", ""],
    ["scheme only", "Bearer"],
    ["scheme and space", "Bearer "],
    ["wrong scheme", `Basic ${KEY}`],
    ["two spaces", `Bearer  ${KEY}`],
    ["short token", "Bearer rpst_xyz"],
    ["foreign key", "Bearer sk-abc"],
    ["uppercase hex", `Bearer rpst_${HEX48.toUpperCase()}`],
    ["trailing junk", `Bearer ${KEY}x`],
  ])("rejects %s", (_name, header) => {
    expect(parseBearer(header)).toBeNull();
  });
});

describe("lookupKey", () => {
  beforeEach(async () => {
    await env.DB.prepare("DELETE FROM keys").run();
    clearKeyCache();
  });

  async function insert(raw: string, id: string, revokedAt: string | null) {
    await env.DB.prepare(
      "INSERT INTO keys (id, name, key_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(id, "acme", await hashKey(raw), "2026-12-13T00:00:00.000Z", revokedAt)
      .run();
  }

  it("returns id and name for an active key", async () => {
    await insert(KEY, "key_aaaaaaaaaaaa", null);
    expect(await lookupKey(env.DB, KEY)).toEqual({ id: "key_aaaaaaaaaaaa", name: "acme" });
  });

  it("returns null for an unknown key", async () => {
    expect(await lookupKey(env.DB, KEY)).toBeNull();
  });

  it("returns null for a revoked key", async () => {
    await insert(KEY, "key_aaaaaaaaaaaa", "2026-12-13T01:00:00.000Z");
    expect(await lookupKey(env.DB, KEY)).toBeNull();
  });

  describe("cache", () => {
    let t: number;
    let queries: number;
    let db: D1Database;
    beforeEach(() => {
      t = 1_000_000;
      keyCache.now = () => t;
      queries = 0;
      db = {
        prepare: (sql: string) => {
          queries++;
          return env.DB.prepare(sql);
        },
      } as unknown as D1Database;
    });
    afterEach(() => {
      keyCache.now = () => Date.now();
      keyCache.maxEntries = 10_000;
    });

    it("serves a repeat lookup within 60 s without D1, then re-reads", async () => {
      await insert(KEY, "key_aaaaaaaaaaaa", null);
      await lookupKey(db, KEY);
      t += 59_000;
      expect(await lookupKey(db, KEY)).toEqual({ id: "key_aaaaaaaaaaaa", name: "acme" });
      expect(queries).toBe(1);
      t += 2_000;
      await lookupKey(db, KEY);
      expect(queries).toBe(2);
    });

    it("applies a revocation once the cached entry expires", async () => {
      await insert(KEY, "key_aaaaaaaaaaaa", null);
      await lookupKey(db, KEY);
      await env.DB.prepare("UPDATE keys SET revoked_at = ?").bind("2026-12-13T02:00:00.000Z").run();
      expect(await lookupKey(db, KEY)).not.toBeNull();
      t += 61_000;
      expect(await lookupKey(db, KEY)).toBeNull();
    });

    it("caches unknown keys for 10 s", async () => {
      expect(await lookupKey(db, KEY)).toBeNull();
      await insert(KEY, "key_aaaaaaaaaaaa", null);
      t += 9_000;
      expect(await lookupKey(db, KEY)).toBeNull();
      expect(queries).toBe(1);
      t += 2_000;
      expect(await lookupKey(db, KEY)).not.toBeNull();
      expect(queries).toBe(2);
    });

    it("is keyed by hash, never the raw key", async () => {
      await lookupKey(db, KEY);
      expect([...keyCache.entries.keys()]).toEqual([await hashKey(KEY)]);
    });

    it("stays within maxEntries", async () => {
      keyCache.maxEntries = 3;
      for (let i = 0; i < 6; i++) await lookupKey(db, `rpst_${String(i).repeat(48)}`);
      expect(keyCache.entries.size).toBe(3);
    });

    it("does not cache a D1 failure", async () => {
      const broken = {
        prepare: () => {
          throw new Error("d1 down");
        },
      } as unknown as D1Database;
      await expect(lookupKey(broken, KEY)).rejects.toThrow("d1 down");
      expect(keyCache.entries.size).toBe(0);
    });
  });
});
