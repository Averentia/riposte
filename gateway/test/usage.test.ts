import { describe, expect, it } from "vitest";
import { createUsageTap, usageFromJson } from "../src/usage";

const enc = new TextEncoder();
const dec = new TextDecoder();

const content = (text: string, model = "gemma-4-31b") =>
  `data: ${JSON.stringify({ model, choices: [{ delta: { content: text } }] })}\n\n`;
const usageEvent = `data: ${JSON.stringify({
  model: "gemma-4-31b",
  choices: [],
  usage: {
    prompt_tokens: 1500,
    completion_tokens: 20,
    prompt_tokens_details: { cached_tokens: 1400 },
  },
})}\n\n`;
const DONE = "data: [DONE]\n\n";

function sequence(values: number[]) {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)];
}

async function run(parts: string[], forwardUsageChunk: boolean, now = () => 0) {
  const tap = createUsageTap({ forwardUsageChunk, now });
  const writer = tap.stream.writable.getWriter();
  const reader = tap.stream.readable.getReader();
  const written = (async () => {
    for (const p of parts) await writer.write(enc.encode(p));
    await writer.close();
  })();
  let out = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
  }
  await written;
  return { out, result: await tap.result };
}

describe("createUsageTap", () => {
  const input = [content("Hi"), usageEvent, DONE];

  it("forwards bytes unchanged and reports usage", async () => {
    const { out, result } = await run(input, true);
    expect(out).toBe(input.join(""));
    expect(result).toMatchObject({
      promptTokens: 1500,
      cachedTokens: 1400,
      completionTokens: 20,
      model: "gemma-4-31b",
    });
  });

  it("drops only the usage event when forwardUsageChunk is false", async () => {
    const { out, result } = await run(input, false);
    expect(out).toBe(content("Hi") + DONE);
    expect(result).toMatchObject({ promptTokens: 1500, cachedTokens: 1400, completionTokens: 20 });
  });

  it("handles an event split mid-JSON across writes", async () => {
    const ev = content("Hello");
    const cut = Math.floor(ev.length / 2);
    for (const forward of [true, false]) {
      const { out, result } = await run([ev.slice(0, cut), ev.slice(cut), usageEvent, DONE], forward);
      expect(out).toBe(forward ? ev + usageEvent + DONE : ev + DONE);
      expect(result.completionTokens).toBe(20);
      expect(result.model).toBe("gemma-4-31b");
    }
  });

  it("sets firstTokenAt at the first content delta, not a role-only one", async () => {
    const role = `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" } }] })}\n\n`;
    const { result } = await run([role, content("Hi"), content("there"), DONE], true, sequence([100, 250]));
    expect(result.firstTokenAt).toBe(250);
  });

  it("counts a tool_calls delta as the first token", async () => {
    const tool = `data: ${JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "f" } }] } }],
    })}\n\n`;
    const { result } = await run([tool, DONE], true, sequence([100, 250]));
    expect(result.firstTokenAt).toBe(100);
  });

  it("ignores non-JSON lines", async () => {
    const parts = [": keepalive\n\n", "data: not json\n\n", content("x"), DONE];
    const { out, result } = await run(parts, false, () => 7);
    expect(out).toBe(parts.join(""));
    expect(result.firstTokenAt).toBe(7);
  });

  it("resolves on cancel with whatever was seen", async () => {
    const tap = createUsageTap({ forwardUsageChunk: true, now: () => 42 });
    const writer = tap.stream.writable.getWriter();
    const reader = tap.stream.readable.getReader();
    void writer.write(enc.encode(content("Hi"))).catch(() => {});
    await reader.read();
    await reader.cancel();
    const result = await tap.result;
    expect(result.completionTokens).toBeNull();
    expect(result.firstTokenAt).toBe(42);
  });
});

describe("usageFromJson", () => {
  it("reads counts and model", () => {
    expect(
      usageFromJson({
        object: "chat.completion",
        model: "gemma-4-31b",
        usage: {
          prompt_tokens: 10,
          completion_tokens: 3,
          prompt_tokens_details: { cached_tokens: 8 },
        },
      }),
    ).toEqual({
      promptTokens: 10,
      cachedTokens: 8,
      completionTokens: 3,
      model: "gemma-4-31b",
      firstTokenAt: null,
    });
  });

  it("returns all nulls for {}", () => {
    expect(usageFromJson({})).toEqual({
      promptTokens: null,
      cachedTokens: null,
      completionTokens: null,
      model: null,
      firstTokenAt: null,
    });
  });
});
