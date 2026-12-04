import {
  createReadStream,
  openSync,
  readSync,
  closeSync,
  statSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { TokenUsageSlice } from "../pricing/types.js";

export interface ParsedTranscriptTurn {
  message_id: string;
  model: string;
  usage: TokenUsageSlice;
}

function ingestUsageLine(
  line: string,
  byId: Map<string, ParsedTranscriptTurn>,
): void {
  if (!line.includes('"usage"')) return;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  const message = obj.message as Record<string, unknown> | undefined;
  const usage = message?.usage as Record<string, unknown> | undefined;
  if (!usage) return;
  const model = String(message?.model ?? "unknown");
  const messageId = String(message?.id ?? `line-${byId.size}`);
  byId.set(messageId, {
    message_id: messageId,
    model,
    usage: {
      input: Number(usage.input_tokens ?? 0),
      output: Number(usage.output_tokens ?? 0),
      cache_write: Number(usage.cache_creation_input_tokens ?? 0),
      cache_read: Number(usage.cache_read_input_tokens ?? 0),
    },
  });
}

/** Map iterates in insertion order, so this is the most recently keyed turn. */
function latestParsedTurn(
  byId: Map<string, ParsedTranscriptTurn>,
): ParsedTranscriptTurn | null {
  let last: ParsedTranscriptTurn | null = null;
  for (const turn of byId.values()) {
    last = turn;
  }
  return last;
}

/**
 * Reads the newest assistant usage line from a Claude Code session jsonl.
 * Streaming rewrites may repeat ids; last occurrence wins.
 */
export async function readLatestUsageFromTranscript(
  transcriptPath: string,
): Promise<ParsedTranscriptTurn | null> {
  try {
    statSync(transcriptPath);
  } catch {
    return null;
  }

  const byId = new Map<string, ParsedTranscriptTurn>();
  const rl = createInterface({
    input: createReadStream(transcriptPath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    ingestUsageLine(line, byId);
  }

  return latestParsedTurn(byId);
}

/** Tail scan for hook hot paths — only inspect trailing window of the file. */
export function readLatestUsageFromTranscriptSync(
  transcriptPath: string,
  tailBytes: number = 256_000,
): ParsedTranscriptTurn | null {
  try {
    const st = statSync(transcriptPath);
    if (st.size === 0) return null;
    const start = Math.max(0, st.size - tailBytes);
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = openSync(transcriptPath, "r");
    try {
      readSync(fd, buf, 0, len, start);
    } finally {
      closeSync(fd);
    }
    const byId = new Map<string, ParsedTranscriptTurn>();
    for (const line of buf.toString("utf8").split("\n")) {
      ingestUsageLine(line, byId);
    }
    return latestParsedTurn(byId);
  } catch {
    return null;
  }
}