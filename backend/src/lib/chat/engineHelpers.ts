import type { LanguageModel, ModelMessage } from "ai";
import type {
  PendingTool,
  QueuedIntent,
  Snapshot,
  StoredChatTurn,
  TurnStatus,
} from "./contracts";
import type { ChatSqlAdapter } from "./sqlStore";

export const HISTORY_PAGE_SIZE = 30;
export const EVENT_RETENTION_MS = 10 * 60_000;
export const SUMMARY_DELAY_MS = 1_000;
export const DEFAULT_KEEPALIVE_MS = 15_000;
export const TERMINAL_STATUSES: ReadonlySet<TurnStatus> = new Set([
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

export type MetaRow = {
  summary: string;
  summarized_through: number;
  active_turn_id: string | null;
  updated_at: number;
};

export type TurnRow = {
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

export type RequestRow = {
  request_id: string;
  turn_id: string;
  payload_hash: string;
  created_at: number;
};

export type EventRow = {
  turn_id: string;
  seq: number;
  event_type: string;
  payload_json: string;
  created_at: number;
};

export type Subscriber = {
  send: (frame: string) => void;
  close: () => void;
};

export type ActiveRun = {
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

export const encoder = new TextEncoder();

export function safeJsonParse<T>(
  raw: string | null | undefined,
  fallback: T,
): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "private, no-store",
    },
  });
}

export function isTerminalEvent(type: string): boolean {
  return type === "finish" || type === "error";
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

export function decodeTitleHeader(request: Request): string {
  const raw = request.headers.get("X-Document-Title");
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function mapTurnRow(row: TurnRow): StoredChatTurn {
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
