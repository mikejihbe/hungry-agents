import type { TokenUsageSlice } from "../pricing/types.js";
import { readJsonLinesTail } from "../jsonl.js";

export interface ParsedTranscriptTurn {
  message_id: string;
  model: string;
  usage: TokenUsageSlice;
  /** When it was written, or NaN if the row does not say. */
  at_ms: number;
}

/** Codex logs the model and each request's tokens as separate rows. */
function readCodexUsage(rows: Record<string, unknown>[]): ParsedTranscriptTurn[] {
  type Payload = { type?: string; model?: string; info?: { last_token_usage?: Record<string, number> } };
  let model = "gpt";
  const turns: ParsedTranscriptTurn[] = [];
  for (const row of rows) {
    const payload = row["payload"] as Payload | undefined;
    if (row["type"] === "turn_context" && payload?.model) model = payload.model;
    const usage = payload?.type === "token_count" ? payload.info?.last_token_usage : undefined;
    if (!usage) continue;
    const tokens = (key: string): number => usage[key] ?? 0;
    const cached = tokens("cached_input_tokens");
    turns.push({
      message_id: String(row["timestamp"]),
      at_ms: Date.parse(String(row["timestamp"])),
      model,
      // Codex counts cached tokens as part of the input.
      usage: { input: tokens("input_tokens") - cached, output: tokens("output_tokens"), cache_write: 0, cache_read: cached },
    });
  }
  return turns;
}

/** The turns at the end of a Claude Code or Codex transcript that say how many tokens they used. */
export function readUsageFromTranscriptSync(
  transcriptPath: string,
  tailBytes: number = 256_000,
): ParsedTranscriptTurn[] {
  type Message = { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
  const rows = readJsonLinesTail(transcriptPath, tailBytes);
  // Claude Code writes a row per content block, so one message can span several.
  const turns = new Map<string, ParsedTranscriptTurn>();
  for (const [index, row] of rows.entries()) {
    const message = row["message"] as Message | undefined;
    if (!message?.usage) continue;
    const tokens = (key: string): number => Number(message.usage![key] ?? 0);
    const id = String(message.id ?? row["timestamp"] ?? `line-${index}`);
    turns.set(id, {
      message_id: id,
      at_ms: Date.parse(String(row["timestamp"])),
      model: String(message.model ?? "unknown"),
      usage: {
        input: tokens("input_tokens"),
        output: tokens("output_tokens"),
        cache_write: tokens("cache_creation_input_tokens"),
        cache_read: tokens("cache_read_input_tokens"),
      },
    });
  }
  return turns.size ? [...turns.values()] : readCodexUsage(rows);
}
