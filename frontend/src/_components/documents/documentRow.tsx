import Link from "next/link";
import type { RefObject } from "react";
import { prefetchDocument, type DocumentListItem } from "@/_lib/documentClient";
import { formatDate, formatSize } from "@/_lib/utils";

export function DocumentIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-6"
      aria-hidden="true"
    >
      <path d="M6.5 2.75h7l4 4v13.5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1v-16.5a1 1 0 0 1 1-1Z" />
      <path d="M13.5 2.75v4h4M8.5 12h6M8.5 15.5h6" />
    </svg>
  );
}

export function DocumentRow({
  item,
  view,
  menuOpen,
  menuRef,
  pending,
  onToggleMenu,
  onStartRename,
  onMoveToTrash,
  onRestore,
  onStartDelete,
}: {
  item: DocumentListItem;
  view: "active" | "trash";
  menuOpen: boolean;
  menuRef?: RefObject<HTMLDivElement | null>;
  pending: boolean;
  onToggleMenu: () => void;
  onStartRename: () => void;
  onMoveToTrash: () => void;
  onRestore: () => void;
  onStartDelete: () => void;
}) {
  const rowContent = (
    <>
      <span
        className={`flex size-12 shrink-0 items-center justify-center rounded-xl border ${
          view === "active"
            ? "border-[#dbe8fe] bg-[#eff5ff] text-brand"
            : "border-[#e2e8f0] bg-[#f1f5f9] text-[#778293]"
        }`}
      >
        <DocumentIcon />
      </span>
      <span className="min-w-0 flex-1">
        <strong className="block truncate text-base font-semibold text-[#334155] group-hover:text-brand">
          {item.title}
        </strong>
        <span className="mt-0.5 block truncate text-sm text-[#64748b]">
          {item.fileName}
        </span>
      </span>
      <span className="hidden shrink-0 text-right text-sm leading-5 text-[#64748b] sm:block">
        <span className="block">
          {formatDate(
            view === "trash"
              ? (item.deletedAt ?? item.updatedAt)
              : item.updatedAt,
          )}
        </span>
        <span>{formatSize(item.size)}</span>
      </span>
    </>
  );

  return (
    <li className="relative flex min-w-0 items-center border-b border-[#f1f5f9] last:border-b-0 hover:bg-[#f8fafc]">
      {view === "active" ? (
        <Link
          href={`/editor/${item.id}`}
          prefetch={true}
          aria-label={`Open ${item.title}`}
          onMouseEnter={() => prefetchDocument(item.id)}
          onFocus={() => prefetchDocument(item.id)}
          onTouchStart={() => prefetchDocument(item.id)}
          className="group flex min-w-0 flex-1 items-center gap-4 px-4 py-4 focus-visible:outline-2 focus-visible:outline-brand sm:px-5 sm:py-5"
        >
          {rowContent}
        </Link>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-4 px-4 py-4 sm:px-5 sm:py-5">
          {rowContent}
        </div>
      )}
      <div ref={menuOpen ? menuRef : undefined} className="relative mr-3 shrink-0 sm:mr-5">
        <button
          type="button"
          aria-label={`More options for ${item.title}`}
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          onClick={onToggleMenu}
          disabled={pending}
          className="flex size-9 items-center justify-center rounded-lg text-[#94a3b8] hover:bg-[#f1f5f9] focus-visible:outline-2 focus-visible:outline-brand disabled:opacity-50"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="currentColor"
            className="size-5"
          >
            <circle cx="12" cy="5" r="1.7" />
            <circle cx="12" cy="12" r="1.7" />
            <circle cx="12" cy="19" r="1.7" />
          </svg>
        </button>
        {menuOpen ? (
          <div
            role="menu"
            aria-label={`Options for ${item.title}`}
            className="absolute right-0 top-full z-20 mt-1 min-w-44 rounded-lg border border-[#dfe3ea] bg-white p-1 shadow-lg"
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const buttons = Array.from(
                  event.currentTarget.querySelectorAll<HTMLButtonElement>(
                    "button",
                  ),
                );
                const index = buttons.indexOf(
                  document.activeElement as HTMLButtonElement,
                );
                buttons[
                  (index +
                    (event.key === "ArrowDown" ? 1 : buttons.length - 1)) %
                    buttons.length
                ]?.focus();
              }
            }}
          >
            {view === "active" ? (
              <>
                <button
                  role="menuitem"
                  type="button"
                  onClick={onStartRename}
                  className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-[#f2f5fa] focus:bg-[#f2f5fa]"
                >
                  Rename
                </button>
                <button
                  role="menuitem"
                  type="button"
                  onClick={onMoveToTrash}
                  className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-[#f2f5fa] focus:bg-[#f2f5fa]"
                >
                  Move to Trash
                </button>
              </>
            ) : (
              <>
                <button
                  role="menuitem"
                  type="button"
                  onClick={onRestore}
                  className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-[#f2f5fa] focus:bg-[#f2f5fa]"
                >
                  Restore
                </button>
                <button
                  role="menuitem"
                  type="button"
                  onClick={onStartDelete}
                  className="block w-full rounded-md px-3 py-2 text-left text-sm text-[#a34141] hover:bg-[#fff3f3] focus:bg-[#fff3f3]"
                >
                  Delete forever
                </button>
              </>
            )}
          </div>
        ) : null}
      </div>
    </li>
  );
}
