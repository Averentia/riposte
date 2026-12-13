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

  it("handles several events in one chunk", async () => {
    for (const forward of [true, false]) {
      const { out, result } = await run([content("a") + content("b") + usageEvent + DONE], forward);
      expect(out).toBe(forward ? content("a") + content("b") + usageEvent + DONE : content("a") + content("b") + DONE);
      expect(result.completionTokens).toBe(20);
    }
  });

  it("handles CRLF framing", async () => {
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    const parts = [crlf(content("a")), crlf(usageEvent), crlf(DONE)];
    const { out, result } = await run(parts, false, () => 5);
    expect(out).toBe(crlf(content("a") + DONE));
    expect(result.promptTokens).toBe(1500);
    expect(result.firstTokenAt).toBe(5);
  });

  it("parses data: without a space", async () => {
    const ev = usageEvent.replace("data: ", "data:");
    const { out, result } = await run([ev, DONE], false);
    expect(out).toBe(DONE);
    expect(result.completionTokens).toBe(20);
  });

  it("handles a split inside the blank-line terminator", async () => {
    const ev = content("a");
    const { out, result } = await run([ev.slice(0, -1), "\n" + usageEvent.slice(0, -1), "\n" + DONE], false);
    expect(out).toBe(ev + DONE);
    expect(result.completionTokens).toBe(20);
  });

  it("inspects and drops an unterminated usage tail", async () => {
    const tail = usageEvent.slice(0, -2);
    const dropped = await run([content("a"), tail], false);
    expect(dropped.out).toBe(content("a"));
    expect(dropped.result.completionTokens).toBe(20);
    const kept = await run([content("a"), tail], true);
    expect(kept.out).toBe(content("a") + tail);
    expect(kept.result.completionTokens).toBe(20);
  });

  it("resolves when the writable side is aborted", async () => {
    const tap = createUsageTap({ forwardUsageChunk: true, now: () => 9 });
    const writer = tap.stream.writable.getWriter();
    const reader = tap.stream.readable.getReader();
    void writer.write(enc.encode(content("Hi"))).catch(() => {});
    await reader.read();
    await writer.abort(new Error("upstream")).catch(() => {});
    reader.read().catch(() => {});
    const result = await tap.result;
    expect(result.completionTokens).toBeNull();
    expect(result.firstTokenAt).toBe(9);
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

  it("records 0 cached tokens when vLLM omits prompt_tokens_details", () => {
    const counts = usageFromJson({
      model: "gemma-4-31b",
      usage: { prompt_tokens: 10, completion_tokens: 3, prompt_tokens_details: null },
    });
    expect(counts).toMatchObject({ promptTokens: 10, cachedTokens: 0 });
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
