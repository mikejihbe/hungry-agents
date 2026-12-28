import type { TokenUsageSlice } from "../pricing/types.js";
import { readJsonLinesTail } from "../jsonl.js";

export interface ParsedTranscriptTurn {
  message_id: string;
  model: string;
  usage: TokenUsageSlice;
}

/** Codex logs the model and each request's tokens as separate rows. */
function readCodexUsage(rows: Record<string, unknown>[]): ParsedTranscriptTurn | null {
  type Payload = { type?: string; model?: string; info?: { last_token_usage?: Record<string, number> } };
  let model = "gpt";
  let last: ParsedTranscriptTurn | null = null;
  for (const row of rows) {
    const payload = row["payload"] as Payload | undefined;
    if (row["type"] === "turn_context" && payload?.model) model = payload.model;
    const usage = payload?.type === "token_count" ? payload.info?.last_token_usage : undefined;
    if (!usage) continue;
    const tokens = (key: string): number => usage[key] ?? 0;
    const cached = tokens("cached_input_tokens");
    last = {
      message_id: String(row["timestamp"]),
      model,
      // Codex counts cached tokens as part of the input.
      usage: { input: tokens("input_tokens") - cached, output: tokens("output_tokens"), cache_write: 0, cache_read: cached },
    };
  }
  return last;
}

/** The newest turn in a Claude Code or Codex transcript that says how many tokens it used. */
export function readLatestUsageFromTranscriptSync(
  transcriptPath: string,
  tailBytes: number = 256_000,
): ParsedTranscriptTurn | null {
  type Message = { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
  const rows = readJsonLinesTail(transcriptPath, tailBytes);
  const messages = rows
    .map((row) => row["message"] as Message | undefined)
    .filter((message) => message?.usage);
  const last = messages.at(-1);
  if (!last?.usage) return readCodexUsage(rows);
  const tokens = (key: string): number => Number(last.usage![key] ?? 0);
  return {
    message_id: String(last.id ?? `line-${messages.length - 1}`),
    model: String(last.model ?? "unknown"),
    usage: {
      input: tokens("input_tokens"),
      output: tokens("output_tokens"),
      cache_write: tokens("cache_creation_input_tokens"),
      cache_read: tokens("cache_read_input_tokens"),
    },
  };
}
