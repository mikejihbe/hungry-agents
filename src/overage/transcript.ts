import type { TokenUsageSlice } from "../pricing/types.js";
import { readJsonLinesTail } from "../session/jsonl.js";

export interface ParsedTranscriptTurn {
  message_id: string;
  model: string;
  usage: TokenUsageSlice;
}

/** The newest turn in a Claude Code transcript that says how many tokens it used. */
export function readLatestUsageFromTranscriptSync(
  transcriptPath: string,
  tailBytes: number = 256_000,
): ParsedTranscriptTurn | null {
  type Message = { id?: unknown; model?: unknown; usage?: Record<string, unknown> };
  const messages = readJsonLinesTail(transcriptPath, tailBytes)
    .map((row) => row.message as Message | undefined)
    .filter((message) => message?.usage);
  const last = messages.at(-1);
  if (!last?.usage) return null;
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
