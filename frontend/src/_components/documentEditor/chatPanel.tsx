"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor";
import {
  ChatEditor,
  type ChatOperation,
  type PendingChatEdit,
  type PendingChatInspection,
} from "@/_lib/chatEditor";
import {
  cancelChat,
  displayHistory,
  formatAssistantText,
  getChatHistory,
  inspectionResultBody,
  streamChat,
  toolResultBody,
  type AppliedChangeCard,
  type ChatDisplay,
  type ChatEvent,
  type StoredTurn,
} from "@/_lib/chatClient";
import styles from "./editor.module.css";

type EditApprovalMode = "review" | "auto";
type Pending = {
  turnId: string;
  edit: PendingChatEdit;
  recovered: boolean;
  autoApprove: boolean;
};

const BADGE_STYLES: Record<AppliedChangeCard["badgeTone"], string> = {
  rose: "border-rose-200/60 bg-rose-50 text-rose-700",
  emerald: "border-emerald-200/60 bg-emerald-50 text-emerald-700",
  blue: "border-blue-200/60 bg-blue-50 text-blue-700",
};

function operationBadge(operation: ChatOperation): {
  label: AppliedChangeCard["badge"];
  tone: AppliedChangeCard["badgeTone"];
} {
  switch (operation.type) {
    case "deleteParagraph":
      return { label: "Removed", tone: "rose" };
    case "insertParagraph":
      return { label: "Added", tone: "emerald" };
    case "formatText":
    case "formatParagraph":
      return { label: "Formatted", tone: "blue" };
    case "replaceText":
      return operation.text === ""
        ? { label: "Removed", tone: "rose" }
        : operation.start === operation.end
          ? { label: "Added", tone: "emerald" }
          : { label: "Updated", tone: "blue" };
    default:
      return { label: "Updated", tone: "blue" };
  }
}

function buildLiveAppliedCard(
  opTypes: string[],
  summaryText: string,
): AppliedChangeCard {
  const count = opTypes.length;
  const heading =
    count > 1
      ? `Applied ${count} changes`
      : count === 1
        ? "Applied 1 change"
        : "Applied changes";
  const lowered = summaryText.toLowerCase();
  if (
    (count > 0 && opTypes.every((t) => t === "deleteParagraph")) ||
    lowered.startsWith("removed") ||
    lowered.startsWith("deleted")
  ) {
    return {
      heading,
      badge: "Removed",
      badgeTone: "rose",
      summary: summaryText,
      canUndo: true,
    };
  }
  if (
    (count > 0 && opTypes.every((t) => t === "insertParagraph")) ||
    lowered.startsWith("added") ||
    lowered.startsWith("inserted")
  ) {
    return {
      heading,
      badge: "Added",
      badgeTone: "emerald",
      summary: summaryText,
      canUndo: true,
    };
  }
  if (
    count > 0 &&
    opTypes.every((t) => t === "formatText" || t === "formatParagraph")
  ) {
    return {
      heading,
      badge: "Formatted",
      badgeTone: "blue",
      summary: summaryText,
      canUndo: true,
    };
  }
  return {
    heading,
    badge: "Updated",
    badgeTone: "blue",
    summary: summaryText,
    canUndo: true,
  };
}

