import type { LanguageModel, ModelMessage } from "ai";
import {
  ChatError,
  chatInputSchema,
  chatToolResultSchema,
  GENERATION_TIMEOUT_MS,
  MAX_EDIT_STEPS,
  toolMessage,
  validateAppliedResult,
  type ChatEvent,
  type ChatInput,
  type ChatMetaState,
  type InspectionResult,
  type PendingTool,
  type QueuedIntent,
  type Snapshot,
  type StoredChatTurn,
  type ToolResult,
  type TurnStatus,
} from "./contracts";
import {
  runBackgroundSummary,
  runChatPipeline,
  shouldScheduleSummary,
  type PipelineStorePort,
} from "./pipeline";
import type { ChatSqlAdapter } from "./sqlStore";

const HISTORY_PAGE_SIZE = 30;
const EVENT_RETENTION_MS = 10 * 60_000;
const SUMMARY_DELAY_MS = 1_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const TERMINAL_STATUSES: ReadonlySet<TurnStatus> = new Set([
  "completed",
  "failed",
  "interrupted",
]);

export type ChatHistoryTurn = Omit<
  StoredChatTurn,
  "snapshot" | "intentQueue"
>;

export type ChatHistoryResponse = {
  data: ChatHistoryTurn[];
  nextCursor: number | null;
};

export interface DocumentChatStub {
  getHistory(before?: number): Promise<ChatHistoryResponse>;
  cancelActiveTurn(reason?: string): Promise<{
    cancelled: boolean;
    turnId: string | null;
  }>;
  destroy(): Promise<void>;
  fetch(request: Request): Promise<Response>;
}

export type DocumentChatEngineOptions = {
  sql: ChatSqlAdapter;
  setAlarm: (atMs: number) => Promise<void>;
  deleteAlarm: () => Promise<void>;
  waitUntil: (promise: Promise<unknown>) => void;
  createModel: () => LanguageModel;
  now?: () => number;
  keepaliveIntervalMs?: number;
};

type MetaRow = {
  summary: string;
  summarized_through: number;
  active_turn_id: string | null;
  updated_at: number;
};

type TurnRow = {
  sequence: number;
  id: string;
  status: TurnStatus;
  messages_json: string;
  snapshot_json: string | null;
  pending_tool_json: string | null;
  intent_queue_json: string | null;
  step_count: number;
  created_at: number;
  updated_at: number;
};

type RequestRow = {
  request_id: string;
  turn_id: string;
  payload_hash: string;
  created_at: number;
};

type EventRow = {
  turn_id: string;
  seq: number;
  event_type: string;
  payload_json: string;
  created_at: number;
};

type Subscriber = {
  send: (frame: string) => void;
  close: () => void;
};

type ActiveRun = {
  token: string;
  turnId: string;
  controller: AbortController;
  subscribers: Set<Subscriber>;
  nextSeq: number;
  finalized: boolean;
  cancelled: boolean;
  timeoutId: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
};

const encoder = new TextEncoder();

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

