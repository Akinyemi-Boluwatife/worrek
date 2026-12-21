import type { ChatSnapshot, InspectionOutcome, PendingChatEdit, PendingChatInspection } from "./chatEditor";

export type ChatEvent =
  | { type: "turn"; turnId: string; seq?: number }
  | { type: "text_delta"; text: string; seq?: number }
  | { type: "text_reset"; turnId: string; seq?: number }
  | { type: "edit_request"; turnId: string; edit: PendingChatEdit; seq?: number }
  | { type: "inspection_request"; turnId: string; inspection: PendingChatInspection; seq?: number }
  | { type: "finish"; turnId: string; status: "completed" | "awaiting_tools"; seq?: number }
  | { type: "error"; turnId: string; message: string; seq?: number };

export type StoredTurn = {
  id: string;
  sequence: number;
  status: string;
  messages: Array<{
    role: string;
    content:
      | string
      | Array<{
          type: string;
          text?: string;
          toolName?: string;
          input?: { operations?: Array<{ type?: string }> };
          output?: { value?: { status?: string } };
        }>;
  }>;
  pendingEdit: PendingChatEdit | PendingChatInspection | null;
};

const endpoint = (documentId: string) => `/api/documents/${encodeURIComponent(documentId)}/chat`;
const RECONNECT_DELAYS_MS = [300, 800, 1500];
const FRAME_BOUNDARY = /\r?\n\r?\n/;

class StreamEventError extends Error {}

async function errorMessage(response: Response) {
  const body = (await response.json().catch(() => null)) as { message?: string } | null;
  return body?.message ?? `Chat request failed (${response.status}).`;
}

function sleep(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function parseFrame(frame: string): { idSeq: number | null; eventName: string | null; data: string } {
  const lines = frame.split(/\r?\n/);
  let idSeq: number | null = null;
  let eventName: string | null = null;
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith("id:")) {
      const raw = line.slice(3).trim();
      const parsed = Number(raw);
      if (raw !== "" && Number.isInteger(parsed) && parsed >= 0) idSeq = parsed;
    } else if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  return { idSeq, eventName, data: dataLines.join("\n") };
}

export async function getChatHistory(documentId: string, before?: number) {
  const url = new URL(endpoint(documentId), window.location.origin);
  if (before) url.searchParams.set("before", String(before));
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(await errorMessage(response));
  return (await response.json()) as { data: StoredTurn[]; nextCursor: number | null };
}

export async function cancelChat(documentId: string, turnId?: string): Promise<void> {
  const response = await fetch(`${endpoint(documentId)}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(turnId ? { turnId } : {}),
    cache: "no-store",
  });
  if (!response.ok) throw new Error(await errorMessage(response));
}

export async function streamChat(
  documentId: string,
  path: "" | "/tool-results",
  body: Record<string, unknown>,
  signal: AbortSignal,
  onEvent: (event: ChatEvent) => void,
) {
  const initialResponse = await fetch(`${endpoint(documentId)}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal,
  });
  if (!initialResponse.ok) throw new Error(await errorMessage(initialResponse));
  if (!initialResponse.headers.get("content-type")?.includes("text/event-stream")) {
    const duplicate = (await initialResponse.json()) as { duplicate?: boolean };
    if (duplicate.duplicate) throw new Error("This request was already received. Chat history has been refreshed.");
    throw new Error("The chat service returned an unexpected response.");
  }
  if (!initialResponse.body) throw new Error("The chat response was empty.");

  let lastSeq = -1;
  let currentTurnId: string | null = null;
  let finished = false;

  function handleFrame(frame: string) {
    const { idSeq, eventName, data } = parseFrame(frame);
    if (!data) return;
    let event: ChatEvent;
    try {
      event = JSON.parse(data) as ChatEvent;
    } catch {
      if (eventName === "error" && data.trim()) throw new StreamEventError(data.trim().slice(0, 500));
      throw new StreamEventError("The chat service returned an invalid stream event.");
    }
    if (!event || typeof event !== "object" || typeof event.type !== "string") {
      throw new StreamEventError("The chat service returned an invalid stream event.");
    }
    const seq = typeof event.seq === "number" && Number.isInteger(event.seq) && event.seq >= 0 ? event.seq : idSeq;
    if (seq !== null && seq <= lastSeq) return;
    if (seq !== null) lastSeq = seq;
    if ("turnId" in event && typeof event.turnId === "string" && event.turnId) {
      currentTurnId = event.turnId;
    }
    if (event.type === "error") throw new StreamEventError(event.message);
    if (event.type === "finish") finished = true;
    onEvent(event);
  }

  async function consumeStream(response: Response) {
    if (!response.body) throw new Error("The chat response was empty.");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        while (true) {
          const boundary = FRAME_BOUNDARY.exec(buffer);
          if (!boundary) break;
          const frame = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          handleFrame(frame);
        }
      }
      buffer += decoder.decode();
      while (true) {
        const boundary = FRAME_BOUNDARY.exec(buffer);
        if (!boundary) break;
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        handleFrame(frame);
      }
      if (buffer.trim()) handleFrame(buffer);
    } finally {
      reader.releaseLock();
    }
  }

  try {
    await consumeStream(initialResponse);
  } catch (cause) {
    if (cause instanceof StreamEventError || signal.aborted || !currentTurnId) throw cause;
  }

  let attempt = 0;
  while (!finished && !signal.aborted && currentTurnId && attempt < RECONNECT_DELAYS_MS.length) {
    const delay = RECONNECT_DELAYS_MS[attempt]!;
    attempt += 1;
    await sleep(delay, signal);
    let reconnectResponse: Response;
    try {
      const afterSeq = Math.max(0, lastSeq);
      const url = `${endpoint(documentId)}/stream?turnId=${encodeURIComponent(currentTurnId)}&afterSeq=${afterSeq}`;
      reconnectResponse = await fetch(url, {
        headers: { Accept: "text/event-stream" },
        cache: "no-store",
        signal,
      });
    } catch (cause) {
      if (signal.aborted) throw cause;
      continue;
    }
    if (!reconnectResponse.ok) {
      if (reconnectResponse.status >= 400 && reconnectResponse.status < 500) break;
      continue;
    }
    if (!reconnectResponse.headers.get("content-type")?.includes("text/event-stream")) break;
    try {
      await consumeStream(reconnectResponse);
    } catch (cause) {
      if (cause instanceof StreamEventError || signal.aborted) throw cause;
    }
  }

  if (!finished) {
    if (signal.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
    throw new Error("The response stopped early. Chat history has been refreshed.");
  }
}

