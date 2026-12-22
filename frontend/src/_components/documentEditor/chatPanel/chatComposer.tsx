import type { FormEvent } from "react";
import type { EditApprovalMode } from "./chatHelpers";

export function ChatComposer({
  draft,
  onDraftChange,
  approvalMode,
  onApprovalModeChange,
  disabled,
  modeDisabled,
  onSubmit,
}: {
  draft: string;
  onDraftChange: (value: string) => void;
  approvalMode: EditApprovalMode;
  onApprovalModeChange: (mode: EditApprovalMode) => void;
  disabled: boolean;
  modeDisabled: boolean;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <form
      className="shrink-0 border-t border-slate-200 bg-white p-3.5"
      onSubmit={onSubmit}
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
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder="Ask a question or describe a change..."
          rows={2}
          maxLength={16_000}
          disabled={disabled}
        />
        <div className="flex items-center justify-between px-3 pt-1 pb-2.5">
          <div className="relative inline-flex items-center">
            <select
              className="cursor-pointer appearance-none rounded-lg py-1 pr-7 pl-2.5 text-[12px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus:outline-none disabled:cursor-not-allowed disabled:opacity-55"
              aria-label="Edit approval mode"
              value={approvalMode}
              onChange={(event) =>
                onApprovalModeChange(event.target.value as EditApprovalMode)
              }
              disabled={modeDisabled}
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
            disabled={!draft.trim() || disabled}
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
  );
}