function operationDescription(operation: ChatOperation) {
  switch (operation.type) {
    case "replaceParagraph":
      return {
        title: "Rewrite paragraph",
        before: operation.expectedText,
        after: operation.text,
      };
    case "replaceText":
      return {
        title: "Replace text",
        before: operation.expectedText.slice(operation.start, operation.end),
        after: operation.text,
      };
    case "insertParagraph":
      return { title: "Add paragraph", before: "", after: operation.text };
    case "deleteParagraph":
      return {
        title: "Delete paragraph",
        before: operation.expectedText,
        after: "",
      };
    case "formatText":
      return {
        title: "Format text",
        before: operation.expectedText.slice(operation.start, operation.end),
        after: [
          operation.bold === null
            ? null
            : operation.bold
              ? "Bold"
              : "Remove bold",
          operation.italic === null
            ? null
            : operation.italic
              ? "Italic"
              : "Remove italic",
          operation.name ? `Font ${operation.name}` : null,
          operation.size === undefined ? null : `${operation.size} pt`,
          operation.color ? `Text color ${operation.color}` : null,
          operation.underline === undefined
            ? null
            : operation.underline === "None"
              ? "Remove underline"
              : `${operation.underline} underline`,
          operation.highlightColor === undefined
            ? null
            : operation.highlightColor === null
              ? "Remove highlight"
              : `Highlight ${operation.highlightColor}`,
          operation.strikeThrough === undefined
            ? null
            : operation.strikeThrough
              ? "Strikethrough"
              : "Remove strikethrough",
          operation.subscript === undefined
            ? null
            : operation.subscript
              ? "Subscript"
              : "Remove subscript",
          operation.superscript === undefined
            ? null
            : operation.superscript
              ? "Superscript"
              : "Remove superscript",
        ]
          .filter(Boolean)
          .join(" · "),
      };
    case "formatParagraph":
      return {
        title: "Format paragraph",
        before: operation.expectedText,
        after: [
          operation.heading === null
            ? null
            : operation.heading === 0
              ? "Body text"
              : `Heading ${operation.heading}`,
          operation.list === null
            ? null
            : operation.list === "none"
              ? "Remove list"
              : `${operation.list} list`,
          operation.alignment ? `${operation.alignment} alignment` : null,
          operation.firstLineIndent === undefined
            ? null
            : `First line indent ${operation.firstLineIndent} pt`,
          operation.leftIndent === undefined
            ? null
            : `Left indent ${operation.leftIndent} pt`,
          operation.rightIndent === undefined
            ? null
            : `Right indent ${operation.rightIndent} pt`,
          operation.lineSpacing === undefined
            ? null
            : `Line spacing ${operation.lineSpacing} pt`,
          operation.spaceBefore === undefined
            ? null
            : `Space before ${operation.spaceBefore} pt`,
          operation.spaceAfter === undefined
            ? null
            : `Space after ${operation.spaceAfter} pt`,
          operation.widowControl === undefined
            ? null
            : operation.widowControl
              ? "Keep lines together"
              : "Allow widow lines",
        ]
          .filter(Boolean)
          .join(" · "),
      };
  }
}

