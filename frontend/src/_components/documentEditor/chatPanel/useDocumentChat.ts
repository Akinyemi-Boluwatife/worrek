import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor";
import { ChatEditor } from "@/_lib/chatEditor";
import {
  cancelChat,
  displayHistory,
  formatAssistantText,
  getChatHistory,
  inspectionResultBody,
  streamChat,
  toolResultBody,
  type ChatDisplay,
  type ChatEvent,
  type StoredTurn,
} from "@/_lib/chatClient";
import {
  buildLiveAppliedCard,
  type EditApprovalMode,
  type PendingEditState,
  type PendingInspectionState,
} from "./chatHelpers";

export function useDocumentChat({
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
  const [pending, setPending] = useState<PendingEditState | null>(null);
  const [pendingInspection, setPendingInspection] =
    useState<PendingInspectionState | null>(null);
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
    const turnId =
      activeTurnId.current ?? streamMessage.current?.turnId ?? undefined;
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

  return {
    bottom,
    messages,
    pending,
    pendingInspection,
    receipt,
    inspectionReceipt,
    draft,
    setDraft,
    busy,
    approvalMode,
    setApprovalMode,
    loading,
    error,
    cursor,
    historyReady,
    refreshHistory,
    send,
    stop,
    dismissPending,
    cancelInspection,
    acknowledge,
    completeInspection,
    loadEarlier,
    handleUndoCard,
  };
}
