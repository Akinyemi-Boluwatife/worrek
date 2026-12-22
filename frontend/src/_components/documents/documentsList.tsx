"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  deleteDocumentForever,
  moveDocumentToTrash,
  renameDocument,
  restoreDocument,
} from "@/_lib/documentActions";
import {
  forgetPrefetchedDocument,
  prefetchDocument,
  type DocumentListItem,
} from "@/_lib/documentClient";
import {
  DocumentDialog,
  type DocumentDialogState,
} from "./documentDialog";
import { DocumentIcon, DocumentRow } from "./documentRow";

type View = "active" | "trash";
type Sort = "recent" | "oldest" | "name";

export function DocumentsList({
  active,
  trash,
  error,
}: {
  active: DocumentListItem[];
  trash: DocumentListItem[];
  error: string;
}) {
  const [view, setView] = useState<View>("active");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("recent");
  const [menuId, setMenuId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DocumentDialogState | null>(null);
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (active[0]) prefetchDocument(active[0].id);
    if (active.length)
      void import("@/_components/documentEditor/editor").catch(() => {});
  }, [active]);

  useEffect(() => {
    function onPointer(event: PointerEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node))
        setMenuId(null);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setMenuId(null);
        if (!pending) setDialog(null);
      }
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [pending]);

  useEffect(() => {
    if (dialog)
      dialogRef.current
        ?.querySelector<HTMLElement>("input, button")
        ?.focus();
  }, [dialog]);

  useEffect(() => {
    if (menuId)
      menuRef.current
        ?.querySelector<HTMLButtonElement>("[role=menuitem]")
        ?.focus();
  }, [menuId]);

  function onDialogKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab") return;
    const controls = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        "input:not(:disabled), button:not(:disabled)",
      ),
    );
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }

  const visible = useMemo(() => {
    const term = query.trim().toLocaleLowerCase();
    return (view === "active" ? active : trash)
      .filter(
        (item) =>
          !term ||
          item.title.toLocaleLowerCase().includes(term) ||
          item.fileName.toLocaleLowerCase().includes(term),
      )
      .toSorted((a, b) =>
        sort === "name"
          ? a.title.localeCompare(b.title, undefined, { sensitivity: "base" })
          : (sort === "recent" ? -1 : 1) *
            (new Date(
              (view === "trash" ? a.deletedAt : a.updatedAt) ?? a.updatedAt,
            ).getTime() -
              new Date(
                (view === "trash" ? b.deletedAt : b.updatedAt) ?? b.updatedAt,
              ).getTime()),
      );
  }, [active, trash, query, sort, view]);

  async function runAction(
    action: "trash" | "restore" | "delete",
    id: string,
  ) {
    setPending(true);
    setMessage("");
    setMenuId(null);
    const result =
      action === "trash"
        ? await moveDocumentToTrash(id)
        : action === "restore"
          ? await restoreDocument(id)
          : await deleteDocumentForever(id);
    setPending(false);
    if (!result.success) {
      setMessage(result.message);
      return;
    }
    forgetPrefetchedDocument(id);
    setDialog(null);
  }

  async function submitRename(event: React.FormEvent) {
    event.preventDefault();
    if (!dialog || dialog.type !== "rename") return;
    const trimmed = title.trim();
    if (!trimmed || trimmed.length > 255) {
      setMessage("Enter a document name up to 255 characters.");
      return;
    }
    setPending(true);
    setMessage("");
    const result = await renameDocument(dialog.document.id, trimmed);
    setPending(false);
    if (!result.success) {
      setMessage(result.message);
      return;
    }
    forgetPrefetchedDocument(dialog.document.id);
    setDialog(null);
  }

  return (
    <section aria-label="Saved documents" className="mt-12 pb-16">
      <div className="flex flex-col gap-4 pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div
          className="flex flex-wrap items-baseline gap-3"
          aria-label="Document views"
        >
          <button
            type="button"
            onClick={() => {
              setView("active");
              setMenuId(null);
              setMessage("");
            }}
            aria-current={view === "active" ? "page" : undefined}
            className={`text-xl font-bold tracking-tight focus-visible:outline-2 focus-visible:outline-brand ${
              view === "active"
                ? "text-[#0f172a]"
                : "text-slate-400 hover:text-[#0f172a]"
            }`}
          >
            Saved documents
          </button>
          <span className="text-sm font-medium text-slate-400">
            {active.length} {active.length === 1 ? "document" : "documents"}
          </span>
          <button
            type="button"
            onClick={() => {
              setView("trash");
              setMenuId(null);
              setMessage("");
            }}
            aria-current={view === "trash" ? "page" : undefined}
            className={`rounded-md px-2 py-1 text-sm font-medium focus-visible:outline-2 focus-visible:outline-brand ${
              view === "trash"
                ? "bg-brand-light text-brand"
                : "text-slate-500 hover:bg-white hover:text-brand"
            }`}
          >
            Trash{trash.length ? ` (${trash.length})` : ""}
          </button>
        </div>
        <div className="flex items-center gap-2">
          <label className="relative block min-w-0 flex-1 sm:flex-none">
            <span className="sr-only">Search documents</span>
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[#8d95a4]"
            >
              <circle cx="10.8" cy="10.8" r="6.6" />
              <path d="m16 16 4.5 4.5" />
            </svg>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search documents..."
              className="h-10 w-full rounded-lg border border-[#dfe3ea] bg-white pl-10 pr-3 text-sm outline-none focus:border-brand focus:ring-2 focus:ring-brand/15 sm:w-64"
            />
          </label>
          <label className="sr-only" htmlFor="document-sort">
            Sort documents
          </label>
          <select
            id="document-sort"
            value={sort}
            onChange={(event) => setSort(event.target.value as Sort)}
            className="h-10 rounded-lg border border-[#dfe3ea] bg-white px-3 text-sm font-medium text-[#475569] shadow-sm focus:border-brand focus:outline-2 focus:outline-brand"
          >
            <option value="recent">Recent</option>
            <option value="oldest">Oldest</option>
            <option value="name">Name</option>
          </select>
        </div>
      </div>

      {message && !dialog ? (
        <p role="alert" className="mt-4 text-sm text-[#a34141]">
          {message}
        </p>
      ) : null}

      {error ? (
        <div
          role="alert"
          className="rounded-2xl border border-[#dce1e8] bg-white px-5 py-6 text-sm text-[#9b4141]"
        >
          {error} Refresh the page to try again.
        </div>
      ) : visible.length === 0 ? (
        <div className="flex min-h-64 flex-col items-center justify-center rounded-2xl border border-[#e4e8ee] bg-white px-6 py-12 text-center shadow-sm">
          <span className="flex size-14 items-center justify-center rounded-xl bg-brand-light text-brand">
            <DocumentIcon />
          </span>
          <h2 className="mt-5 text-lg font-semibold">
            {query.trim()
              ? "No matching documents"
              : view === "trash"
                ? "Trash is empty"
                : "No documents yet"}
          </h2>
          <p className="mt-2 max-w-sm text-sm leading-relaxed text-muted">
            {query.trim()
              ? "Try a different title or filename."
              : view === "trash"
                ? "Documents you move to Trash will appear here."
                : "Create a new document or import a Word file to see it here."}
          </p>
        </div>
      ) : (
        <ul className="overflow-visible rounded-2xl border border-[#e2e8f0] bg-white shadow-sm">
          {visible.map((item) => (
            <DocumentRow
              key={item.id}
              item={item}
              view={view}
              menuOpen={menuId === item.id}
              menuRef={menuRef}
              pending={pending}
              onToggleMenu={() => setMenuId(menuId === item.id ? null : item.id)}
              onStartRename={() => {
                setTitle(item.title);
                setMessage("");
                setDialog({ type: "rename", document: item });
                setMenuId(null);
              }}
              onMoveToTrash={() => void runAction("trash", item.id)}
              onRestore={() => void runAction("restore", item.id)}
              onStartDelete={() => {
                setMessage("");
                setDialog({ type: "delete", document: item });
                setMenuId(null);
              }}
            />
          ))}
        </ul>
      )}

      {dialog ? (
        <DocumentDialog
          dialog={dialog}
          dialogRef={dialogRef}
          title={title}
          onTitleChange={setTitle}
          message={message}
          pending={pending}
          onClose={() => setDialog(null)}
          onKeyDown={onDialogKeyDown}
          onSubmitRename={(event) => void submitRename(event)}
          onConfirmDelete={() => void runAction("delete", dialog.document.id)}
        />
      ) : null}
    </section>
  );
}
