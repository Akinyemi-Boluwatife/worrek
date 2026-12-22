import { createDeepSeek } from "@ai-sdk/deepseek";
import type { JSONValue, LanguageModel, ModelMessage } from "ai";
import {
  ChatError,
  TOOL_WAIT_MS,
  validateEditBatch,
  type ChatEvent,
  type ChatMetaState,
  type PendingEdit,
  type PendingTool,
  type QueuedIntent,
  type Snapshot,
  type StoredChatTurn,
  type TurnStatus,
} from "./contracts";
import { planBatches } from "./plan";
import type { ResolvedOp } from "./resolve";

export interface PipelineStorePort {
  loadContextTurns(
    summarizedThrough: number,
    beforeSequence: number,
  ): StoredChatTurn[];
  finishTurn(params: {
    turnId: string;
    status: TurnStatus;
    messages: ModelMessage[];
    pendingEdit: PendingTool | null;
    intentQueue: QueuedIntent | null;
    incrementStep: boolean;
    clearSnapshot: boolean;
  }): void;
}

export type RunChatPipelineOptions = {
  model: LanguageModel;
  store: PipelineStorePort;
  meta: ChatMetaState;
  turn: StoredChatTurn;
  snapshot: Snapshot;
  title: string;
  acknowledgement?: "applied" | "rejected" | "conflict" | "failed" | null;
  signal: AbortSignal;
  now?: () => number;
  emit: (event: ChatEvent) => Promise<void> | void;
};

export const MAX_REPAIRS = 3;
export const MAX_CONFLICT_RETRIES = 2;
export const providerOptions = {
  deepseek: { thinking: { type: "disabled" as const } },
};

export function createChatModel(env: {
  DEEPSEEK_API_KEY?: string;
  DEEPSEEK_MODEL?: string;
}): LanguageModel {
  if (!env.DEEPSEEK_API_KEY) {
    throw new ChatError(503, "Document chat is not configured yet.");
  }
  return createDeepSeek({ apiKey: env.DEEPSEEK_API_KEY })(
    env.DEEPSEEK_MODEL || "deepseek-flash",
  );
}

export function makeToolResultMessage(
  toolCallId: string,
  toolName: string,
  value: JSONValue,
): ModelMessage {
  return {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId,
        toolName,
        output: { type: "json", value },
      },
    ],
  };
}

export function stripAssistantText(messages: ModelMessage[]): ModelMessage[] {
  return messages.flatMap((message): ModelMessage[] => {
    if (message.role !== "assistant") return [message];
    if (typeof message.content === "string") return [];
    const content = message.content.filter((part) => part.type !== "text");
    return content.length ? [{ ...message, content }] : [];
  });
}

export function toQueuedPendingEdit(
  batch: ReturnType<typeof planBatches>[number],
  toolCallId: string,
  nowMs: number,
): PendingEdit {
  return {
    toolCallId,
    batch,
    expiresAt: new Date(nowMs + TOOL_WAIT_MS).toISOString(),
  };
}

export function cleanSummaryText(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const cleaned = text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return /[.!?]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

export function formatAppliedCompletion(
  summary: string | undefined,
  summaries: string[],
): string {
  const clean = cleanSummaryText(summary);
  if (clean) return clean;
  const unique = [
    ...new Set(summaries.map((item) => item.trim()).filter(Boolean)),
  ];
  if (!unique.length) return "Done — your changes have been applied and saved.";
  if (unique.length === 1) return unique[0];
  return "Done — your changes have been applied and saved.";
}

export function formatExhaustedMessage(lastErrors: string[]): string {
  const hint = lastErrors.length
    ? ` Issue: ${lastErrors.slice(0, 2).join(" ")}`
    : "";
  return `I could not locate an unambiguous target for that edit, so no changes were made.${hint} Please clarify which paragraph or exact phrase you want to change.`;
}

function isSamePlannedOp(a: ResolvedOp, b: ResolvedOp): boolean {
  if (a.type !== b.type) return false;
  if (a.type === "insertParagraph" && b.type === "insertParagraph") {
    return a.id === b.id;
  }
  if (a.type === "deleteParagraph" && b.type === "deleteParagraph") {
    return a.paragraphId === b.paragraphId;
  }
  if (a.type === "replaceParagraph" && b.type === "replaceParagraph") {
    return a.paragraphId === b.paragraphId && a.text === b.text;
  }
  if (a.type === "replaceText" && b.type === "replaceText") {
    return (
      a.paragraphId === b.paragraphId &&
      a.start === b.start &&
      a.end === b.end &&
      a.text === b.text
    );
  }
  if (a.type === "formatText" && b.type === "formatText") {
    return (
      a.paragraphId === b.paragraphId &&
      a.start === b.start &&
      a.end === b.end &&
      a.bold === b.bold &&
      a.italic === b.italic &&
      a.color === b.color &&
      a.size === b.size &&
      a.underline === b.underline &&
      a.highlightColor === b.highlightColor
    );
  }
  if (a.type === "formatParagraph" && b.type === "formatParagraph") {
    return (
      a.paragraphId === b.paragraphId &&
      a.heading === b.heading &&
      a.list === b.list &&
      a.alignment === b.alignment &&
      a.lineSpacing === b.lineSpacing &&
      a.spaceBefore === b.spaceBefore &&
      a.spaceAfter === b.spaceAfter &&
      a.firstLineIndent === b.firstLineIndent &&
      a.leftIndent === b.leftIndent &&
      a.rightIndent === b.rightIndent &&
      a.widowControl === b.widowControl
    );
  }
  return false;
}

export function tryPlanRemainingOps(
  remainingOps: unknown[],
  snapshot: Snapshot,
): {
  nextBatch: ReturnType<typeof planBatches>[number];
  stillRemaining: unknown[];
} | null {
  try {
    const ops = remainingOps as ResolvedOp[];
    const batches = planBatches(ops, snapshot);
    if (!batches.length) return null;
    const first = batches[0];
    validateEditBatch(first, snapshot);
    const unmatched = [...first.operations];
    const stillRemaining: ResolvedOp[] = [];
    for (const op of ops) {
      const idx = unmatched.findIndex((scheduled) =>
        isSamePlannedOp(op, scheduled),
      );
      if (idx !== -1) {
        unmatched.splice(idx, 1);
        continue;
      }
      stillRemaining.push(op);
    }
    return { nextBatch: first, stillRemaining };
  } catch {
    return null;
  }
}