export function formatAssistantText(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?=[^\w*]|$)/g, "$1$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*\*[ \t]+/gm, "• ");
}

export type AppliedChangeCard = {
  heading: string;
  badge: "Removed" | "Added" | "Updated" | "Formatted";
  badgeTone: "rose" | "emerald" | "blue";
  summary: string;
  canUndo?: boolean;
};

export type ChatDisplay = {
  id: string;
  role: "user" | "assistant" | "status";
  text: string;
  appliedCard?: AppliedChangeCard;
};

function inferChangeCard(
  opTypes: string[],
  summaryText: string,
): AppliedChangeCard {
  const count = opTypes.length;
  const heading =
    count > 1 ? `Applied ${count} changes` : count === 1 ? "Applied 1 change" : "Applied changes";
  const lowered = summaryText.toLowerCase();
  if (
    (count > 0 && opTypes.every((t) => t === "deleteParagraph")) ||
    lowered.startsWith("removed") ||
    lowered.startsWith("deleted")
  ) {
    return { heading, badge: "Removed", badgeTone: "rose", summary: summaryText };
  }
  if (
    (count > 0 && opTypes.every((t) => t === "insertParagraph")) ||
    lowered.startsWith("added") ||
    lowered.startsWith("inserted")
  ) {
    return { heading, badge: "Added", badgeTone: "emerald", summary: summaryText };
  }
  if (
    count > 0 &&
    opTypes.every((t) => t === "formatText" || t === "formatParagraph")
  ) {
    return { heading, badge: "Formatted", badgeTone: "blue", summary: summaryText };
  }
  return { heading, badge: "Updated", badgeTone: "blue", summary: summaryText };
}

export function displayHistory(turns: StoredTurn[]): ChatDisplay[] {
  return turns.toReversed().flatMap((turn) => {
    const appliedEditOps: string[] = [];
    let hasAppliedEdit = false;
    for (const msg of turn.messages) {
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part.type === "tool-call" && part.toolName === "editDocument") {
            const ops = part.input?.operations ?? [];
            for (const op of ops) {
              if (op.type) appliedEditOps.push(op.type);
            }
          }
        }
      }
      if (msg.role === "tool" && Array.isArray(msg.content)) {
        const tool = msg.content.find((part) => part.type === "tool-result");
        if (tool?.toolName === "editDocument" && tool.output?.value?.status === "applied") {
          hasAppliedEdit = true;
        }
      }
    }

    let renderedAppliedCard = false;
    return turn.messages.flatMap((message, index): ChatDisplay[] => {
      if (message.role === "user") {
        return typeof message.content === "string"
          ? [{ id: `${turn.id}:${index}`, role: "user" as const, text: message.content }]
          : [];
      }
      if (message.role === "assistant") {
        const text = typeof message.content === "string"
          ? message.content
          : message.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("");
        if (!text) return [];
        const clean = formatAssistantText(text);
        if (hasAppliedEdit && !renderedAppliedCard && index === turn.messages.length - 1) {
          renderedAppliedCard = true;
          return [{
            id: `${turn.id}:${index}`,
            role: "assistant" as const,
            text: clean,
            appliedCard: inferChangeCard(appliedEditOps, clean),
          }];
        }
        return [{ id: `${turn.id}:${index}`, role: "assistant" as const, text: clean }];
      }
      if (message.role === "tool" && Array.isArray(message.content)) {
        if (turn.messages.slice(index + 1).some((later) => later.role === "assistant")) return [];
        const tool = message.content.find((part) => part.type === "tool-result");
        const status = tool?.output?.value?.status;
        if (tool?.toolName === "inspectDocument") {
          if (status === "ok") return [{ id: `${turn.id}:${index}`, role: "status" as const, text: "Document inspection completed." }];
          return [{ id: `${turn.id}:${index}`, role: "status" as const, text: "Document inspection could not be completed." }];
        }
        if (status === "applied") {
          const text = "Changes applied and saved.";
          return [{
            id: `${turn.id}:${index}`,
            role: "assistant" as const,
            text,
            appliedCard: inferChangeCard(appliedEditOps, text),
          }];
        }
        if (status === "rejected") return [{ id: `${turn.id}:${index}`, role: "status" as const, text: "Suggestion rejected." }];
        if (status === "conflict" || status === "failed") return [{ id: `${turn.id}:${index}`, role: "status" as const, text: "Suggestion could not be applied." }];
      }
      return [];
    });
  });
}

export function toolResultBody(turnId: string, toolCallId: string, status: string, snapshot: ChatSnapshot, message?: string) {
  return { requestId: crypto.randomUUID(), turnId, toolCallId, status, snapshot, ...(message ? { message } : {}) };
}

export function inspectionResultBody(turnId: string, toolCallId: string, outcome: InspectionOutcome) {
  return { kind: "inspection", requestId: crypto.randomUUID(), turnId, toolCallId, ...outcome };
}
