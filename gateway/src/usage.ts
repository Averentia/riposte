export type UsageCounts = {
  promptTokens: number | null;
  cachedTokens: number | null;
  completionTokens: number | null;
  model: string | null;
  firstTokenAt: number | null;
};

const EVENT_END = /\r?\n\r?\n/;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" ? (v as Record<string, unknown>) : null;

function emptyCounts(): UsageCounts {
  return { promptTokens: null, cachedTokens: null, completionTokens: null, model: null, firstTokenAt: null };
}

function applyUsage(counts: UsageCounts, usage: Record<string, unknown>): void {
  counts.promptTokens = num(usage.prompt_tokens);
  counts.completionTokens = num(usage.completion_tokens);
  // vLLM omits prompt_tokens_details when nothing was cached.
  const cached = num(obj(usage.prompt_tokens_details)?.cached_tokens);
  counts.cachedTokens = cached ?? (counts.promptTokens !== null ? 0 : null);
}

export function usageFromJson(body: unknown): UsageCounts {
  const counts = emptyCounts();
  const b = obj(body);
  if (!b) return counts;
  if (typeof b.model === "string") counts.model = b.model;
  const usage = obj(b.usage);
  if (usage) applyUsage(counts, usage);
  return counts;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

export function createUsageTap(opts: { forwardUsageChunk: boolean; now: () => number }): {
  stream: TransformStream<Uint8Array, Uint8Array>;
  result: Promise<UsageCounts>;
} {
  const counts = emptyCounts();
  let resolve!: (c: UsageCounts) => void;
  const result = new Promise<UsageCounts>((r) => (resolve = r));
  let settled = false;
  const settle = () => {
    if (!settled) {
      settled = true;
      resolve(counts);
    }
  };

  // Bytes of an event whose terminating blank line has not arrived yet.
  let pending: Uint8Array = new Uint8Array(0);

  // Returns true when the event is the usage-only chunk.
  const inspect = (event: string): boolean => {
    let isUsageChunk = false;
    for (const line of event.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "" || payload === "[DONE]") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        continue;
      }
      const data = obj(parsed);
      if (!data) continue;
      const at = opts.now();
      if (counts.model === null && typeof data.model === "string") counts.model = data.model;
      const choices = Array.isArray(data.choices) ? data.choices : null;
      const usage = obj(data.usage);
      if (usage) applyUsage(counts, usage);
      if (choices && choices.length === 0 && usage) isUsageChunk = true;
      if (counts.firstTokenAt === null && choices) {
        const delta = obj(obj(choices[0])?.delta);
        const toolCalls = delta?.tool_calls;
        if (
          (typeof delta?.content === "string" && delta.content !== "") ||
          (Array.isArray(toolCalls) && toolCalls.length > 0)
        ) {
          counts.firstTokenAt = at;
        }
      }
    }
    return isUsageChunk;
  };

  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending = concat(pending, chunk);
      // Latin-1 keeps string indices equal to byte offsets so events can be
      // forwarded as the original bytes.
      const text = new TextDecoder("latin1").decode(pending);
      let start = 0;
      for (;;) {
        const m = EVENT_END.exec(text.slice(start));
        if (!m) break;
        const end = start + m.index + m[0].length;
        const isUsageChunk = inspect(text.slice(start, end));
        if (!(isUsageChunk && !opts.forwardUsageChunk)) {
          controller.enqueue(pending.slice(start, end));
        }
        start = end;
      }
      pending = pending.slice(start);
    },
    flush(controller) {
      if (pending.length > 0) {
        const isUsageChunk = inspect(new TextDecoder("latin1").decode(pending));
        if (!(isUsageChunk && !opts.forwardUsageChunk)) controller.enqueue(pending);
        pending = new Uint8Array(0);
      }
      settle();
    },
    cancel() {
      settle();
    },
  });

  return { stream, result };
}
