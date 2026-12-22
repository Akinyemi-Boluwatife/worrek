"use client";

import type { DocxEditorInstance } from "@docx-editor.dev/core/editor";
import { formatAssistantText } from "@/_lib/chatClient";
import styles from "./editor.module.css";
import { ChatAppliedCard } from "./chatPanel/chatAppliedCard";
import { ChatComposer } from "./chatPanel/chatComposer";
import { ChatProposalCard } from "./chatPanel/chatProposalCard";
import { useDocumentChat } from "./chatPanel/useDocumentChat";

export function ChatPanel({
  documentId,
  editor,
  onAiEditApplied,
}: {
  documentId: string | null;
  editor: DocxEditorInstance | null;
  onAiEditApplied?: () => void;
}) {
  const {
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
  } = useDocumentChat({ documentId, editor, onAiEditApplied });

  const composerLocked =
    busy || Boolean(pending) || Boolean(pendingInspection) || !historyReady;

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
                return (
                  <ChatAppliedCard
                    key={message.id}
                    card={message.appliedCard}
                    onUndo={() => handleUndoCard(message.id)}
                  />
                );
              }
              const paragraphs = formatAssistantText(message.text)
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
              <ChatProposalCard
                pending={pending}
                receipt={receipt}
                error={error}
                busy={busy}
                onAcknowledge={(choice) => void acknowledge(choice)}
                onDismiss={() => void dismissPending()}
              />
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

          <ChatComposer
            draft={draft}
            onDraftChange={setDraft}
            approvalMode={approvalMode}
            onApprovalModeChange={setApprovalMode}
            disabled={composerLocked}
            modeDisabled={busy || Boolean(pending) || Boolean(pendingInspection)}
            onSubmit={(event) => void send(event)}
          />
        </>
      )}
    </>
  );
}
