import { createDeepSeek } from "@ai-sdk/deepseek";
import {
  streamText,
  tool,
  type JSONValue,
  type LanguageModel,
  type ModelMessage,
} from "ai";
import {
  ChatError,
  MAX_EDIT_STEPS,
  TOOL_WAIT_MS,
  validateEditBatch,
  validateInspectionRequest,
  type ChatEvent,
  type ChatMetaState,
  type PendingEdit,
  type PendingInspection,
  type PendingTool,
  type QueuedIntent,
  type Snapshot,
  type StoredChatTurn,
  type TurnStatus,
} from "./contracts";
import { toProviderMessages } from "./history";
import {
  browserInspectToolSchema,
  editIntentSchema,
  findTextToolSchema,
  readParagraphsToolSchema,
  type EditIntent,
} from "./intent";
import { planBatches, summarizeBatchOperations } from "./plan";
import { SYSTEM_PROMPT } from "./prompt";
import { resolveIntent, type ResolvedOp } from "./resolve";
import { readSnapshotParagraphs, searchSnapshotText } from "./snapshotFormat";
import { runBackgroundSummary, shouldScheduleSummary } from "./summarize";

export { runBackgroundSummary, shouldScheduleSummary };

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

const MAX_REPAIRS = 3;
const MAX_CONFLICT_RETRIES = 2;
const providerOptions = {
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

function makeToolResultMessage(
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

function stripAssistantText(messages: ModelMessage[]): ModelMessage[] {
  return messages.flatMap((message): ModelMessage[] => {
    if (message.role !== "assistant") return [message];
    if (typeof message.content === "string") return [];
    const content = message.content.filter((part) => part.type !== "text");
    return content.length ? [{ ...message, content }] : [];
  });
}

function toQueuedPendingEdit(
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

function cleanSummaryText(text: string | undefined): string | undefined {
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

function formatAppliedCompletion(
  summary: string | undefined,
  summaries: string[],
): string {
  const clean = cleanSummaryText(summary);
  if (clean) return clean;
  const unique = [...new Set(summaries.map((item) => item.trim()).filter(Boolean))];
  if (!unique.length) return "Done — your changes have been applied and saved.";
  if (unique.length === 1) return unique[0];
  return "Done — your changes have been applied and saved.";
}

function formatExhaustedMessage(lastErrors: string[]): string {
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

function tryPlanRemainingOps(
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

export async function runChatPipeline(
  options: RunChatPipelineOptions,
): Promise<void> {
  const { model, store, meta, turn, snapshot, title, signal, emit } = options;
  const now = options.now ?? (() => Date.now());
  let persisted = false;
  let partial = "";
  let toolAttempted = false;

  const persistAndFinish = async (params: {
    status: TurnStatus;
    messages: ModelMessage[];
    pendingEdit?: PendingTool | null;
    intentQueue?: QueuedIntent | null;
    incrementStep?: boolean;
    clearSnapshot?: boolean;
    text?: string;
    resetText?: boolean;
  }) => {
    const pendingEdit = params.pendingEdit ?? null;
    const intentQueue = params.intentQueue ?? null;
    const clearSnapshot =
      params.clearSnapshot ??
      (params.status === "completed" ||
        params.status === "failed" ||
        params.status === "interrupted");
    store.finishTurn({
      turnId: turn.id,
      status: params.status,
      messages: params.messages,
      pendingEdit,
      intentQueue,
      incrementStep: params.incrementStep ?? true,
      clearSnapshot,
    });
    persisted = true;

    if (params.resetText) {
      await emit({ type: "text_reset", turnId: turn.id });
    }
    if (params.text !== undefined) {
      await emit({ type: "text_delta", text: params.text });
    }
    if (pendingEdit) {
      if ("kind" in pendingEdit) {
        await emit({
          type: "inspection_request",
          turnId: turn.id,
          inspection: pendingEdit,
        });
      } else {
        await emit({
          type: "edit_request",
          turnId: turn.id,
          edit: pendingEdit,
        });
      }
    }
    if (params.status === "completed" || params.status === "awaiting_tools") {
      await emit({ type: "finish", turnId: turn.id, status: params.status });
    }
  };

  try {
    await emit({ type: "turn", turnId: turn.id });

    // Handle edit acknowledgements with zero LLM calls whenever possible.
    if (options.acknowledgement) {
      const ack = options.acknowledgement;
      const queue = turn.intentQueue;

      if (ack === "applied") {
        const appliedSummaries = [...(queue?.appliedSummaries ?? [])];
        if (queue && queue.remainingOps.length > 0) {
          const next = tryPlanRemainingOps(queue.remainingOps, snapshot);
          if (next) {
            const nextBatchIndex = queue.batchIndex + 1;
            const nextToolCallId = `${queue.rootToolCallId}.${nextBatchIndex}`;
            const nextEdit = toQueuedPendingEdit(
              next.nextBatch,
              nextToolCallId,
              now(),
            );
            const nextQueue: QueuedIntent = {
              ...queue,
              remainingOps: next.stillRemaining,
              batchIndex: nextBatchIndex,
              appliedSummaries: [
                ...appliedSummaries,
                summarizeBatchOperations(next.nextBatch),
              ],
            };
            const assistantCall: ModelMessage = {
              role: "assistant",
              content: [
                {
                  type: "tool-call",
                  toolCallId: nextToolCallId,
                  toolName: "editDocument",
                  input: next.nextBatch,
                },
              ],
            };
            await persistAndFinish({
              status: "awaiting_tools",
              messages: [...turn.messages, assistantCall],
              pendingEdit: nextEdit,
              intentQueue: nextQueue,
              clearSnapshot: false,
            });
            return;
          }
        }
        const message = formatAppliedCompletion(queue?.summary, appliedSummaries);
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: message }],
          text: message,
        });
        return;
      }

      if (ack === "conflict") {
        if (
          queue &&
          queue.originalOps.length > 0 &&
          queue.conflictRetries < MAX_CONFLICT_RETRIES
        ) {
          const intent: EditIntent = {
            operations: queue.originalOps as EditIntent["operations"],
          };
          const resolved = resolveIntent(intent, snapshot, turn.id);
          if (!resolved.errors.length && resolved.operations.length > 0) {
            try {
              const batches = planBatches(resolved.operations, snapshot);
              if (batches.length > 0) {
                const retryIndex = queue.conflictRetries + 1;
                const retryCallId = `${queue.rootToolCallId}.r${retryIndex}`;
                const nextEdit = toQueuedPendingEdit(
                  batches[0],
                  retryCallId,
                  now(),
                );
                const planned = tryPlanRemainingOps(resolved.operations, snapshot);
                const nextQueue: QueuedIntent = {
                  rootToolCallId: queue.rootToolCallId,
                  ...(queue.summary ? { summary: queue.summary } : {}),
                  remainingOps: planned?.stillRemaining ?? [],
                  batchIndex: 0,
                  totalBatches: batches.length,
                  appliedSummaries: [summarizeBatchOperations(batches[0])],
                  originalOps: queue.originalOps,
                  conflictRetries: retryIndex,
                };
                const assistantCall: ModelMessage = {
                  role: "assistant",
                  content: [
                    {
                      type: "tool-call",
                      toolCallId: retryCallId,
                      toolName: "editDocument",
                      input: batches[0],
                    },
                  ],
                };
                await persistAndFinish({
                  status: "awaiting_tools",
                  messages: [...turn.messages, assistantCall],
                  pendingEdit: nextEdit,
                  intentQueue: nextQueue,
                  clearSnapshot: false,
                });
                return;
              }
            } catch {
              // Fall through to model recovery below.
            }
          }
          // Fall through to 1 model recovery attempt with fresh snapshot!
          const recoveryNote =
            "The previous edit conflicted because the document changed concurrently. Re-read the fresh snapshot and propose the updated edit if still unambiguous, or explain what changed.";
          return await runModelLoop({
            model,
            store,
            meta,
            turn: {
              ...turn,
              messages: [
                ...turn.messages,
                { role: "assistant", content: recoveryNote },
              ],
              intentQueue: {
                ...queue,
                conflictRetries: MAX_CONFLICT_RETRIES,
              },
            },
            snapshot,
            title,
            signal,
            now,
            emit,
            maxAttempts: 1,
            persistAndFinish,
          });
        }
        const message =
          "The document changed before this suggestion could be applied. Ask me to try again.";
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: message }],
          text: message,
        });
        return;
      }

      const message =
        ack === "rejected"
          ? "Suggestion rejected. The document was not changed."
          : "I couldn't apply this suggestion. Ask me to try again.";
      await persistAndFinish({
        status: "completed",
        messages: [...turn.messages, { role: "assistant", content: message }],
        text: message,
      });
      return;
    }

    await runModelLoop({
      model,
      store,
      meta,
      turn,
      snapshot,
      title,
      signal,
      now,
      emit,
      maxAttempts: MAX_REPAIRS,
      persistAndFinish,
    });
  } catch (error) {
    if (!persisted) {
      const messages: ModelMessage[] = [...turn.messages];
      if (partial.trim() && !toolAttempted) {
        messages.push({ role: "assistant", content: partial });
      }
      const reason = signal.aborted
        ? "Response cancelled."
        : error instanceof ChatError
          ? error.message
          : "The response could not be completed.";
      // Never persist role: "system" into turn history.
      messages.push({
        role: "assistant",
        content: `${reason} No edit batch from this attempt was issued.`,
      });
      store.finishTurn({
        turnId: turn.id,
        status: signal.aborted ? "interrupted" : "failed",
        messages,
        pendingEdit: null,
        intentQueue: null,
        incrementStep: true,
        clearSnapshot: true,
      });
    }
    if (!signal.aborted) {
      if (toolAttempted) {
        await emit({ type: "text_reset", turnId: turn.id });
      }
      await emit({
        type: "error",
        turnId: turn.id,
        message:
          error instanceof ChatError
            ? error.message
            : "The response could not finish. Refresh chat before retrying; pending edits will not be replayed.",
      });
    }
  }
}