export function ChatPanel({
  documentId,
  editor,
  onAiEditApplied,
}: {
  documentId: string | null;
  editor: DocxEditorInstance | null;
  onAiEditApplied?: () => void;
}) {
  const adapter = useRef<ChatEditor | null>(null);
  const controller = useRef<AbortController | null>(null);
  const streamMessage = useRef<{ turnId: string; id: string } | null>(null);
  const activeTurnId = useRef<string | null>(null);
  const autoApproval = useRef<string | null>(null);
  const autoInspection = useRef<string | null>(null);
  const userStopped = useRef(false);
  const appliedOpsForTurn = useRef<string[]>([]);
  const bottom = useRef<HTMLDivElement>(null);
  const [messages, setMessages] = useState<ChatDisplay[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [pendingInspection, setPendingInspection] = useState<{
    turnId: string;
    inspection: PendingChatInspection;
  } | null>(null);
  const [receipt, setReceipt] = useState<Record<string, unknown> | null>(null);
  const [inspectionReceipt, setInspectionReceipt] = useState<Record<
    string,
    unknown
  > | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [approvalMode, setApprovalMode] = useState<EditApprovalMode>("review");
  const [loading, setLoading] = useState(Boolean(documentId));
  const [error, setError] = useState("");
  const [cursor, setCursor] = useState<number | null>(null);
  const [turns, setTurns] = useState<StoredTurn[]>([]);
  const [historyReady, setHistoryReady] = useState(false);

  useEffect(() => {
    if (!editor || !documentId) return;
    const instance = new ChatEditor(editor);
    adapter.current = instance;
    let cancelled = false;
    void getChatHistory(documentId)
      .then((history) => {
        if (cancelled) return;
        setTurns(history.data);
        setMessages(displayHistory(history.data));
        setCursor(history.nextCursor);
        setHistoryReady(true);
        const active = history.data[0];
        if (
          active?.status === "awaiting_tools" &&
          active.pendingEdit &&
          "kind" in active.pendingEdit
        )
          setPendingInspection({
            turnId: active.id,
            inspection: active.pendingEdit,
          });
        else if (
          active?.status === "awaiting_tools" &&
          active.pendingEdit &&
          !("kind" in active.pendingEdit)
        )
          setPending({
            turnId: active.id,
            edit: active.pendingEdit,
            recovered: true,
            autoApprove: false,
          });
      })
      .catch((cause) => {
        if (!cancelled)
          setError(
            cause instanceof Error
              ? cause.message
              : "Could not load chat history.",
          );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.current?.abort();
      instance.dispose();
      if (adapter.current === instance) adapter.current = null;
    };
  }, [documentId, editor]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages, pending, pendingInspection, busy]);

  async function refreshHistory() {
    if (!documentId) return;
    const history = await getChatHistory(documentId);
    setTurns(history.data);
    setMessages(displayHistory(history.data));
    setCursor(history.nextCursor);
    setHistoryReady(true);
    const active = history.data[0];
    setPendingInspection(
      active?.status === "awaiting_tools" &&
        active.pendingEdit &&
        "kind" in active.pendingEdit
        ? { turnId: active.id, inspection: active.pendingEdit }
        : null,
    );
    setPending(
      active?.status === "awaiting_tools" &&
        active.pendingEdit &&
        !("kind" in active.pendingEdit)
        ? {
            turnId: active.id,
            edit: active.pendingEdit,
            recovered: true,
            autoApprove: false,
          }
        : null,
    );
    return active;
  }

  function onEvent(event: ChatEvent) {
    if (event.type === "turn") {
      const id = crypto.randomUUID();
      streamMessage.current = { turnId: event.turnId, id };
      activeTurnId.current = event.turnId;
      setMessages((current) => [
        ...current,
        { id, role: "assistant", text: "" },
      ]);
    } else if (event.type === "text_delta") {
      const id = streamMessage.current?.id;
      setMessages((current) => {
        const copy = [...current];
        const index = id
          ? copy.findLastIndex((message) => message.id === id)
          : -1;
        if (index >= 0)
          copy[index] = { ...copy[index], text: copy[index].text + event.text };
        return copy;
      });
    } else if (event.type === "text_reset") {
      if (streamMessage.current?.turnId !== event.turnId) return;
      const id = streamMessage.current.id;
      setMessages((current) => current.filter((message) => message.id !== id));
      streamMessage.current = null;
    } else if (event.type === "edit_request") {
      setPending({
        turnId: event.turnId,
        edit: event.edit,
        recovered: false,
        autoApprove: approvalMode === "auto",
      });
    } else if (event.type === "inspection_request") {
      setPendingInspection({
        turnId: event.turnId,
        inspection: event.inspection,
      });
    } else if (event.type === "finish") {
      if (event.status === "completed" && appliedOpsForTurn.current.length > 0) {
        const msgId = streamMessage.current?.id;
        const ops = [...appliedOpsForTurn.current];
        appliedOpsForTurn.current = [];
        if (msgId) {
          setMessages((current) =>
            current.map((item) =>
              item.id === msgId
                ? {
                    ...item,
                    appliedCard: buildLiveAppliedCard(
                      ops,
                      formatAssistantText(item.text),
                    ),
                  }
                : item,
            ),
          );
        }
      }
      streamMessage.current = null;
      activeTurnId.current = null;
    }
  }

  async function send(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !documentId ||
      !adapter.current ||
      !historyReady ||
      controller.current ||
      busy ||
      pending ||
      pendingInspection ||
      !draft.trim()
    )
      return;
    const message = draft.trim();
    let snapshot;
    try {
      snapshot = adapter.current.snapshot();
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not read the document.",
      );
      return;
    }
    setDraft("");
    setError("");
    setBusy(true);
    setMessages((current) => [
      ...current,
      { id: crypto.randomUUID(), role: "user", text: message },
    ]);
    const abort = new AbortController();
    controller.current = abort;
    activeTurnId.current = null;
    userStopped.current = false;
    try {
      await streamChat(
        documentId,
        "",
        { requestId: crypto.randomUUID(), message, snapshot },
        abort.signal,
        onEvent,
      );
    } catch (cause) {
      if (!userStopped.current && !abort.signal.aborted) {
        setError(
          cause instanceof Error ? cause.message : "Chat could not finish.",
        );
      }
      await refreshHistory().catch(() => {});
    } finally {
      userStopped.current = false;
      activeTurnId.current = null;
      controller.current = null;
      setBusy(false);
    }
  }

  async function stop() {
    if (!documentId || !controller.current) return;
    const turnId = activeTurnId.current ?? streamMessage.current?.turnId ?? undefined;
    userStopped.current = true;
    controller.current.abort();
    streamMessage.current = null;
    activeTurnId.current = null;
    try {
      await cancelChat(documentId, turnId);
    } catch {
      // Turn may already have finished on the server.
    }
    await refreshHistory().catch(() => {});
  }

  async function dismissPending() {
    if (!documentId || busy) return;
    const turnId = pending?.turnId;
    setError("");
    let cancelError: string | null = null;
    try {
      await cancelChat(documentId, turnId);
    } catch (cause) {
      cancelError =
        cause instanceof Error
          ? cause.message
          : "Could not cancel the pending suggestion.";
    }
    setPending(null);
    setReceipt(null);
    const latest = await refreshHistory().catch(() => undefined);
    if (
      cancelError &&
      latest &&
      latest.id === turnId &&
      latest.status === "awaiting_tools"
    ) {
      setError(cancelError);
    }
  }

  async function cancelInspection() {
    if (!documentId || busy) return;
    const turnId = pendingInspection?.turnId;
    setError("");
    let cancelError: string | null = null;
    try {
      await cancelChat(documentId, turnId);
    } catch (cause) {
      cancelError =
        cause instanceof Error
          ? cause.message
          : "Could not cancel the pending inspection.";
    }
    setPendingInspection(null);
    setInspectionReceipt(null);
    const latest = await refreshHistory().catch(() => undefined);
    if (
      cancelError &&
      latest &&
      latest.id === turnId &&
      latest.status === "awaiting_tools"
    ) {
      setError(cancelError);
    }
  }

  async function acknowledge(choice: "apply" | "reject") {
    if (
      !pending ||
      !adapter.current ||
      !documentId ||
      controller.current ||
      busy
    )
      return;
    setError("");
    if (Date.now() >= new Date(pending.edit.expiresAt).getTime()) {
      setError("This suggestion expired. Ask for a new one.");
      await refreshHistory().catch(() => {});
      return;
    }
    let body = receipt;
    if (!body) {
      let snapshot;
      let status: "applied" | "conflict" | "failed" | "rejected" = "rejected";
      let message: string | undefined;
      try {
        if (choice === "apply" && !pending.recovered) {
          const outcome = adapter.current.apply(pending.edit.batch);
          ({ snapshot, status, message } = outcome);
          if (status === "applied") {
            appliedOpsForTurn.current.push(
              ...pending.edit.batch.operations.map((op) => op.type),
            );
            onAiEditApplied?.();
          }
        } else {
          snapshot = adapter.current.snapshot();
          message = pending.recovered
            ? "Suggestion left pending after the editor was reopened."
            : "User rejected the suggestion.";
        }
      } catch (cause) {
        try {
          snapshot = adapter.current.snapshot();
        } catch {
          setError(
            "Could not read the document. Try again after the editor finishes loading.",
          );
          return;
        }
        status = "failed";
        message =
          cause instanceof Error
            ? cause.message
            : "The editor could not apply this suggestion.";
      }
      body = toolResultBody(
        pending.turnId,
        pending.edit.toolCallId,
        status,
        snapshot,
        message,
      );
      setReceipt(body);
      if (status === "conflict" || status === "failed")
        setError(message ?? "The suggestion could not be applied.");
    }
    const currentPending = pending;
    setPending(null);
    setBusy(true);
    const abort = new AbortController();
    controller.current = abort;
    activeTurnId.current = currentPending.turnId;
    userStopped.current = false;
    try {
      await streamChat(
        documentId,
        "/tool-results",
        body,
        abort.signal,
        onEvent,
      );
      setReceipt(null);
    } catch (cause) {
      if (userStopped.current || abort.signal.aborted) {
        setReceipt(null);
        await refreshHistory().catch(() => {});
        return;
      }
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not confirm this suggestion. Retry confirmation.",
      );
      try {
        const latest = await refreshHistory();
        if (
          latest?.id === currentPending.turnId &&
          latest.status === "awaiting_tools"
        ) {
          setPending(currentPending);
          setReceipt(body);
        } else setReceipt(null);
      } catch {
        setPending(currentPending);
        // Keep the same receipt so a retry can never apply an edit a second time.
        setReceipt(body);
      }
    } finally {
      userStopped.current = false;
      activeTurnId.current = null;
      controller.current = null;
      setBusy(false);
    }
  }

  const applyAutomatically = useEffectEvent(() => {
    void acknowledge("apply");
  });

  useEffect(() => {
    if (
      !pending?.autoApprove ||
      pending.recovered ||
      approvalMode !== "auto" ||
      busy ||
      receipt ||
      controller.current
    )
      return;
    const key = `${pending.turnId}:${pending.edit.toolCallId}`;
    if (autoApproval.current === key) return;
    autoApproval.current = key;
    applyAutomatically();
  }, [pending, approvalMode, busy, receipt]);

  async function completeInspection() {
    if (
      !pendingInspection ||
      !adapter.current ||
      !documentId ||
      controller.current ||
      busy
    )
      return;
    const currentInspection = pendingInspection;
    if (
      Date.now() >= new Date(currentInspection.inspection.expiresAt).getTime()
    ) {
      setError(
        "This inspection expired. Ask again to read the current document.",
      );
      await refreshHistory().catch(() => {});
      return;
    }
    let body = inspectionReceipt;
    if (!body) {
      try {
        body = inspectionResultBody(
          currentInspection.turnId,
          currentInspection.inspection.toolCallId,
          adapter.current.inspect(currentInspection.inspection.request),
        );
      } catch (cause) {
        setError(
          cause instanceof Error
            ? cause.message
            : "Could not inspect the document.",
        );
        return;
      }
      setInspectionReceipt(body);
    }
    setPendingInspection(null);
    setBusy(true);
    const abort = new AbortController();
    controller.current = abort;
    activeTurnId.current = currentInspection.turnId;
    userStopped.current = false;
    try {
      await streamChat(
        documentId,
        "/tool-results",
        body,
        abort.signal,
        onEvent,
      );
      setInspectionReceipt(null);
    } catch (cause) {
      if (userStopped.current || abort.signal.aborted) {
        setInspectionReceipt(null);
        await refreshHistory().catch(() => {});
        return;
      }
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not return inspection results.",
      );
      try {
        const latest = await refreshHistory();
        if (
          latest?.id === currentInspection.turnId &&
          latest.status === "awaiting_tools" &&
          latest.pendingEdit &&
          "kind" in latest.pendingEdit
        ) {
          setPendingInspection(currentInspection);
          setInspectionReceipt(body);
        } else setInspectionReceipt(null);
      } catch {
        setPendingInspection(currentInspection);
        setInspectionReceipt(body);
      }
    } finally {
      userStopped.current = false;
      activeTurnId.current = null;
      controller.current = null;
      setBusy(false);
    }
  }

  const inspectAutomatically = useEffectEvent(() => {
    void completeInspection();
  });

  useEffect(() => {
    if (!pendingInspection || busy || controller.current || inspectionReceipt)
      return;
    const key = `${pendingInspection.turnId}:${pendingInspection.inspection.toolCallId}`;
    if (autoInspection.current === key) return;
    autoInspection.current = key;
    inspectAutomatically();
  }, [pendingInspection, busy, inspectionReceipt]);

  async function loadEarlier() {
    if (!documentId || !cursor || loading) return;
    setLoading(true);
    try {
      const history = await getChatHistory(documentId, cursor);
      const joined = [...turns, ...history.data];
      setTurns(joined);
      setMessages(displayHistory(joined));
      setCursor(history.nextCursor);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Could not load earlier chat.",
      );
    } finally {
      setLoading(false);
    }
  }

  function handleUndoCard(messageId: string) {
    if (!editor) return;
    editor.exec({ type: "undo" });
    onAiEditApplied?.();
    setMessages((current) =>
      current.map((item) =>
        item.id === messageId && item.appliedCard
          ? {
              ...item,
              appliedCard: {
                ...item.appliedCard,
                canUndo: false,
                heading: "Undone",
              },
            }
          : item,
      ),
    );
  }

  return (
    <>
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-4">
        <div className="flex items-center gap-2">
          <span
            className={`h-2 w-2 rounded-full bg-blue-600 ${busy ? "animate-pulse" : ""}`}
            aria-hidden="true"
          />
          <h2 className="text-[13px] font-semibold tracking-tight text-slate-900">
            Document Assistant
          </h2>
        </div>
        <div className="flex items-center gap-1 text-slate-500">
          {busy ? (
            <button
              type="button"
              onClick={() => void stop()}
              className="mr-1 cursor-pointer rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-900"
              aria-label="Stop response"
            >
              Stop
            </button>
          ) : null}
          {documentId ? (
            <button
              type="button"
              onClick={() =>
                void (cursor ? loadEarlier() : refreshHistory().catch(() => {}))
              }
              disabled={loading || busy}
              className="cursor-pointer rounded-md p-1.5 transition-colors hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
              title={cursor ? "Load earlier messages" : "Refresh history"}
              aria-label={cursor ? "Load earlier messages" : "Refresh history"}
            >
              <svg
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path
                  d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          ) : null}
        </div>
      </div>
      {!documentId ? (
        <div className="flex-1 px-4 py-6 text-[13px] leading-relaxed text-slate-500">
          Save this document to start a conversation about it.
        </div>
      ) : (
        <>
          <div
            className={`${styles.thinScroll} flex-1 min-h-0 space-y-5 overflow-y-auto px-4 py-5 select-text`}
            aria-live="polite"
          >
            {cursor ? (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => void loadEarlier()}
                  disabled={loading}
                  className="cursor-pointer rounded-md px-2.5 py-1 text-[12px] font-medium text-blue-600 transition-colors hover:bg-slate-100 hover:text-blue-700 disabled:opacity-50"
                >
                  Load earlier messages
                </button>
              </div>
            ) : null}
            {!messages.length && !loading ? (
              <p className="text-[13px] leading-relaxed text-slate-500">
                Ask about this document or describe a change. Choose whether to
                review each suggested edit or apply it automatically.
              </p>
            ) : null}
            {messages.map((message) => {
              if (!message.text && !message.appliedCard) return null;
              if (message.role === "user") {
                return (
                  <div key={message.id} className="flex justify-end">
                    <div className="max-w-[85%] rounded-2xl rounded-tr-sm border border-slate-200/70 bg-slate-100 px-3.5 py-2 text-[13px] font-medium break-words whitespace-pre-wrap text-slate-900">
                      {message.text}
                    </div>
                  </div>
                );
              }
              if (message.role === "status") {
                return (
                  <p
                    key={message.id}
                    className="text-center text-[11.5px] text-slate-500"
                  >
                    {message.text}
                  </p>
                );
              }
              if (message.appliedCard) {
                const card = message.appliedCard;
                return (
                  <div key={message.id} className="space-y-2.5">
                    <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/70">
                      <div className="flex items-center justify-between border-b border-slate-200/80 bg-white px-3.5 py-2.5">
                        <div className="flex items-center gap-2">
                          <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-emerald-50 text-emerald-600">
                            <svg
                              className="h-3.5 w-3.5"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.2"
                              viewBox="0 0 24 24"
                              aria-hidden="true"
                            >
                              <path
                                d="M5 13l4 4L19 7"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                            </svg>
                          </span>
                          <span className="text-[12.5px] font-semibold text-slate-800">
                            {card.heading}
                          </span>
                        </div>
                        {card.canUndo ? (
                          <button
                            type="button"
                            onClick={() => handleUndoCard(message.id)}
                            className="cursor-pointer text-[12px] font-medium text-blue-600 hover:text-blue-700 hover:underline"
                          >
                            Undo
                          </button>
                        ) : null}
                      </div>
                      <div className="space-y-2 px-3.5 py-2.5 text-[12.5px]">
                        <div className="flex items-start gap-2 text-slate-700">
                          <span
                            className={`mt-0.5 shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold tracking-wider uppercase ${BADGE_STYLES[card.badgeTone]}`}
                          >
                            {card.badge}
                          </span>
                          <span className="leading-snug break-words">
                            {card.summary}
                          </span>
                        </div>
                        <p className="text-[11.5px] text-slate-500">
                          Saved automatically.
                        </p>
                      </div>
                    </div>
                  </div>
                );
              }
              const formatted = formatAssistantText(message.text);
              const paragraphs = formatted
                .split(/\n{2,}/)
                .map((p) => p.trim())
                .filter(Boolean);
              return (
                <div
                  key={message.id}
                  className="space-y-2 text-[13px] leading-relaxed break-words text-slate-700"
                >
                  {paragraphs.map((paragraph, idx) => (
                    <p key={idx} className="whitespace-pre-wrap">
                      {paragraph}
                    </p>
                  ))}
                </div>
              );
            })}
            {busy && !pending && !pendingInspection ? (
              <p className="text-[12.5px] text-slate-500">Thinking…</p>
            ) : null}
            {pendingInspection ? (
              <div
                className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-slate-50/70 px-3.5 py-2.5 text-[12.5px] text-slate-600"
                role="status"
              >
                <span>
                  {inspectionReceipt
                    ? "Inspection result ready to retry."
                    : "Inspecting document…"}
                </span>
                <span className="ml-auto inline-flex items-center gap-1.5">
                  {inspectionReceipt || error ? (
                    <button
                      type="button"
                      onClick={() => void completeInspection()}
                      disabled={busy}
                      className="cursor-pointer rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                    >
                      Retry
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => void cancelInspection()}
                    disabled={busy}
                    className="cursor-pointer rounded-md border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                </span>
              </div>
            ) : null}
            {pending ? (
              <section
                className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50/70"
                aria-label="Proposed document changes"
              >
                <div className="flex items-center justify-between border-b border-slate-200/80 bg-white px-3.5 py-2.5">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-2 w-2 rounded-full bg-blue-600"
                      aria-hidden="true"
                    />
                    <span className="text-[12.5px] font-semibold text-slate-800">
                      Suggested changes
                    </span>
                  </div>
                  <span className="text-[11px] font-medium text-slate-500">
                    {pending.edit.batch.operations.length}{" "}
                    {pending.edit.batch.operations.length === 1
                      ? "change"
                      : "changes"}
                  </span>
                </div>
                <div className="space-y-2.5 px-3.5 py-2.5 text-[12.5px]">
                  {receipt?.status === "applied" ? (
                    <p className="text-slate-600">
                      Applied in the editor. Confirming…
                    </p>
                  ) : null}
                  {pending.recovered ? (
                    <p className="text-slate-600">
                      This suggestion was left pending when the editor closed.
                      Dismiss it to continue chatting.
                    </p>
                  ) : (
                    pending.edit.batch.operations.map((operation, index) => {
                      const description = operationDescription(operation);
                      const badge = operationBadge(operation);
                      return (
                        <div
                          key={index}
                          className="space-y-1.5 border-b border-slate-200/70 pb-2 last:border-b-0 last:pb-0"
                        >
                          <div className="flex items-center gap-2">
                            <span
                              className={`shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-semibold tracking-wider uppercase ${BADGE_STYLES[badge.tone]}`}
                            >
                              {badge.label}
                            </span>
                            <span className="font-medium text-slate-800">
                              {description.title}
                            </span>
                          </div>
                          {description.before ? (
                            <p className="border-l-2 border-rose-300 pl-2.5 text-[12px] leading-snug break-words whitespace-pre-wrap text-rose-800/90">
                              {description.before}
                            </p>
                          ) : null}
                          {description.after ? (
                            <p className="border-l-2 border-emerald-400 pl-2.5 text-[12px] leading-snug break-words whitespace-pre-wrap text-emerald-900">
                              {operation.type === "formatText"
                                ? [operation.color, operation.highlightColor]
                                    .filter((color): color is string =>
                                      Boolean(color),
                                    )
                                    .map((color, colorIndex) => (
                                      <span
                                        key={colorIndex}
                                        aria-hidden="true"
                                        className="mr-1.5 inline-block h-2.5 w-2.5 rounded-xs border border-slate-400 align-middle"
                                        style={{ backgroundColor: color }}
                                      />
                                    ))
                                : null}
                              {description.after}
                            </p>
                          ) : null}
                        </div>
                      );
                    })
                  )}
                  {pending.autoApprove && !receipt && !error ? (
                    <p className="text-[11.5px] text-slate-500" role="status">
                      Applying automatically…
                    </p>
                  ) : null}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {!pending.recovered &&
                    (!pending.autoApprove || receipt || error) ? (
                      <button
                        type="button"
                        onClick={() => void acknowledge("apply")}
                        disabled={busy}
                        className="cursor-pointer rounded-lg bg-blue-600 px-3 py-1.5 text-[12px] font-medium text-white shadow-xs transition-colors hover:bg-blue-700 disabled:cursor-wait disabled:opacity-55"
                      >
                        {receipt ? "Retry confirmation" : "Apply changes"}
                      </button>
                    ) : null}
                    {!receipt &&
                    (!pending.autoApprove || pending.recovered || error) ? (
                      <button
                        type="button"
                        onClick={() => void acknowledge("reject")}
                        disabled={busy}
                        className="cursor-pointer rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-wait disabled:opacity-55"
                      >
                        {pending.recovered ? "Dismiss" : "Reject"}
                      </button>
                    ) : null}
                    {receipt ? (
                      <button
                        type="button"
                        onClick={() => void dismissPending()}
                        disabled={busy}
                        className="cursor-pointer rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-wait disabled:opacity-55"
                      >
                        Dismiss
                      </button>
                    ) : null}
                  </div>
                </div>
              </section>
            ) : null}
            {error ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-[12.5px] leading-snug text-rose-800"
              >
                <span>{error}</span>
                {!historyReady ? (
                  <button
                    type="button"
                    onClick={() => void refreshHistory().catch(() => {})}
                    className="cursor-pointer text-[12px] font-semibold text-rose-700 underline"
                  >
                    Retry loading chat
                  </button>
                ) : null}
              </div>
            ) : null}
            <div ref={bottom} />
          </div>
          <form
            className="shrink-0 border-t border-slate-200 bg-white p-3.5"
            onSubmit={(event) => void send(event)}
          >
            <div className="rounded-xl border border-slate-200 bg-white shadow-xs transition-all focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/15">
              <div className="flex items-center px-3 pt-2.5 pb-1">
                <label
                  htmlFor="document-chat-input"
                  className="inline-flex items-center gap-1.5 rounded-md border border-slate-200/70 bg-slate-100 px-2 py-0.5 text-[11px] font-medium text-slate-700"
                >
                  <svg
                    className="h-3 w-3 text-slate-500"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                  Current document
                </label>
              </div>
              <textarea
                id="document-chat-input"
                className="block w-full resize-none border-0 bg-transparent px-3 py-1.5 text-[13px] leading-relaxed text-slate-900 placeholder:text-slate-400 focus:ring-0 focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                placeholder="Ask a question or describe a change..."
                rows={2}
                maxLength={16_000}
                disabled={
                  busy ||
                  Boolean(pending) ||
                  Boolean(pendingInspection) ||
                  !historyReady
                }
              />
              <div className="flex items-center justify-between px-3 pt-1 pb-2.5">
                <div className="relative inline-flex items-center">
                  <select
                    className="cursor-pointer appearance-none rounded-lg py-1 pr-7 pl-2.5 text-[12px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
                    aria-label="Edit approval mode"
                    value={approvalMode}
                    onChange={(event) =>
                      setApprovalMode(event.target.value as EditApprovalMode)
                    }
                    disabled={
                      busy || Boolean(pending) || Boolean(pendingInspection)
                    }
                  >
                    <option value="review">Review edit</option>
                    <option value="auto">Auto approve edit</option>
                  </select>
                  <svg
                    className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-slate-400"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      d="M19 9l-7 7-7-7"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </div>
                <button
                  type="submit"
                  className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg bg-blue-600 text-white shadow-xs transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-45"
                  disabled={
                    !draft.trim() ||
                    busy ||
                    Boolean(pending) ||
                    Boolean(pendingInspection) ||
                    !historyReady
                  }
                  title="Send message"
                  aria-label="Send message"
                >
                  <svg
                    className="h-4 w-4"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      d="M5 12h14M13 6l6 6-6 6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              </div>
            </div>
          </form>
        </>
      )}
    </>
  );
}