function isTerminalEvent(type: string): boolean {
  return type === "finish" || type === "error";
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

function decodeTitleHeader(request: Request): string {
  const raw = request.headers.get("X-Document-Title");
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function mapTurnRow(row: TurnRow): StoredChatTurn {
  return {
    id: row.id,
    sequence: Number(row.sequence),
    status: row.status,
    messages: safeJsonParse<ModelMessage[]>(row.messages_json, []),
    snapshot: safeJsonParse<Snapshot | null>(row.snapshot_json, null),
    pendingEdit: safeJsonParse<PendingTool | null>(row.pending_tool_json, null),
    intentQueue: safeJsonParse<QueuedIntent | null>(row.intent_queue_json, null),
    stepCount: Number(row.step_count),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

export class DocumentChatEngine {
  private readonly sql: ChatSqlAdapter;
  private readonly setAlarm: (atMs: number) => Promise<void>;
  private readonly deleteAlarm: () => Promise<void>;
  private readonly waitUntil: (promise: Promise<unknown>) => void;
  private readonly createModel: () => LanguageModel;
  private readonly now: () => number;
  private readonly keepaliveIntervalMs: number;

  private activeRun: ActiveRun | null = null;
  private destroyed = false;
  private summaryDueAt: number | null = null;
  private summarizing = false;

  constructor(options: DocumentChatEngineOptions) {
    this.sql = options.sql;
    this.setAlarm = options.setAlarm;
    this.deleteAlarm = options.deleteAlarm;
    this.waitUntil = options.waitUntil;
    this.createModel = options.createModel;
    this.now = options.now ?? (() => Date.now());
    this.keepaliveIntervalMs =
      options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;

    this.initializeAndRecover();
  }

  private initializeAndRecover(): void {
    const timestamp = this.now();
    let needsAlarm = false;

    this.sql.transactionSync(() => {
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS chat_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          summary TEXT NOT NULL DEFAULT '',
          summarized_through INTEGER NOT NULL DEFAULT 0,
          active_turn_id TEXT,
          updated_at INTEGER NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS chat_turns (
          sequence INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          messages_json TEXT NOT NULL,
          snapshot_json TEXT,
          pending_tool_json TEXT,
          intent_queue_json TEXT,
          step_count INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS chat_requests (
          request_id TEXT PRIMARY KEY,
          turn_id TEXT NOT NULL REFERENCES chat_turns(id) ON DELETE CASCADE,
          payload_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )
      `);
      this.sql.exec(`
        CREATE TABLE IF NOT EXISTS turn_events (
          turn_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (turn_id, seq)
        )
      `);
      this.sql.exec(
        `INSERT OR IGNORE INTO chat_meta (id, summary, summarized_through, active_turn_id, updated_at)
         VALUES (1, '', 0, NULL, ?)`,
        timestamp,
      );

      // 0-ms boot crash recovery: no in-memory runner exists yet on boot.
      const stuckRows = this.sql.exec<TurnRow>(
        `SELECT * FROM chat_turns WHERE status = 'running'`,
      );
      for (const row of stuckRows) {
        const turn = mapTurnRow(row);
        const messages: ModelMessage[] = [...turn.messages];
        if (turn.pendingEdit) {
          messages.push(
            toolMessage(
              turn.pendingEdit.toolCallId,
              "unknown",
              "Response interrupted before completion; use current document contents.",
              "kind" in turn.pendingEdit ? "inspectDocument" : "editDocument",
            ),
          );
        }
        messages.push({
          role: "assistant",
          content:
            "This response was interrupted before it finished. Send a new message to continue.",
        });
        this.sql.exec(
          `UPDATE chat_turns
           SET status = 'interrupted',
               messages_json = ?,
               snapshot_json = NULL,
               pending_tool_json = NULL,
               intent_queue_json = NULL,
               updated_at = ?
           WHERE id = ?`,
          JSON.stringify(messages),
          timestamp,
          turn.id,
        );
      }

      const meta = this.getMetaRow();
      if (meta.active_turn_id) {
        const active = this.getTurnById(meta.active_turn_id);
        if (!active || TERMINAL_STATUSES.has(active.status)) {
          this.sql.exec(
            `UPDATE chat_meta SET active_turn_id = NULL, updated_at = ? WHERE id = 1`,
            timestamp,
          );
        } else if (active.status === "awaiting_tools") {
          needsAlarm = true;
        }
      }

      if (!needsAlarm) {
        const eventRows = this.sql.exec<{ count: number }>(
          `SELECT COUNT(*) AS count FROM turn_events`,
        );
        if (Number(eventRows[0]?.count ?? 0) > 0) {
          needsAlarm = true;
        }
      }
    });

    if (needsAlarm) {
      this.waitUntil(this.syncAlarm().catch(() => {}));
    }
  }

  private getMetaRow(): MetaRow {
    const rows = this.sql.exec<MetaRow>(
      `SELECT summary, summarized_through, active_turn_id, updated_at FROM chat_meta WHERE id = 1`,
    );
    return (
      rows[0] ?? {
        summary: "",
        summarized_through: 0,
        active_turn_id: null,
        updated_at: this.now(),
      }
    );
  }

  private getMetaState(): ChatMetaState {
    const row = this.getMetaRow();
    return {
      summary: row.summary,
      summarizedThrough: Number(row.summarized_through),
      activeTurnId: row.active_turn_id,
    };
  }

  private getTurnById(turnId: string): StoredChatTurn | null {
    const rows = this.sql.exec<TurnRow>(
      `SELECT * FROM chat_turns WHERE id = ? LIMIT 1`,
      turnId,
    );
    return rows[0] ? mapTurnRow(rows[0]) : null;
  }

  private getMaxEventSeq(turnId: string): number {
    const rows = this.sql.exec<{ max_seq: number | null }>(
      `SELECT MAX(seq) AS max_seq FROM turn_events WHERE turn_id = ?`,
      turnId,
    );
    return Number(rows[0]?.max_seq ?? 0);
  }

  private getLastTurnEventSeq(turnId: string): number {
    const rows = this.sql.exec<{ seq: number }>(
      `SELECT seq FROM turn_events WHERE turn_id = ? AND event_type = 'turn' ORDER BY seq DESC LIMIT 1`,
      turnId,
    );
    return rows[0] ? Number(rows[0].seq) : 1;
  }

  private recordAndBroadcast(run: ActiveRun, event: ChatEvent): void {
    if (this.destroyed || run.finalized) return;
    const seq = ++run.nextSeq;
    const payload = { ...event, seq };
    const payloadJson = JSON.stringify(payload);
    this.sql.exec(
      `INSERT INTO turn_events (turn_id, seq, event_type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      run.turnId,
      seq,
      event.type,
      payloadJson,
      this.now(),
    );
    const frame = `id: ${seq}\nevent: ${event.type}\ndata: ${payloadJson}\n\n`;
    for (const subscriber of run.subscribers) {
      subscriber.send(frame);
    }
    if (isTerminalEvent(event.type)) {
      this.closeSubscribers(run);
    }
  }

  private closeSubscribers(run: ActiveRun): void {
    for (const subscriber of run.subscribers) {
      subscriber.close();
    }
    run.subscribers.clear();
  }

  private expireOverduePendingLocked(timestamp: number): boolean {
    const meta = this.getMetaRow();
    if (!meta.active_turn_id) return false;
    const active = this.getTurnById(meta.active_turn_id);
    if (!active || active.status !== "awaiting_tools" || !active.pendingEdit) {
      return false;
    }
    if (Date.parse(active.pendingEdit.expiresAt) > timestamp) {
      return false;
    }
    const messages: ModelMessage[] = [
      ...active.messages,
      toolMessage(
        active.pendingEdit.toolCallId,
        "unknown",
        "Tool result expired; use current document contents.",
        "kind" in active.pendingEdit ? "inspectDocument" : "editDocument",
      ),
      {
        role: "assistant",
        content:
          "The pending request expired before receiving a result. Send a new message to continue.",
      },
    ];
    this.sql.exec(
      `UPDATE chat_turns
       SET status = 'interrupted',
           messages_json = ?,
           snapshot_json = NULL,
           pending_tool_json = NULL,
           intent_queue_json = NULL,
           updated_at = ?
       WHERE id = ?`,
      JSON.stringify(messages),
      timestamp,
      active.id,
    );
    this.sql.exec(
      `UPDATE chat_meta SET active_turn_id = NULL, updated_at = ? WHERE id = 1`,
      timestamp,
    );
    return true;
  }

  private buildStorePort(run: ActiveRun): PipelineStorePort {
    return {
      loadContextTurns: (
        summarizedThrough: number,
        beforeSequence: number,
      ): StoredChatTurn[] => {
        const rows = this.sql.exec<TurnRow>(
          `SELECT * FROM chat_turns
           WHERE sequence > ? AND sequence < ?
           ORDER BY sequence ASC`,
          summarizedThrough,
          beforeSequence,
        );
        return rows.map((row) => ({
          ...mapTurnRow(row),
          snapshot: null,
          intentQueue: null,
        }));
      },
      finishTurn: (params) => {
        if (this.destroyed || run.cancelled || run.finalized) return;
        const timestamp = this.now();
        this.sql.transactionSync(() => {
          const shouldClearSnapshot =
            params.clearSnapshot || TERMINAL_STATUSES.has(params.status);
          const intentQueueJson =
            TERMINAL_STATUSES.has(params.status) || !params.intentQueue
              ? null
              : JSON.stringify(params.intentQueue);
          this.sql.exec(
            `UPDATE chat_turns
             SET status = ?,
                 messages_json = ?,
                 snapshot_json = CASE WHEN ? THEN NULL ELSE snapshot_json END,
                 pending_tool_json = ?,
                 intent_queue_json = ?,
                 step_count = step_count + ?,
                 updated_at = ?
             WHERE id = ?`,
            params.status,
            JSON.stringify(params.messages),
            shouldClearSnapshot ? 1 : 0,
            params.pendingEdit ? JSON.stringify(params.pendingEdit) : null,
            intentQueueJson,
            params.incrementStep ? 1 : 0,
            timestamp,
            params.turnId,
          );
          this.sql.exec(
            `UPDATE chat_meta
             SET active_turn_id = ?,
                 updated_at = ?
             WHERE id = 1`,
            params.status === "awaiting_tools" ? params.turnId : null,
            timestamp,
          );
        });
        if (params.status === "completed") {
          this.maybeScheduleSummaryAlarm(timestamp);
        }
      },
    };
  }

  private maybeScheduleSummaryAlarm(timestamp: number): void {
    const meta = this.getMetaState();
    const rows = this.sql.exec<TurnRow>(
      `SELECT * FROM chat_turns
       WHERE sequence > ? AND status IN ('completed', 'failed', 'interrupted')
       ORDER BY sequence ASC`,
      meta.summarizedThrough,
    );
    if (shouldScheduleSummary(rows.map(mapTurnRow))) {
      this.summaryDueAt = timestamp + SUMMARY_DELAY_MS;
    }
  }

  private startRun(options: {
    turn: StoredChatTurn;
    snapshot: Snapshot;
    title: string;
    acknowledgement: "applied" | "rejected" | "conflict" | "failed" | null;
    startAfterSeq: number;
  }): ActiveRun {
    const controller = new AbortController();
    const token = crypto.randomUUID();
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const run: ActiveRun = {
      token,
      turnId: options.turn.id,
      controller,
      subscribers: new Set(),
      nextSeq: options.startAfterSeq,
      finalized: false,
      cancelled: false,
      timeoutId: null,
      done,
    };

    run.timeoutId = setTimeout(() => {
      if (!run.finalized) {
        controller.abort(new Error("Generation timed out."));
      }
    }, GENERATION_TIMEOUT_MS);

    this.activeRun = run;

    const execution = (async () => {
      try {
        const model = this.createModel();
        const store = this.buildStorePort(run);
        const meta = this.getMetaState();
        await runChatPipeline({
          model,
          store,
          meta,
          turn: options.turn,
          snapshot: options.snapshot,
          title: options.title,
          acknowledgement: options.acknowledgement,
          signal: controller.signal,
          now: this.now,
          emit: (event) => {
            this.recordAndBroadcast(run, event);
          },
        });
        if (!this.destroyed && !run.cancelled && !run.finalized) {
          const current = this.getTurnById(run.turnId);
          if (current && current.status === "running") {
            this.finalizeInterruptedTurn(
              run,
              controller.signal.aborted
                ? "Response timed out or was cancelled."
                : "The response ended before finishing. Send a new message to continue.",
              "interrupted",
            );
          }
        }
      } catch (error) {
        if (!this.destroyed && !run.cancelled && !run.finalized) {
          const message =
            error instanceof ChatError
              ? error.message
              : controller.signal.aborted
                ? "Response cancelled."
                : "The response could not finish. Refresh chat before retrying; pending edits will not be replayed.";
          this.finalizeInterruptedTurn(
            run,
            message,
            controller.signal.aborted ? "interrupted" : "failed",
          );
          console.warn(
            JSON.stringify({
              event: "document_chat_engine_failed",
              turnId: run.turnId,
              errorName: error instanceof Error ? error.name : typeof error,
            }),
          );
        }
      } finally {
        if (run.timeoutId !== null) {
          clearTimeout(run.timeoutId);
          run.timeoutId = null;
        }
        run.finalized = true;
        this.closeSubscribers(run);
        if (this.activeRun?.token === run.token) {
          this.activeRun = null;
        }
        if (!this.destroyed) {
          await this.syncAlarm().catch(() => {});
        }
        resolveDone();
      }
    })();

    this.waitUntil(execution);
    return run;
  }

  private finalizeInterruptedTurn(
    run: ActiveRun,
    message: string,
    status: "interrupted" | "failed",
  ): void {
    const timestamp = this.now();
    this.sql.transactionSync(() => {
      const current = this.getTurnById(run.turnId);
      if (current && !TERMINAL_STATUSES.has(current.status)) {
        const messages: ModelMessage[] = [...current.messages];
        if (current.pendingEdit) {
          messages.push(
            toolMessage(
              current.pendingEdit.toolCallId,
              status === "interrupted" ? "rejected" : "unknown",
              message,
              "kind" in current.pendingEdit
                ? "inspectDocument"
                : "editDocument",
            ),
          );
        }
        messages.push({ role: "assistant", content: message });
        this.sql.exec(
          `UPDATE chat_turns
           SET status = ?,
               messages_json = ?,
               snapshot_json = NULL,
               pending_tool_json = NULL,
               intent_queue_json = NULL,
               updated_at = ?
           WHERE id = ?`,
          status,
          JSON.stringify(messages),
          timestamp,
          current.id,
        );
      }
      this.sql.exec(
        `UPDATE chat_meta SET active_turn_id = NULL, updated_at = ? WHERE id = 1 AND active_turn_id = ?`,
        timestamp,
        run.turnId,
      );
    });
    this.recordAndBroadcast(run, {
      type: "error",
      turnId: run.turnId,
      message,
    });
  }

  private createSseResponse(turnId: string, afterSeq: number): Response {
    const run = this.activeRun?.turnId === turnId ? this.activeRun : null;
    let cleanup: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        let lastSentAt = this.now();
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

        const safeClose = () => {
          if (closed) return;
          closed = true;
          if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          if (subscriber && run) {
            run.subscribers.delete(subscriber);
          }
          try {
            controller.close();
          } catch {
            // Stream already closed or cancelled.
          }
        };

        const safeEnqueue = (frame: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(frame));
            lastSentAt = this.now();
          } catch {
            safeClose();
          }
        };

        const subscriber: Subscriber = {
          send: safeEnqueue,
          close: safeClose,
        };

        cleanup = safeClose;

        // Replay persisted events strictly after afterSeq.
        const rows = this.sql.exec<EventRow>(
          `SELECT turn_id, seq, event_type, payload_json, created_at
           FROM turn_events
           WHERE turn_id = ? AND seq > ?
           ORDER BY seq ASC`,
          turnId,
          afterSeq,
        );
        let sawTerminal = false;
        let replayedSeq = afterSeq;
        for (const row of rows) {
          replayedSeq = Number(row.seq);
          safeEnqueue(
            `id: ${replayedSeq}\nevent: ${row.event_type}\ndata: ${row.payload_json}\n\n`,
          );
          if (isTerminalEvent(row.event_type)) {
            sawTerminal = true;
          }
        }

        // Attach to live subscriber only if this turn is actively running.
        if (
          run &&
          !run.finalized &&
          (!sawTerminal || run.nextSeq > replayedSeq)
        ) {
          run.subscribers.add(subscriber);
          keepaliveTimer = setInterval(() => {
            if (closed || run.finalized) {
              safeClose();
              return;
            }
            if (this.now() - lastSentAt >= this.keepaliveIntervalMs) {
              safeEnqueue(": keepalive\n\n");
            }
          }, Math.min(this.keepaliveIntervalMs, 3_000));
        } else {
          safeClose();
        }
      },
      cancel: () => {
        // Client disconnect removes only this subscriber; LLM execution continues.
        cleanup?.();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "private, no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "Content-Encoding": "Identity",
      },
    });
  }

  private validateInspectionSubmission(
    input: InspectionResult,
    active: StoredChatTurn,
  ): void {
    if (
      !active.pendingEdit ||
      !("kind" in active.pendingEdit) ||
      !active.snapshot
    ) {
      throw new ChatError(
        409,
        "The tool result does not match the pending request.",
      );
    }
    if (input.status !== "ok") return;
    const request = active.pendingEdit.request;
    if (
      input.snapshot.revision !== active.snapshot.revision ||
      input.result?.type !== request.type ||
      (input.result.type === "findText" &&
        request.type === "findText" &&
        (input.result.query !== request.query ||
          input.result.offset !== (request.offset ?? 0))) ||
      (input.result.type === "inspectTable" &&
        request.type === "inspectTable" &&
        input.result.tableId !== request.tableId)
    ) {
      throw new ChatError(
        409,
        "Inspection result does not match the current request.",
      );
    }
    if (input.result.type === "findText") {
      for (const match of input.result.matches) {
        const paragraph = active.snapshot.paragraphs.find(
          (p) => p.id === match.paragraphId,
        );
        const actual = paragraph?.text.slice(match.start, match.end);
        const matchesQuery =
          request.type === "findText" &&
          (request.matchCase
            ? actual === request.query
            : actual?.toLocaleLowerCase() ===
              request.query.toLocaleLowerCase());
        if (!actual || !matchesQuery) {
          throw new ChatError(
            409,
            "Inspection match does not match the document.",
          );
        }
      }
    }
  }

  private async handleStart(request: Request): Promise<Response> {
    const raw = await request.json().catch(() => null);
    const parsed = chatInputSchema.safeParse(raw);
    if (!parsed.success) {
      return jsonResponse(
        {
          message: "Invalid chat request.",
          issues: parsed.error.issues.map((i) => ({
            path: i.path,
            message: i.message,
          })),
        },
        400,
      );
    }
    const input: ChatInput = parsed.data;
    const title = decodeTitleHeader(request);
    const hash = await sha256Hex(JSON.stringify(input));
    const wantsSse =
      request.headers.get("Accept")?.includes("text/event-stream") ?? true;

    const existing = this.sql.exec<RequestRow>(
      `SELECT request_id, turn_id, payload_hash, created_at FROM chat_requests WHERE request_id = ? LIMIT 1`,
      input.requestId,
    )[0];
    if (existing) {
      if (existing.payload_hash !== hash) {
        return jsonResponse(
          { message: "Request ID was already used for different content." },
          409,
        );
      }
      const turn = this.getTurnById(existing.turn_id);
      if (wantsSse && turn) {
        return this.createSseResponse(turn.id, 0);
      }
      return jsonResponse({
        duplicate: true,
        turnId: existing.turn_id,
        status: turn?.status ?? "interrupted",
      });
    }

    const timestamp = this.now();
    let createdTurn: StoredChatTurn;
    try {
      createdTurn = this.sql.transactionSync(() => {
        if (this.activeRun) {
          throw new ChatError(
            409,
            "A response is already running for this document.",
          );
        }
        this.expireOverduePendingLocked(timestamp);
        const meta = this.getMetaRow();
        if (meta.active_turn_id) {
          const active = this.getTurnById(meta.active_turn_id);
          if (active?.status === "running") {
            throw new ChatError(
              409,
              "A response is already running for this document.",
            );
          }
          if (
            active?.status === "awaiting_tools" &&
            active.pendingEdit &&
            Date.parse(active.pendingEdit.expiresAt) > timestamp
          ) {
            throw new ChatError(
              409,
              `Complete the pending ${"kind" in active.pendingEdit ? "inspection" : "edit"} before sending another message.`,
            );
          }
        }

        const turnId = crypto.randomUUID();
        const messages: ModelMessage[] = [
          { role: "user", content: input.message },
        ];
        this.sql.exec(
          `INSERT INTO chat_turns (id, status, messages_json, snapshot_json, pending_tool_json, intent_queue_json, step_count, created_at, updated_at)
           VALUES (?, 'running', ?, ?, NULL, NULL, 0, ?, ?)`,
          turnId,
          JSON.stringify(messages),
          JSON.stringify(input.snapshot),
          timestamp,
          timestamp,
        );
        this.sql.exec(
          `INSERT INTO chat_requests (request_id, turn_id, payload_hash, created_at)
           VALUES (?, ?, ?, ?)`,
          input.requestId,
          turnId,
          hash,
          timestamp,
        );
        this.sql.exec(
          `UPDATE chat_meta SET active_turn_id = ?, updated_at = ? WHERE id = 1`,
          turnId,
          timestamp,
        );
        const row = this.sql.exec<TurnRow>(
          `SELECT * FROM chat_turns WHERE id = ? LIMIT 1`,
          turnId,
        )[0];
        return mapTurnRow(row);
      });
    } catch (error) {
      if (error instanceof ChatError) {
        return jsonResponse({ message: error.message }, error.status);
      }
      throw error;
    }

    this.startRun({
      turn: createdTurn,
      snapshot: input.snapshot,
      title,
      acknowledgement: null,
      startAfterSeq: 0,
    });
    return this.createSseResponse(createdTurn.id, 0);
  }

  private async handleToolResults(request: Request): Promise<Response> {
    const raw = await request.json().catch(() => null);
    const parsed = chatToolResultSchema.safeParse(raw);
    if (!parsed.success) {
      return jsonResponse(
        {
          message: "Invalid chat request.",
          issues: parsed.error.issues.map((i) => ({
            path: i.path,
            message: i.message,
          })),
        },
        400,
      );
    }
    const input: ToolResult | InspectionResult = parsed.data;
    const title = decodeTitleHeader(request);
    const hash = await sha256Hex(JSON.stringify(input));
    const wantsSse =
      request.headers.get("Accept")?.includes("text/event-stream") ?? true;

    const existing = this.sql.exec<RequestRow>(
      `SELECT request_id, turn_id, payload_hash, created_at FROM chat_requests WHERE request_id = ? LIMIT 1`,
      input.requestId,
    )[0];
    if (existing) {
      if (existing.payload_hash !== hash) {
        return jsonResponse(
          { message: "Request ID was already used for different content." },
          409,
        );
      }
      const turn = this.getTurnById(existing.turn_id);
      if (wantsSse && turn) {
        const lastTurnSeq = this.getLastTurnEventSeq(turn.id);
        return this.createSseResponse(turn.id, Math.max(0, lastTurnSeq - 1));
      }
      return jsonResponse({
        duplicate: true,
        turnId: existing.turn_id,
        status: turn?.status ?? "interrupted",
      });
    }

    const timestamp = this.now();
    let updatedTurn: StoredChatTurn;
    try {
      updatedTurn = this.sql.transactionSync(() => {
        if (this.activeRun) {
          throw new ChatError(
            409,
            "A response is already running for this document.",
          );
        }
        const meta = this.getMetaRow();
        const active = meta.active_turn_id
          ? this.getTurnById(meta.active_turn_id)
          : null;
        if (
          !active ||
          active.id !== input.turnId ||
          active.status !== "awaiting_tools" ||
          !active.pendingEdit ||
          active.pendingEdit.toolCallId !== input.toolCallId ||
          Date.parse(active.pendingEdit.expiresAt) <= timestamp
        ) {
          throw new ChatError(
            409,
            "This tool call is no longer awaiting a result. Refresh the document context.",
          );
        }
        const pendingInspection = "kind" in active.pendingEdit;
        if (pendingInspection !== ("kind" in input)) {
          throw new ChatError(
            409,
            "The tool result does not match the pending request.",
          );
        }
        if (active.stepCount > MAX_EDIT_STEPS) {
          throw new ChatError(
            409,
            "This turn has reached its editing step limit.",
          );
        }
        if ("kind" in input) {
          this.validateInspectionSubmission(input, active);
        } else if (
          input.status === "applied" &&
          !("kind" in active.pendingEdit) &&
          active.snapshot
        ) {
          validateAppliedResult(
            active.pendingEdit,
            active.snapshot,
            input.snapshot,
          );
        }
        const messages: ModelMessage[] = [
          ...active.messages,
          toolMessage(
            input.toolCallId,
            input.status,
            input.message,
            "kind" in input ? "inspectDocument" : "editDocument",
            "kind" in input ? input.result : undefined,
          ),
        ];
        this.sql.exec(
          `UPDATE chat_turns
           SET status = 'running',
               messages_json = ?,
               snapshot_json = ?,
               pending_tool_json = NULL,
               updated_at = ?
           WHERE id = ?`,
          JSON.stringify(messages),
          JSON.stringify(input.snapshot),
          timestamp,
          active.id,
        );
        this.sql.exec(
          `INSERT INTO chat_requests (request_id, turn_id, payload_hash, created_at)
           VALUES (?, ?, ?, ?)`,
          input.requestId,
          active.id,
          hash,
          timestamp,
        );
        this.sql.exec(
          `UPDATE chat_meta SET active_turn_id = ?, updated_at = ? WHERE id = 1`,
          active.id,
          timestamp,
        );
        const row = this.sql.exec<TurnRow>(
          `SELECT * FROM chat_turns WHERE id = ? LIMIT 1`,
          active.id,
        )[0];
        return mapTurnRow(row);
      });
    } catch (error) {
      if (error instanceof ChatError) {
        return jsonResponse({ message: error.message }, error.status);
      }
      throw error;
    }

    const startAfterSeq = this.getMaxEventSeq(updatedTurn.id);
    const acknowledgement = !("kind" in input) ? input.status : null;
    this.startRun({
      turn: updatedTurn,
      snapshot: input.snapshot,
      title,
      acknowledgement,
      startAfterSeq,
    });
    return this.createSseResponse(updatedTurn.id, startAfterSeq);
  }

  private handleStreamResume(url: URL): Response {
    const turnId = url.searchParams.get("turnId");
    const afterSeqParam = url.searchParams.get("afterSeq") ?? "0";
    if (!turnId) {
      return jsonResponse({ message: "Missing turn ID." }, 400);
    }
    const afterSeq = Number(afterSeqParam);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      return jsonResponse({ message: "Invalid stream cursor." }, 400);
    }
    const turn = this.getTurnById(turnId);
    if (!turn) {
      return jsonResponse({ message: "Turn not found." }, 404);
    }
    return this.createSseResponse(turnId, afterSeq);
  }

  async getHistory(before?: number): Promise<ChatHistoryResponse> {
    if (this.destroyed) {
      return { data: [], nextCursor: null };
    }
    const now = this.now();
    const rows =
      before === undefined
        ? this.sql.exec<TurnRow>(
            `SELECT * FROM chat_turns ORDER BY sequence DESC LIMIT ?`,
            HISTORY_PAGE_SIZE,
          )
        : this.sql.exec<TurnRow>(
            `SELECT * FROM chat_turns WHERE sequence < ? ORDER BY sequence DESC LIMIT ?`,
            before,
            HISTORY_PAGE_SIZE,
          );
    const data: ChatHistoryTurn[] = rows.map((row) => {
      const turn = mapTurnRow(row);
      const pendingUnexpired =
        turn.pendingEdit && Date.parse(turn.pendingEdit.expiresAt) > now
          ? turn.pendingEdit
          : null;
      const status: TurnStatus =
        turn.status === "running" && this.activeRun?.turnId !== turn.id
          ? "interrupted"
          : turn.status === "awaiting_tools" && !pendingUnexpired
            ? "interrupted"
            : turn.status;
      return {
        id: turn.id,
        sequence: turn.sequence,
        status,
        messages: turn.messages,
        pendingEdit: pendingUnexpired,
        stepCount: turn.stepCount,
        createdAt: turn.createdAt,
        updatedAt: turn.updatedAt,
      };
    });
    return {
      data,
      nextCursor:
        data.length === HISTORY_PAGE_SIZE
          ? data[data.length - 1].sequence
          : null,
    };
  }

  async handleStreamRequest(request: Request): Promise<Response> {
    if (this.destroyed) {
      return jsonResponse({ message: "Document not found." }, 404);
    }
    const url = new URL(request.url);
    if (request.method === "POST" && url.pathname === "/start") {
      return this.handleStart(request);
    }
    if (request.method === "POST" && url.pathname === "/tool-results") {
      return this.handleToolResults(request);
    }
    if (request.method === "GET" && url.pathname === "/stream") {
      return this.handleStreamResume(url);
    }
    return jsonResponse({ message: "Not found." }, 404);
  }

  async cancelActiveTurn(
    reason = "Cancelled by user.",
  ): Promise<{ cancelled: boolean; turnId: string | null }> {
    if (this.destroyed) {
      return { cancelled: false, turnId: null };
    }
    const timestamp = this.now();

    if (this.activeRun) {
      const run = this.activeRun;
      if (!run.cancelled && !run.finalized) {
        run.cancelled = true;
        this.finalizeInterruptedTurn(run, reason, "interrupted");
        run.finalized = true;
        if (run.timeoutId !== null) {
          clearTimeout(run.timeoutId);
          run.timeoutId = null;
        }
        run.controller.abort(new Error(reason));
        this.activeRun = null;
        this.waitUntil(this.syncAlarm().catch(() => {}));
        return { cancelled: true, turnId: run.turnId };
      }
      return { cancelled: false, turnId: run.turnId };
    }

    const cancelledTurnId = this.sql.transactionSync(() => {
      const meta = this.getMetaRow();
      if (!meta.active_turn_id) return null;
      const active = this.getTurnById(meta.active_turn_id);
      if (
        !active ||
        (active.status !== "awaiting_tools" && active.status !== "running")
      ) {
        this.sql.exec(
          `UPDATE chat_meta SET active_turn_id = NULL, updated_at = ? WHERE id = 1`,
          timestamp,
        );
        return null;
      }
      const messages: ModelMessage[] = [...active.messages];
      if (active.pendingEdit) {
        messages.push(
          toolMessage(
            active.pendingEdit.toolCallId,
            "rejected",
            reason,
            "kind" in active.pendingEdit ? "inspectDocument" : "editDocument",
          ),
        );
      }
      messages.push({ role: "assistant", content: reason });
      this.sql.exec(
        `UPDATE chat_turns
         SET status = 'interrupted',
             messages_json = ?,
             snapshot_json = NULL,
             pending_tool_json = NULL,
             intent_queue_json = NULL,
             updated_at = ?
         WHERE id = ?`,
        JSON.stringify(messages),
        timestamp,
        active.id,
      );
      this.sql.exec(
        `UPDATE chat_meta SET active_turn_id = NULL, updated_at = ? WHERE id = 1`,
        timestamp,
      );
      return active.id;
    });

    if (cancelledTurnId) {
      this.waitUntil(this.syncAlarm().catch(() => {}));
      return { cancelled: true, turnId: cancelledTurnId };
    }
    return { cancelled: false, turnId: null };
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.summaryDueAt = null;
    if (this.activeRun) {
      const run = this.activeRun;
      run.cancelled = true;
      run.finalized = true;
      if (run.timeoutId !== null) {
        clearTimeout(run.timeoutId);
        run.timeoutId = null;
      }
      run.controller.abort(new Error("Document deleted."));
      this.closeSubscribers(run);
      this.activeRun = null;
    }
    await this.deleteAlarm().catch(() => {});
    await this.sql.deleteAll();
  }

  private async syncAlarm(): Promise<void> {
    if (this.destroyed) return;
    const candidates: number[] = [];

    const meta = this.getMetaRow();
    if (meta.active_turn_id) {
      const active = this.getTurnById(meta.active_turn_id);
      if (active?.status === "awaiting_tools" && active.pendingEdit) {
        candidates.push(Date.parse(active.pendingEdit.expiresAt));
      }
    }

    if (this.summaryDueAt !== null) {
      candidates.push(this.summaryDueAt);
    }

    const eventPruneRows = this.sql.exec<{ min_updated: number | null }>(
      `SELECT MIN(t.updated_at) AS min_updated
       FROM chat_turns t
       INNER JOIN turn_events e ON e.turn_id = t.id
       WHERE t.status IN ('completed', 'failed', 'interrupted')`,
    );
    const oldestTerminal = eventPruneRows[0]?.min_updated;
    if (oldestTerminal !== null && oldestTerminal !== undefined) {
      candidates.push(Number(oldestTerminal) + EVENT_RETENTION_MS);
    }

    if (!candidates.length) {
      await this.deleteAlarm();
      return;
    }
    const nextAt = Math.max(this.now(), Math.min(...candidates));
    await this.setAlarm(nextAt);
  }

  async onAlarm(): Promise<void> {
    if (this.destroyed) return;
    const timestamp = this.now();

    // 1. Expire any awaiting_tools turn past expiresAt.
    this.sql.transactionSync(() => {
      this.expireOverduePendingLocked(timestamp);

      // 2. Prune turn_events for terminal turns older than retention window.
      this.sql.exec(
        `DELETE FROM turn_events
         WHERE turn_id IN (
           SELECT id FROM chat_turns
           WHERE status IN ('completed', 'failed', 'interrupted')
             AND updated_at <= ?
         )`,
        timestamp - EVENT_RETENTION_MS,
      );
    });

    // 3. Run background summarization off the user TTFT path when due.
    const summaryReady =
      this.summaryDueAt !== null && timestamp >= this.summaryDueAt;
    if (summaryReady && !this.summarizing && !this.activeRun) {
      this.summarizing = true;
      this.summaryDueAt = null;
      try {
        const meta = this.getMetaState();
        const rows = this.sql.exec<TurnRow>(
          `SELECT * FROM chat_turns
           WHERE sequence > ? AND status IN ('completed', 'failed', 'interrupted')
           ORDER BY sequence ASC`,
          meta.summarizedThrough,
        );
        const completedTurns = rows.map((row) => ({
          ...mapTurnRow(row),
          snapshot: null,
          intentQueue: null,
        }));
        if (shouldScheduleSummary(completedTurns)) {
          const result = await runBackgroundSummary({
            model: this.createModel(),
            previousSummary: meta.summary,
            turns: completedTurns,
          });
          if (result && !this.destroyed) {
            this.sql.exec(
              `UPDATE chat_meta
               SET summary = ?, summarized_through = ?, updated_at = ?
               WHERE id = 1 AND summarized_through = ?`,
              result.summary,
              result.summarizedThrough,
              this.now(),
              meta.summarizedThrough,
            );
          }
        }
      } catch (error) {
        console.warn(
          JSON.stringify({
            event: "document_chat_summary_failed",
            errorName: error instanceof Error ? error.name : typeof error,
          }),
        );
      } finally {
        this.summarizing = false;
      }
    }

    // 4. Re-schedule next earliest deadline if any remains.
    await this.syncAlarm();
  }
}
