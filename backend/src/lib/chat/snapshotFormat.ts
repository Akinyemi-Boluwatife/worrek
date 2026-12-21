import type { Snapshot } from "./contracts";

export const OUTLINE_CHAR_THRESHOLD = 60_000;

function formatParagraphTag(p: Snapshot["paragraphs"][number]): string {
  const parts: string[] = [p.id];
  if (p.heading > 0) parts.push(`H${p.heading}`);
  if (p.list === "bullet") parts.push("•");
  else if (p.list === "number") parts.push("1.");
  return `[${parts.join("|")}]`;
}

function quoteSnippet(text: string, maxLen = 40): string {
  const single = text.replace(/\n/g, "\\n");
  if (single.length <= maxLen) return JSON.stringify(single);
  return JSON.stringify(`${single.slice(0, maxLen - 1)}…`);
}

function formatInlineRuns(p: Snapshot["paragraphs"][number]): string[] {
  const details: string[] = [];
  for (const m of p.marks) {
    const flags: string[] = [];
    if (m.bold) flags.push("b");
    if (m.italic) flags.push("i");
    if (!flags.length) continue;
    details.push(`${flags.join("+")}:${quoteSnippet(p.text.slice(m.start, m.end))}`);
  }
  for (const run of p.formatting ?? []) {
    const entries = Object.entries(run.font).filter(
      ([, v]) => v !== undefined && v !== null,
    );
    if (!entries.length) continue;
    const props = entries.map(([k, v]) => `${k}=${v}`).join(",");
    details.push(`${props}:${quoteSnippet(p.text.slice(run.start, run.end))}`);
  }
  return details;
}

function formatParagraphProps(p: Snapshot["paragraphs"][number]): string {
  const pf = p.paragraphFormat;
  if (!pf) return "";
  const items: string[] = [];
  if (pf.alignment && pf.alignment !== "Unknown") items.push(`align=${pf.alignment}`);
  if (pf.firstLineIndent !== undefined && pf.firstLineIndent !== null)
    items.push(`first=${pf.firstLineIndent}`);
  if (pf.leftIndent !== undefined && pf.leftIndent !== null)
    items.push(`left=${pf.leftIndent}`);
  if (pf.rightIndent !== undefined && pf.rightIndent !== null)
    items.push(`right=${pf.rightIndent}`);
  if (pf.lineSpacing !== undefined && pf.lineSpacing !== null)
    items.push(`line=${pf.lineSpacing}`);
  if (pf.spaceBefore !== undefined && pf.spaceBefore !== null)
    items.push(`before=${pf.spaceBefore}`);
  if (pf.spaceAfter !== undefined && pf.spaceAfter !== null)
    items.push(`after=${pf.spaceAfter}`);
  if (pf.widowControl !== undefined && pf.widowControl !== null)
    items.push(`widow=${pf.widowControl}`);
  return items.join(" ");
}

function formatFullParagraph(p: Snapshot["paragraphs"][number]): string {
  const escaped = p.text.replace(/\r?\n/g, "\\n");
  const lines = [`${formatParagraphTag(p)} ${escaped}`];
  const inline = formatInlineRuns(p);
  if (inline.length) {
    lines.push(`  fmt: ${inline.slice(0, 12).join("; ")}${inline.length > 12 ? "; ..." : ""}`);
  }
  const para = formatParagraphProps(p);
  if (para) {
    lines.push(`  para: ${para}`);
  }
  return lines.join("\n");
}

function formatSelectionLine(snapshot: Snapshot): string {
  const s = snapshot.selection;
  if (!s) return "Selection: none";
  const p = snapshot.paragraphs.find((item) => item.id === s.paragraphId);
  if (!p) return "Selection: none";
  if (s.start === s.end) {
    const context = p.text.slice(Math.max(0, s.start - 20), Math.min(p.text.length, s.start + 20));
    return `Selection: caret in ${s.paragraphId} near ${quoteSnippet(context, 40)}`;
  }
  const selected = p.text.slice(s.start, s.end);
  return `Selection: ${s.paragraphId} ${quoteSnippet(selected, 120)}`;
}