async function runModelLoop(args: {
  model: LanguageModel;
  store: PipelineStorePort;
  meta: ChatMetaState;
  turn: StoredChatTurn;
  snapshot: Snapshot;
  title: string;
  signal: AbortSignal;
  now: () => number;
  emit: (event: ChatEvent) => Promise<void> | void;
  maxAttempts: number;
  persistAndFinish: (params: {
    status: TurnStatus;
    messages: ModelMessage[];
    pendingEdit?: PendingTool | null;
    intentQueue?: QueuedIntent | null;
    incrementStep?: boolean;
    clearSnapshot?: boolean;
    text?: string;
    resetText?: boolean;
  }) => Promise<void>;
}): Promise<void> {
  const {
    model,
    store,
    meta,
    turn,
    snapshot,
    title,
    signal,
    now,
    emit,
    maxAttempts,
    persistAndFinish,
  } = args;

  const historyTurns = store.loadContextTurns(
    meta.summarizedThrough,
    turn.sequence,
  );
  const ephemeralMessages: ModelMessage[] = [];
  let lastErrorSummaries: string[] = [];
  let repairsUsed = 0;
  let serverReadsUsed = 0;
  const MAX_SERVER_READS = 6;
  let streamedAnyText = false;

  const tools = {
    editDocument: tool({
      description:
        "Propose semantic edits to the document. Do not count UTF-16 offsets or supply revision strings. The server resolves exact substrings, validates formatting, and batches edits safely.",
      inputSchema: editIntentSchema,
    }),
    findText: tool({
      description:
        "Search the live document snapshot on the server (no browser round-trip). Returns paged UTF-16 ranges and surrounding context.",
      inputSchema: findTextToolSchema,
    }),
    readParagraphs: tool({
      description:
        "Read full paragraph text and formatting from the live snapshot on the server starting at fromId.",
      inputSchema: readParagraphsToolSchema,
    }),
    inspectDocument: tool({
      description:
        "Read-only table inspection in the live browser editor (listTables or inspectTable).",
      inputSchema: browserInspectToolSchema,
    }),
  };

  while (true) {
    signal.throwIfAborted();

    const providerMessages = toProviderMessages({
      summary: meta.summary,
      historyTurns,
      currentTurn: { messages: [...turn.messages, ...ephemeralMessages] },
      snapshot,
      title,
    });

    if (
      new TextEncoder().encode(JSON.stringify(providerMessages)).byteLength >
      750_000
    ) {
      throw new ChatError(
        413,
        "This conversation and document are too large to process together. No document content was truncated.",
      );
    }

    let attemptText = "";
    let attemptHadTool = false;

    const result = streamText({
      model,
      system: SYSTEM_PROMPT,
      messages: providerMessages,
      providerOptions,
      maxOutputTokens: 8192,
      maxRetries: 2,
      abortSignal: signal,
      onError: () => {},
      tools,
      toolChoice: turn.stepCount >= MAX_EDIT_STEPS ? "none" : "auto",
    });

    for await (const part of result.fullStream) {
      if (part.type === "error") throw part.error;
      if (part.type === "abort") {
        throw new Error("Response cancelled");
      }
      if (part.type === "tool-call") attemptHadTool = true;
      if (part.type === "text-delta") {
        attemptText += part.text;
        streamedAnyText = true;
        await emit({ type: "text_delta", text: part.text });
      }
    }

    signal.throwIfAborted();
    const calls = await result.toolCalls;
    const reason = await result.finishReason;
    const responseMessages = await result.responseMessages;

    // Helper to record repair feedback and retry if budget remains.
    const tryRepair = async (
      toolCallId: string | null,
      toolName: string,
      feedback: JSONValue,
      errorSummary: string,
    ): Promise<boolean> => {
      lastErrorSummaries = [errorSummary];
      repairsUsed++;
      if (streamedAnyText) {
        await emit({ type: "text_reset", turnId: turn.id });
        streamedAnyText = false;
      }
      if (repairsUsed >= maxAttempts) {
        return false;
      }
      if (toolCallId) {
        const cleaned = stripAssistantText(responseMessages);
        ephemeralMessages.push(...cleaned);
        ephemeralMessages.push(
          makeToolResultMessage(toolCallId, toolName, feedback),
        );
      } else {
        ephemeralMessages.push({
          role: "assistant",
          content: `[Retry note] ${errorSummary}`,
        });
      }
      return true;
    };

    if (reason === "length") {
      const firstCall = calls[0];
      const ok = await tryRepair(
        firstCall?.toolCallId ?? null,
        firstCall?.toolName ?? "editDocument",
        {
          status: "invalid",
          errors: [
            {
              code: "TRUNCATED",
              message:
                "Your previous response was truncated (finishReason: length). Propose a smaller batch of operations or reply concisely.",
            },
          ],
        },
        "The response was cut off before completing.",
      );
      if (ok) continue;
      const fallback = formatExhaustedMessage(lastErrorSummaries);
      await persistAndFinish({
        status: "completed",
        messages: [...turn.messages, { role: "assistant", content: fallback }],
        text: fallback,
      });
      return;
    }

    if (reason !== "stop" && reason !== "tool-calls") {
      throw new Error("Incomplete provider response");
    }

    if (!attemptText.trim() && calls.length === 0) {
      throw new Error("Empty provider response");
    }

    // Plain text final response
    if (calls.length === 0) {
      await persistAndFinish({
        status: "completed",
        messages: [
          ...turn.messages,
          ...responseMessages,
        ],
      });
      return;
    }

    if (turn.stepCount >= MAX_EDIT_STEPS) {
      const limitMsg =
        "I have reached the editing step limit for this turn. Ask me to continue if more changes are needed.";
      await persistAndFinish({
        status: "completed",
        messages: [...turn.messages, { role: "assistant", content: limitMsg }],
        text: limitMsg,
        resetText: streamedAnyText,
      });
      return;
    }

    // If model emitted multiple tool calls in one step, ask it to send one at a time.
    if (calls.length > 1) {
      if (streamedAnyText) {
        await emit({ type: "text_reset", turnId: turn.id });
        streamedAnyText = false;
      }
      repairsUsed++;
      if (repairsUsed >= maxAttempts) {
        const fallback = formatExhaustedMessage([
          "Multiple tool calls were proposed simultaneously.",
        ]);
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: fallback }],
          text: fallback,
        });
        return;
      }
      const cleaned = stripAssistantText(responseMessages);
      ephemeralMessages.push(...cleaned);
      for (const c of calls) {
        ephemeralMessages.push(
          makeToolResultMessage(c.toolCallId, c.toolName, {
            status: "invalid",
            errors: [
              {
                code: "PARALLEL_CALLS",
                message:
                  "Send only one tool call per response. Combine multiple document edits into a single editDocument call.",
              },
            ],
          }),
        );
      }
      continue;
    }

    const call = calls[0];

    // Check schema-level invalid tool calls from AI SDK 7
    if ("invalid" in call && call.invalid) {
      const ok = await tryRepair(
        call.toolCallId,
        call.toolName,
        {
          status: "invalid",
          errors: [
            {
              code: "SCHEMA_ERROR",
              message:
                call.error instanceof Error
                  ? call.error.message
                  : "Tool input did not match the expected schema.",
            },
          ],
        },
        "Tool input did not match the expected schema.",
      );
      if (ok) continue;
      const fallback = formatExhaustedMessage(lastErrorSummaries);
      await persistAndFinish({
        status: "completed",
        messages: [...turn.messages, { role: "assistant", content: fallback }],
        text: fallback,
      });
      return;
    }

    // Server-side read tools: execute immediately with zero browser round-trip.
    if (call.toolName === "findText" || call.toolName === "readParagraphs") {
      if (serverReadsUsed >= MAX_SERVER_READS) {
        const fallback =
          "I reached the read limit while inspecting the document. Please specify the paragraph or phrase you want me to edit.";
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: fallback }],
          text: fallback,
          resetText: streamedAnyText,
        });
        return;
      }
      serverReadsUsed++;
      if (streamedAnyText) {
        await emit({ type: "text_reset", turnId: turn.id });
        streamedAnyText = false;
      }
      const cleaned = stripAssistantText(responseMessages);
      ephemeralMessages.push(...cleaned);
      if (call.toolName === "findText") {
        const parsed = findTextToolSchema.safeParse(call.input);
        if (!parsed.success) {
          ephemeralMessages.push(
            makeToolResultMessage(call.toolCallId, "findText", {
              status: "invalid",
              message: parsed.error.issues.map((i) => i.message).join("; "),
            }),
          );
          continue;
        }
        const searchResult = searchSnapshotText(snapshot, parsed.data.query, {
          offset: parsed.data.offset,
          limit: parsed.data.limit,
          matchCase: parsed.data.matchCase,
          matchWholeWord: parsed.data.matchWholeWord,
        });
        ephemeralMessages.push(
          makeToolResultMessage(call.toolCallId, "findText", {
            status: "ok",
            result: searchResult,
          }),
        );
      } else {
        const parsed = readParagraphsToolSchema.safeParse(call.input);
        if (!parsed.success) {
          ephemeralMessages.push(
            makeToolResultMessage(call.toolCallId, "readParagraphs", {
              status: "invalid",
              message: parsed.error.issues.map((i) => i.message).join("; "),
            }),
          );
          continue;
        }
        const readResult = readSnapshotParagraphs(
          snapshot,
          parsed.data.fromId,
          parsed.data.count,
        );
        ephemeralMessages.push(
          makeToolResultMessage(call.toolCallId, "readParagraphs", {
            status: readResult.found ? "ok" : "not_found",
            result: readResult,
          }),
        );
      }
      continue;
    }

    // Browser-side table inspection tool
    if (call.toolName === "inspectDocument") {
      const parsed = browserInspectToolSchema.safeParse(call.input);
      if (!parsed.success) {
        const ok = await tryRepair(
          call.toolCallId,
          call.toolName,
          {
            status: "invalid",
            errors: parsed.error.issues.map((i) => ({
              code: "SCHEMA_ERROR",
              message: i.message,
            })),
          },
          "Invalid inspectDocument arguments.",
        );
        if (ok) continue;
        const fallback = formatExhaustedMessage(lastErrorSummaries);
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: fallback }],
          text: fallback,
        });
        return;
      }

      const request =
        parsed.data.type === "listTables"
          ? { type: "listTables" as const, revision: snapshot.revision }
          : {
              type: "inspectTable" as const,
              revision: snapshot.revision,
              tableId: parsed.data.tableId ?? "",
            };
      if (request.type === "inspectTable" && !request.tableId) {
        const ok = await tryRepair(
          call.toolCallId,
          call.toolName,
          {
            status: "invalid",
            errors: [
              {
                code: "SCHEMA_ERROR",
                message: "inspectTable requires a tableId. Call listTables first.",
              },
            ],
          },
          "inspectTable requires a tableId.",
        );
        if (ok) continue;
        const fallback = formatExhaustedMessage(lastErrorSummaries);
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: fallback }],
          text: fallback,
        });
        return;
      }

      validateInspectionRequest(request, snapshot);
      const pending: PendingInspection = {
        kind: "inspection",
        toolCallId: call.toolCallId,
        request,
        expiresAt: new Date(now() + TOOL_WAIT_MS).toISOString(),
      };
      const storedResponse = stripAssistantText(responseMessages);
      await persistAndFinish({
        status: "awaiting_tools",
        messages: [...turn.messages, ...storedResponse],
        pendingEdit: pending,
        intentQueue: null,
        clearSnapshot: false,
        resetText: streamedAnyText || attemptHadTool,
      });
      return;
    }

    // Semantic editDocument tool
    if (call.toolName === "editDocument") {
      const parsed = editIntentSchema.safeParse(call.input);
      if (!parsed.success) {
        const msg = parsed.error.issues
          .map((i) => `${i.path.join(".")}: ${i.message}`)
          .join("; ");
        const ok = await tryRepair(
          call.toolCallId,
          call.toolName,
          {
            status: "invalid",
            errors: [{ code: "SCHEMA_ERROR", message: msg }],
          },
          msg,
        );
        if (ok) continue;
        const fallback = formatExhaustedMessage(lastErrorSummaries);
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: fallback }],
          text: fallback,
        });
        return;
      }

      const resolved = resolveIntent(parsed.data, snapshot, turn.id);
      if (resolved.errors.length > 0) {
        const summary = resolved.errors.map((e) => e.message).join(" ");
        const ok = await tryRepair(
          call.toolCallId,
          call.toolName,
          {
            status: "invalid",
            errors: resolved.errors,
          },
          summary,
        );
        if (ok) continue;
        const fallback = formatExhaustedMessage(
          resolved.errors.map((e) => e.message),
        );
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: fallback }],
          text: fallback,
        });
        return;
      }

      if (resolved.operations.length === 0) {
        if (streamedAnyText) {
          await emit({ type: "text_reset", turnId: turn.id });
          streamedAnyText = false;
        }
        const cleaned = stripAssistantText(responseMessages);
        ephemeralMessages.push(...cleaned);
        ephemeralMessages.push(
          makeToolResultMessage(call.toolCallId, "editDocument", {
            status: "no_change",
            message:
              resolved.noOpCount > 0
                ? "The document already matches the requested changes. Reply briefly to let the user know."
                : "No operations were needed.",
          }),
        );
        repairsUsed++;
        if (repairsUsed >= maxAttempts) {
          const msg = "The document already matches your request, so no changes were made.";
          await persistAndFinish({
            status: "completed",
            messages: [...turn.messages, { role: "assistant", content: msg }],
            text: msg,
          });
          return;
        }
        continue;
      }

      let batches: ReturnType<typeof planBatches>;
      try {
        batches = planBatches(resolved.operations, snapshot);
        validateEditBatch(batches[0], snapshot);
      } catch (err) {
        const message =
          err instanceof Error ? err.message : "Could not plan valid edit batch.";
        const ok = await tryRepair(
          call.toolCallId,
          call.toolName,
          {
            status: "invalid",
            errors: [{ code: "PLAN_ERROR", message }],
          },
          message,
        );
        if (ok) continue;
        const fallback = formatExhaustedMessage(lastErrorSummaries);
        await persistAndFinish({
          status: "completed",
          messages: [...turn.messages, { role: "assistant", content: fallback }],
          text: fallback,
        });
        return;
      }

      const firstBatch = batches[0];
      const planned = tryPlanRemainingOps(resolved.operations, snapshot);
      const pending: PendingEdit = toQueuedPendingEdit(
        firstBatch,
        call.toolCallId,
        now(),
      );
      const summary = cleanSummaryText(parsed.data.summary);
      const intentQueue: QueuedIntent = {
        rootToolCallId: call.toolCallId,
        ...(summary ? { summary } : {}),
        remainingOps: planned?.stillRemaining ?? [],
        batchIndex: 0,
        totalBatches: batches.length,
        appliedSummaries: [summarizeBatchOperations(firstBatch)],
        originalOps: parsed.data.operations,
        conflictRetries: 0,
      };
      const assistantCall: ModelMessage = {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: call.toolCallId,
            toolName: "editDocument",
            input: firstBatch,
          },
        ],
      };

      await persistAndFinish({
        status: "awaiting_tools",
        messages: [...turn.messages, assistantCall],
        pendingEdit: pending,
        intentQueue,
        clearSnapshot: false,
        resetText: streamedAnyText || attemptHadTool,
      });
      return;
    }

    // Unknown tool call
    const ok = await tryRepair(
      call.toolCallId,
      call.toolName,
      {
        status: "invalid",
        errors: [
          {
            code: "UNKNOWN_TOOL",
            message: `Unknown tool "${call.toolName}". Use editDocument, findText, readParagraphs, or inspectDocument.`,
          },
        ],
      },
      `Unknown tool "${call.toolName}".`,
    );
    if (ok) continue;
    const fallback = formatExhaustedMessage(lastErrorSummaries);
    await persistAndFinish({
      status: "completed",
      messages: [...turn.messages, { role: "assistant", content: fallback }],
      text: fallback,
    });
    return;
  }
}
