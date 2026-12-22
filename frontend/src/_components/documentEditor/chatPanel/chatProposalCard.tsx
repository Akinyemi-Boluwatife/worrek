import {
  BADGE_STYLES,
  operationBadge,
  operationDescription,
  type PendingEditState,
} from "./chatHelpers";

export function ChatProposalCard({
  pending,
  receipt,
  error,
  busy,
  onAcknowledge,
  onDismiss,
}: {
  pending: PendingEditState;
  receipt: Record<string, unknown> | null;
  error: string;
  busy: boolean;
  onAcknowledge: (choice: "apply" | "reject") => void;
  onDismiss: () => void;
}) {
  return (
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
          {pending.edit.batch.operations.length === 1 ? "change" : "changes"}
        </span>
      </div>
      <div className="space-y-2.5 px-3.5 py-2.5 text-[12.5px]">
        {receipt?.status === "applied" ? (
          <p className="text-slate-600">Applied in the editor. Confirming…</p>
        ) : null}
        {pending.recovered ? (
          <p className="text-slate-600">
            This suggestion was left pending when the editor closed. Dismiss it
            to continue chatting.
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
                          .filter((color): color is string => Boolean(color))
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
              onClick={() => onAcknowledge("apply")}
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
              onClick={() => onAcknowledge("reject")}
              disabled={busy}
              className="cursor-pointer rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-wait disabled:opacity-55"
            >
              {pending.recovered ? "Dismiss" : "Reject"}
            </button>
          ) : null}
          {receipt ? (
            <button
              type="button"
              onClick={onDismiss}
              disabled={busy}
              className="cursor-pointer rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-[12px] font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-wait disabled:opacity-55"
            >
              Dismiss
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