export function formatSnapshotForPrompt(snapshot: Snapshot, title?: string): string {
  const totalChars = snapshot.paragraphs.reduce((acc, p) => acc + p.text.length, 0);
  const header = [
    `Document: ${title ?? "Untitled"}`,
    `Revision: ${snapshot.revision} | Paragraphs: ${snapshot.paragraphs.length} | Chars: ${totalChars}`,
    formatSelectionLine(snapshot),
  ];

  if (totalChars <= OUTLINE_CHAR_THRESHOLD) {
    const body = snapshot.paragraphs.map(formatFullParagraph);
    return [...header, "", ...body].join("\n");
  }

  // Outline mode for large documents: headings + 80-char previews + full ±5 paragraphs around selection.
  const selectedIdx = snapshot.selection
    ? snapshot.paragraphs.findIndex((p) => p.id === snapshot.selection?.paragraphId)
    : -1;
  const lines = [
    ...header,
    "Mode: outline (document exceeds 60,000 chars; use findText or readParagraphs to inspect full text).",
    "",
  ];
  let skipped = 0;
  for (let i = 0; i < snapshot.paragraphs.length; i++) {
    const p = snapshot.paragraphs[i];
    const nearSelection = selectedIdx >= 0 && Math.abs(i - selectedIdx) <= 5;
    if (nearSelection) {
      if (skipped > 0) {
        lines.push(`... (${skipped} paragraphs omitted; use readParagraphs)`);
        skipped = 0;
      }
      lines.push(formatFullParagraph(p));
      continue;
    }
    if (p.heading > 0 || i < 5 || i >= snapshot.paragraphs.length - 3) {
      if (skipped > 0) {
        lines.push(`... (${skipped} paragraphs omitted; use readParagraphs)`);
        skipped = 0;
      }
      const preview = p.text.replace(/\r?\n/g, "\\n").slice(0, 80);
      const ellipsis = p.text.length > 80 ? "…" : "";
      lines.push(`${formatParagraphTag(p)} ${preview}${ellipsis}`);
      continue;
    }
    skipped++;
  }
  if (skipped > 0) {
    lines.push(`... (${skipped} paragraphs omitted; use readParagraphs)`);
  }
  return lines.join("\n");
}

export function searchSnapshotText(
  snapshot: Snapshot,
  query: string,
  opts?: {
    offset?: number;
    limit?: number;
    matchCase?: boolean;
    matchWholeWord?: boolean;
  },
) {
  const trimmed = query.trim();
  const offset = opts?.offset ?? 0;
  const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
  const matchCase = opts?.matchCase ?? false;
  const matchWholeWord = opts?.matchWholeWord ?? false;

  const allMatches: Array<{
    paragraphId: string;
    start: number;
    end: number;
    context: string;
  }> = [];

  if (trimmed.length > 0) {
    const needle = matchCase ? trimmed : trimmed.toLocaleLowerCase();
    const isWordChar = (ch: string | undefined) =>
      Boolean(ch && /[\p{L}\p{N}_]/u.test(ch));

    for (const p of snapshot.paragraphs) {
      const hay = matchCase ? p.text : p.text.toLocaleLowerCase();
      let from = 0;
      while (from <= hay.length - needle.length) {
        const idx = hay.indexOf(needle, from);
        if (idx === -1) break;
        const end = idx + needle.length;
        from = idx + Math.max(1, needle.length);
        if (matchWholeWord) {
          const prev = idx > 0 ? p.text[idx - 1] : undefined;
          const next = end < p.text.length ? p.text[end] : undefined;
          if (isWordChar(prev) || isWordChar(next)) continue;
        }
        const ctxStart = Math.max(0, idx - 40);
        const ctxEnd = Math.min(p.text.length, end + 40);
        allMatches.push({
          paragraphId: p.id,
          start: idx,
          end,
          context: p.text.slice(ctxStart, ctxEnd).slice(0, 200),
        });
      }
    }
  }

  const page = allMatches.slice(offset, offset + limit);
  const truncated = offset + page.length < allMatches.length;
  return {
    type: "findText" as const,
    query: trimmed.slice(0, 200),
    totalMatches: allMatches.length,
    offset,
    matches: page,
    nextOffset: truncated ? offset + page.length : null,
    truncated,
  };
}

export function readSnapshotParagraphs(
  snapshot: Snapshot,
  fromId: string,
  count = 20,
) {
  const safeCount = Math.min(Math.max(count, 1), 100);
  const startIndex = snapshot.paragraphs.findIndex((p) => p.id === fromId);
  if (startIndex === -1) {
    return {
      found: false as const,
      error: `Paragraph "${fromId}" was not found.`,
      paragraphs: [] as Array<{ id: string; text: string; heading: number; list: string }>,
      nextFromId: null as string | null,
    };
  }
  const slice = snapshot.paragraphs.slice(startIndex, startIndex + safeCount);
  const nextIndex = startIndex + slice.length;
  return {
    found: true as const,
    paragraphs: slice.map((p) => ({
      id: p.id,
      formatted: formatFullParagraph(p),
      text: p.text,
      heading: p.heading,
      list: p.list,
    })),
    nextFromId:
      nextIndex < snapshot.paragraphs.length ? snapshot.paragraphs[nextIndex].id : null,
  };
}
