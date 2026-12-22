import type { AppliedChangeCard } from "@/_lib/chatClient";
import { BADGE_STYLES } from "./chatHelpers";

export function ChatAppliedCard({
  card,
  onUndo,
}: {
  card: AppliedChangeCard;
  onUndo: () => void;
}) {
  return (
    <div className="space-y-2.5">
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
              onClick={onUndo}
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
            <span className="leading-snug break-words">{card.summary}</span>
          </div>
          <p className="text-[11.5px] text-slate-500">Saved automatically.</p>
        </div>
      </div>
    </div>
  );
}
