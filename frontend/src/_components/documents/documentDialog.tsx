import type { FormEvent, KeyboardEvent, RefObject } from "react";
import type { DocumentListItem } from "@/_lib/documentClient";

export type DocumentDialogState = {
  type: "rename" | "delete";
  document: DocumentListItem;
};

export function DocumentDialog({
  dialog,
  dialogRef,
  title,
  onTitleChange,
  message,
  pending,
  onClose,
  onKeyDown,
  onSubmitRename,
  onConfirmDelete,
}: {
  dialog: DocumentDialogState;
  dialogRef: RefObject<HTMLDivElement | null>;
  title: string;
  onTitleChange: (value: string) => void;
  message: string;
  pending: boolean;
  onClose: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  onSubmitRename: (event: FormEvent) => void;
  onConfirmDelete: () => void;
}) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#151d2a]/45 p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !pending) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="document-dialog-title"
        onKeyDown={onKeyDown}
        className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl"
      >
        <h2 id="document-dialog-title" className="text-lg font-semibold">
          {dialog.type === "rename"
            ? "Rename document"
            : "Delete document forever?"}
        </h2>
        {dialog.type === "rename" ? (
          <form onSubmit={onSubmitRename}>
            <label
              htmlFor="document-title"
              className="mt-5 block text-sm font-medium"
            >
              Document name
            </label>
            <input
              id="document-title"
              value={title}
              maxLength={255}
              onChange={(event) => onTitleChange(event.target.value)}
              className="mt-2 h-11 w-full rounded-lg border border-[#dfe3ea] px-3 text-sm focus:border-brand focus:outline-2 focus:outline-brand"
            />
            {message ? (
              <p role="alert" className="mt-2 text-sm text-[#a34141]">
                {message}
              </p>
            ) : null}
            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                disabled={pending}
                className="rounded-lg border border-[#dfe3ea] px-4 py-2 text-sm"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={pending}
                className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                {pending ? "Saving…" : "Save name"}
              </button>
            </div>
          </form>
        ) : (
          <>
            <p className="mt-3 text-sm leading-relaxed text-muted">
              “{dialog.document.title}” and its Word file will be permanently
              removed. This cannot be undone.
            </p>
            {message ? (
              <p role="alert" className="mt-3 text-sm text-[#a34141]">
                {message}
              </p>
            ) : null}
            <div className="mt-6 flex justify-end gap-3">
              <button
                type="button"
                onClick={onClose}
                disabled={pending}
                className="rounded-lg border border-[#dfe3ea] px-4 py-2 text-sm"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={onConfirmDelete}
                disabled={pending}
                className="rounded-lg bg-[#a34141] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50"
              >
                {pending ? "Deleting…" : "Delete forever"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
