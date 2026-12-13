import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { hashKey, lookupKey, parseBearer } from "../src/keys";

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
});
