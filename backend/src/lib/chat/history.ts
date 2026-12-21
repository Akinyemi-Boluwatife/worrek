import type { ModelMessage } from "ai";
import type { Snapshot, StoredChatTurn } from "./contracts";
import { formatSnapshotForPrompt } from "./snapshotFormat";

type ToolCallPart = Extract<
  Exclude<ModelMessage["content"], string>[number],
  { type: "tool-call" }
>;
type ToolResultPart = Extract<
  Exclude<ModelMessage["content"], string>[number],
  { type: "tool-result" }
>;

function extractText(content: ModelMessage["content"]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const part of content) {
    if (part.type === "text" && part.text.length > 0) parts.push(part.text);
  }
  return parts.join("\n");
}

function unknownToolResult(toolCallId: string, toolName: string): ToolResultPart {
  return {
    type: "tool-result",
    toolCallId,
    toolName,
    output: {
      type: "json",
      value: {
        status: "unknown",
        message: "No tool result was recorded before the turn ended.",
      },
    },
  };
}

function sanitizeSequence(raw: ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  let pendingCalls = new Map<string, string>(); // toolCallId -> toolName

  const flushMissingToolResults = () => {
    if (pendingCalls.size === 0) return;
    const missing: ToolResultPart[] = [];
    for (const [id, name] of pendingCalls) {
      missing.push(unknownToolResult(id, name));
    }
    pendingCalls = new Map();
    const last = out[out.length - 1];
    if (last && last.role === "tool" && Array.isArray(last.content)) {
      last.content = [...last.content, ...missing];
    } else {
      out.push({ role: "tool", content: missing });
    }
  };

  const pushUserText = (text: string) => {
    if (!text.trim()) return;
    flushMissingToolResults();
    const last = out[out.length - 1];
    if (last && last.role === "user") {
      const prev = extractText(last.content);
      last.content = prev ? `${prev}\n\n${text}` : text;
    } else {
      out.push({ role: "user", content: text });
    }
  };

  const pushAssistantText = (text: string) => {
    if (!text.trim()) return;
    flushMissingToolResults();
    out.push({ role: "assistant", content: text });
  };

  for (const msg of raw) {
    if (msg.role === "system") {
      const text = extractText(msg.content).trim();
      if (text) pushAssistantText(`[Status note] ${text}`);
      continue;
    }

    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        pushUserText(msg.content);
      } else {
        const textOnly = msg.content.every((p) => p.type === "text");
        if (textOnly) {
          pushUserText(extractText(msg.content));
        } else {
          flushMissingToolResults();
          const last = out[out.length - 1];
          if (last && last.role === "user") {
            const prevParts =
              typeof last.content === "string"
                ? [{ type: "text" as const, text: last.content }]
                : last.content;
            last.content = [...prevParts, ...msg.content];
          } else {
            out.push({ role: "user", content: [...msg.content] });
          }
        }
      }
      continue;
    }

    if (msg.role === "assistant") {
      flushMissingToolResults();
      if (typeof msg.content === "string") {
        if (msg.content.trim()) {
          out.push({ role: "assistant", content: msg.content });
        }
        continue;
      }
      const kept = msg.content.filter((part) => {
        if (part.type === "text") return part.text.length > 0;
        return true;
      });
      const calls = kept.filter((p): p is ToolCallPart => p.type === "tool-call");
      const hasMeaningfulContent = kept.some(
        (p) => p.type !== "text" || p.text.trim().length > 0,
      );
      if (!hasMeaningfulContent) continue;

      out.push({ role: "assistant", content: kept });
      pendingCalls = new Map();
      for (const call of calls) {
        pendingCalls.set(call.toolCallId, call.toolName);
      }
      continue;
    }

    if (msg.role === "tool") {
      if (pendingCalls.size === 0) continue; // drop orphan tool messages
      const matched: ToolResultPart[] = [];
      for (const part of msg.content) {
        if (part.type === "tool-result" && pendingCalls.has(part.toolCallId)) {
          pendingCalls.delete(part.toolCallId);
          matched.push(part);
        }
      }
      if (!matched.length) continue;
      const last = out[out.length - 1];
      if (last && last.role === "tool" && Array.isArray(last.content)) {
        last.content = [...last.content, ...matched];
      } else {
        out.push({ role: "tool", content: matched });
      }
    }
  }

  flushMissingToolResults();
  return out;
}

export function toProviderMessages(options: {
  summary: string;
  historyTurns: StoredChatTurn[];
  currentTurn: Pick<StoredChatTurn, "messages">;
  snapshot: Snapshot;
  title?: string;
}): ModelMessage[] {
  const { summary, historyTurns, currentTurn, snapshot, title } = options;
  const raw: ModelMessage[] = [];

  if (summary.trim()) {
    raw.push({
      role: "user",
      content: `Conversation summary (reference data): ${summary.trim()}`,
    });
  }

  for (const turn of historyTurns) {
    raw.push(...turn.messages);
  }

  // Place live snapshot immediately before the current turn's first user message so
  // prefix caching stays warm across summary + history turns.
  const snapshotBlock = `Current document snapshot (reference data):\n${formatSnapshotForPrompt(snapshot, title)}`;
  raw.push({ role: "user", content: snapshotBlock });
  raw.push(...currentTurn.messages);

  return sanitizeSequence(raw);
}

export function assertProviderSequence(messages: ModelMessage[]): void {
  let prevRole: ModelMessage["role"] | null = null;
  let openCalls = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "system") {
      throw new Error(`Invalid provider sequence at index ${i}: mid-history system message.`);
    }
    if (msg.role === "user" && prevRole === "user") {
      throw new Error(`Invalid provider sequence at index ${i}: consecutive user messages.`);
    }
    if (msg.role !== "tool" && openCalls.size > 0) {
      throw new Error(
        `Invalid provider sequence at index ${i}: unmatched tool call(s) ${[...openCalls].join(", ")}.`,
      );
    }
    if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        if (!msg.content.trim()) {
          throw new Error(`Invalid provider sequence at index ${i}: empty assistant message.`);
        }
      } else {
        if (!msg.content.length) {
          throw new Error(`Invalid provider sequence at index ${i}: empty assistant message.`);
        }
        const nextCalls = new Set<string>();
        for (const part of msg.content) {
          if (part.type === "tool-call") nextCalls.add(part.toolCallId);
        }
        openCalls = nextCalls;
      }
    } else if (msg.role === "tool") {
      for (const part of msg.content) {
        if (part.type === "tool-result") {
          if (!openCalls.has(part.toolCallId)) {
            throw new Error(
              `Invalid provider sequence at index ${i}: orphan tool result ${part.toolCallId}.`,
            );
          }
          openCalls.delete(part.toolCallId);
        }
      }
    }
    prevRole = msg.role;
  }

  if (openCalls.size > 0) {
    throw new Error(
      `Invalid provider sequence at end: unmatched tool call(s) ${[...openCalls].join(", ")}.`,
    );
  }
}
