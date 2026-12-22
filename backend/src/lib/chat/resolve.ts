import type { EditBatch, Snapshot } from "./contracts";
import type { EditIntent, IntentOperation } from "./intent";
import {
  clampHeading,
  clampLineSpacing,
  clampPoint,
  normalizeAlignment,
  normalizeColor,
  normalizeFontSize,
  normalizeList,
  normalizeUnderline,
  snapHighlightColor,
  type ValidList,
} from "./resolveFormat";
import { selectTargetSpans, snippet, type MatchSpan } from "./resolveMatch";

export type CanonicalOp = EditBatch["operations"][number];

export type ResolvedOp =
  | CanonicalOp
  | {
      type: "insertParagraph";
      id: string;
      afterId: string | null;
      text: string;
      heading?: number | null;
      list?: "none" | "bullet" | "number" | null;
    };

export type ResolveErrorCode =
  | "FIND_NOT_FOUND"
  | "FIND_AMBIGUOUS"
  | "UNKNOWN_PARAGRAPH"
  | "NO_SELECTION"
  | "EMPTY_OP"
  | "INVALID_VALUE";

export type ResolveError = {
  code: ResolveErrorCode;
  opIndex: number;
  message: string;
  paragraphId?: string;
  candidates?: Array<{ paragraphId: string; index: number; context: string }>;
};

export type ResolveResult = {
  operations: ResolvedOp[];
  errors: ResolveError[];
  noOpCount: number;
  summaries: string[];
};



function isRangeCovered(
  runs: Array<{ start: number; end: number }>,
  start: number,
  end: number,
): boolean {
  const sorted = runs
    .filter((r) => r.end > start && r.start < end)
    .sort((a, b) => a.start - b.start);
  let covered = start;
  for (const r of sorted) {
    if (r.start > covered) return false;
    covered = Math.max(covered, r.end);
  }
  return covered >= end;
}

function isFormatTextNoOp(
  p: Snapshot["paragraphs"][number],
  op: Extract<CanonicalOp, { type: "formatText" }>,
): boolean {
  for (const key of ["bold", "italic"] as const) {
    if (op[key] === null) continue;
    const active = p.marks.filter((m) => m[key] && m.end > op.start && m.start < op.end);
    if (op[key]) {
      if (!isRangeCovered(active, op.start, op.end)) return false;
    } else if (active.length > 0) {
      return false;
    }
  }

  const fontKeys = [
    "name",
    "size",
    "color",
    "underline",
    "highlightColor",
    "strikeThrough",
    "subscript",
    "superscript",
  ] as const;
  for (const key of fontKeys) {
    const requested = op[key];
    if (requested === undefined) continue;
    const runs = p.formatting ?? [];
    const isCleared =
      requested === null ||
      requested === false ||
      (key === "underline" && requested === "None");
    const matches = (value: string | number | boolean | null | undefined) => {
      if (key === "underline" && requested === "None") {
        return value === undefined || value === null || value === "None";
      }
      if (typeof requested === "string" && key !== "name" && key !== "underline") {
        return typeof value === "string" && value.toUpperCase() === requested.toUpperCase();
      }
      return (value ?? (typeof requested === "boolean" ? false : null)) === requested;
    };
    if (isCleared) {
      if (runs.some((r) => r.end > op.start && r.start < op.end && !matches(r.font[key]))) {
        return false;
      }
    } else {
      const matching = runs.filter(
        (r) => r.end > op.start && r.start < op.end && matches(r.font[key]),
      );
      if (!isRangeCovered(matching, op.start, op.end)) return false;
    }
  }
  return true;
}

function isFormatParagraphNoOp(
  p: Snapshot["paragraphs"][number],
  op: Extract<CanonicalOp, { type: "formatParagraph" }>,
): boolean {
  if (op.heading !== null && p.heading !== op.heading) return false;
  if (op.list !== null && p.list !== op.list) return false;
  const pf = p.paragraphFormat;
  if (op.alignment !== undefined && pf?.alignment !== op.alignment) return false;
  if (op.widowControl !== undefined && pf?.widowControl !== op.widowControl) return false;
  const numericKeys = [
    "firstLineIndent",
    "leftIndent",
    "rightIndent",
    "lineSpacing",
    "spaceBefore",
    "spaceAfter",
  ] as const;
  for (const key of numericKeys) {
    const requested = op[key];
    if (requested === undefined) continue;
    const actual = pf?.[key];
    if (typeof actual !== "number" || Math.abs(actual - requested) > 0.06) return false;
  }
  return true;
}

function makeUniqueId(
  turnId: string,
  counter: { value: number },
  usedIds: Set<string>,
): string {
  const prefix = turnId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) || "ins";
  while (true) {
    counter.value++;
    const candidate = `p-${prefix}-${counter.value}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
  }
}

export function resolveIntent(
  intent: EditIntent,
  snapshot: Snapshot,
  turnId: string,
): ResolveResult {
  const operations: ResolvedOp[] = [];
  const errors: ResolveError[] = [];
  const summaries: string[] = [];
  let noOpCount = 0;

  const paraMap = new Map(snapshot.paragraphs.map((p) => [p.id, p]));
  const usedIds = new Set(snapshot.paragraphs.map((p) => p.id));
  const idCounter = { value: 0 };

  for (let i = 0; i < intent.operations.length; i++) {
    const op: IntentOperation = intent.operations[i];

    if (op.type === "deleteParagraph") {
      const p = paraMap.get(op.paragraphId);
      if (!p) {
        errors.push({
          code: "UNKNOWN_PARAGRAPH",
          opIndex: i,
          paragraphId: op.paragraphId,
          message: `Paragraph "${op.paragraphId}" does not exist in the current snapshot.`,
        });
        continue;
      }
      operations.push({
        type: "deleteParagraph",
        paragraphId: p.id,
        expectedText: p.text,
      });
      summaries.push(`Deleted paragraph ${p.id}`);
      continue;
    }

    if (op.type === "replaceParagraph") {
      const p = paraMap.get(op.paragraphId);
      if (!p) {
        errors.push({
          code: "UNKNOWN_PARAGRAPH",
          opIndex: i,
          paragraphId: op.paragraphId,
          message: `Paragraph "${op.paragraphId}" does not exist in the current snapshot.`,
        });
        continue;
      }
      const lines = op.text.split(/\r?\n/);
      const firstLine = lines[0];
      if (lines.length === 1 && firstLine === p.text) {
        noOpCount++;
        continue;
      }
      if (firstLine !== p.text) {
        operations.push({
          type: "replaceParagraph",
          paragraphId: p.id,
          expectedText: p.text,
          text: firstLine,
        });
        summaries.push(`Rewrote paragraph ${p.id}`);
      }
      let afterId: string = p.id;
      for (let l = 1; l < lines.length; l++) {
        const newId = makeUniqueId(turnId, idCounter, usedIds);
        operations.push({
          type: "insertParagraph",
          id: newId,
          afterId,
          text: lines[l],
        });
        afterId = newId;
      }
      if (lines.length > 1) {
        summaries.push(`Inserted ${lines.length - 1} paragraph(s) after ${p.id}`);
      }
      continue;
    }

    if (op.type === "insertParagraphs") {
      if (op.afterId !== null && !paraMap.has(op.afterId)) {
        errors.push({
          code: "UNKNOWN_PARAGRAPH",
          opIndex: i,
          paragraphId: op.afterId,
          message: `Insertion anchor "${op.afterId}" does not exist in the current snapshot.`,
        });
        continue;
      }
      let afterId: string | null = op.afterId;
      let insertedCount = 0;
      for (const item of op.paragraphs) {
        const lines = item.text.split(/\r?\n/);
        const heading =
          item.heading !== undefined ? clampHeading(item.heading) : null;
        let list: ValidList | null = null;
        if (item.list !== undefined) {
          const norm = normalizeList(item.list);
          if (!norm) {
            errors.push({
              code: "INVALID_VALUE",
              opIndex: i,
              message: `Unknown list style "${item.list}". Use "bullet", "number", or "none".`,
            });
            continue;
          }
          list = norm;
        }
        for (const line of lines) {
          const newId = makeUniqueId(turnId, idCounter, usedIds);
          operations.push({
            type: "insertParagraph",
            id: newId,
            afterId,
            text: line,
          });
          if (heading !== null && heading > 0) {
            operations.push({
              type: "formatParagraph",
              paragraphId: newId,
              expectedText: line,
              heading,
              list: null,
            });
          }
          if (list !== null && list !== "none") {
            operations.push({
              type: "formatParagraph",
              paragraphId: newId,
              expectedText: line,
              heading: null,
              list,
            });
          }
          afterId = newId;
          insertedCount++;
        }
      }
      if (insertedCount > 0) {
        summaries.push(
          `Inserted ${insertedCount} paragraph(s)${op.afterId ? ` after ${op.afterId}` : " at start"}`,
        );
      }
      continue;
    }

    if (op.type === "replaceText") {
      const spans = selectTargetSpans(op.target, op.paragraphId, snapshot, i, errors);
      if (!spans) continue;
      // Group spans by paragraph so multiple matches in the same paragraph become a single
      // safe replaceParagraph rewrite (applied right-to-left) instead of conflicting offsets.
      const byParagraph = new Map<string, MatchSpan[]>();
      for (const s of spans) {
        const group = byParagraph.get(s.paragraphId) ?? [];
        group.push(s);
        byParagraph.set(s.paragraphId, group);
      }
      for (const [pid, group] of byParagraph) {
        const p = paraMap.get(pid)!;
        const lines = op.replaceWith.split(/\r?\n/);
        if (group.length === 1 && lines.length === 1) {
          const span = group[0];
          if (p.text.slice(span.start, span.end) === op.replaceWith) {
            noOpCount++;
            continue;
          }
          operations.push({
            type: "replaceText",
            paragraphId: p.id,
            expectedText: p.text,
            start: span.start,
            end: span.end,
            text: op.replaceWith,
          });
          summaries.push(`Updated text in ${p.id}`);
          continue;
        }
        // Multiple matches in one paragraph or multiline replacement: compute exact resulting text.
        const sorted = [...group].sort((a, b) => b.start - a.start);
        let rewritten = p.text;
        for (const span of sorted) {
          rewritten =
            rewritten.slice(0, span.start) + op.replaceWith + rewritten.slice(span.end);
        }
        const resultLines = rewritten.split(/\r?\n/);
        if (resultLines.length === 1 && resultLines[0] === p.text) {
          noOpCount++;
          continue;
        }
        if (resultLines[0] !== p.text) {
          operations.push({
            type: "replaceParagraph",
            paragraphId: p.id,
            expectedText: p.text,
            text: resultLines[0],
          });
        }
        let afterId: string = p.id;
        for (let l = 1; l < resultLines.length; l++) {
          const newId = makeUniqueId(turnId, idCounter, usedIds);
          operations.push({
            type: "insertParagraph",
            id: newId,
            afterId,
            text: resultLines[l],
          });
          afterId = newId;
        }
        summaries.push(`Replaced ${group.length} match(es) in ${p.id}`);
      }
      continue;
    }

    if (op.type === "formatText") {
      const spans = selectTargetSpans(op.target, op.paragraphId, snapshot, i, errors);
      if (!spans) continue;

      const bold = op.bold === undefined ? null : op.bold;
      const italic = op.italic === undefined ? null : op.italic;
      const extra: Partial<Extract<CanonicalOp, { type: "formatText" }>> = {};
      let invalid = false;

      if (op.name !== undefined) {
        const trimmed = op.name.trim();
        if (trimmed) extra.name = trimmed.slice(0, 100);
      }
      if (op.size !== undefined) {
        const norm = normalizeFontSize(op.size);
        if (norm !== null) extra.size = norm;
      }
      if (op.color !== undefined) {
        const norm = normalizeColor(op.color);
        if (!norm) {
          errors.push({
            code: "INVALID_VALUE",
            opIndex: i,
            message: `Invalid color "${op.color}". Use #RRGGBB.`,
          });
          invalid = true;
        } else {
          extra.color = norm;
        }
      }
      if (op.underline !== undefined) {
        const norm = normalizeUnderline(op.underline);
        if (!norm) {
          errors.push({
            code: "INVALID_VALUE",
            opIndex: i,
            message: `Invalid underline style "${String(op.underline)}".`,
          });
          invalid = true;
        } else {
          extra.underline = norm;
        }
      }
      if (op.highlightColor !== undefined) {
        const norm = snapHighlightColor(op.highlightColor);
        if (norm === undefined) {
          errors.push({
            code: "INVALID_VALUE",
            opIndex: i,
            message: `Invalid highlight color "${String(op.highlightColor)}".`,
          });
          invalid = true;
        } else {
          extra.highlightColor = norm;
        }
      }
      if (op.strikeThrough !== undefined) extra.strikeThrough = op.strikeThrough;
      if (op.subscript !== undefined) extra.subscript = op.subscript;
      if (op.superscript !== undefined) extra.superscript = op.superscript;
      if (extra.subscript === true && extra.superscript === true) {
        errors.push({
          code: "INVALID_VALUE",
          opIndex: i,
          message: "Text cannot be both subscript and superscript.",
        });
        invalid = true;
      }
      if (invalid) continue;

      if (bold === null && italic === null && Object.keys(extra).length === 0) {
        errors.push({
          code: "EMPTY_OP",
          opIndex: i,
          message: "formatText must specify at least one formatting property.",
        });
        continue;
      }

      for (const span of spans) {
        const p = paraMap.get(span.paragraphId)!;
        if (span.start === span.end) {
          errors.push({
            code: "EMPTY_OP",
            opIndex: i,
            paragraphId: p.id,
            message: "Cannot apply character formatting to an empty selection range.",
          });
          continue;
        }
        const candidate: Extract<CanonicalOp, { type: "formatText" }> = {
          type: "formatText",
          paragraphId: p.id,
          expectedText: p.text,
          start: span.start,
          end: span.end,
          bold,
          italic,
          ...extra,
        };
        if (isFormatTextNoOp(p, candidate)) {
          noOpCount++;
          continue;
        }
        operations.push(candidate);
        summaries.push(`Formatted text in ${p.id}`);
      }
      continue;
    }

    if (op.type === "formatParagraph") {
      const p = paraMap.get(op.paragraphId);
      if (!p) {
        errors.push({
          code: "UNKNOWN_PARAGRAPH",
          opIndex: i,
          paragraphId: op.paragraphId,
          message: `Paragraph "${op.paragraphId}" does not exist in the current snapshot.`,
        });
        continue;
      }

      const heading =
        op.heading === undefined || op.heading === null ? null : clampHeading(op.heading);
      let list: ValidList | null = null;
      if (op.list !== undefined && op.list !== null) {
        const norm = normalizeList(op.list);
        if (!norm) {
          errors.push({
            code: "INVALID_VALUE",
            opIndex: i,
            paragraphId: p.id,
            message: `Unknown list style "${op.list}". Use "bullet", "number", or "none".`,
          });
          continue;
        }
        list = norm;
      }

      const extra: Partial<Extract<CanonicalOp, { type: "formatParagraph" }>> = {};
      if (op.alignment !== undefined) {
        const norm = normalizeAlignment(op.alignment);
        if (!norm) {
          errors.push({
            code: "INVALID_VALUE",
            opIndex: i,
            paragraphId: p.id,
            message: `Invalid alignment "${op.alignment}". Use Left, Centered, Right, or Justified.`,
          });
          continue;
        }
        extra.alignment = norm;
      }
      if (op.firstLineIndent !== undefined) {
        const v = clampPoint(op.firstLineIndent);
        if (v !== null) extra.firstLineIndent = v;
      }
      if (op.leftIndent !== undefined) {
        const v = clampPoint(op.leftIndent);
        if (v !== null) extra.leftIndent = v;
      }
      if (op.rightIndent !== undefined) {
        const v = clampPoint(op.rightIndent);
        if (v !== null) extra.rightIndent = v;
      }
      if (op.lineSpacing !== undefined) {
        const v = clampLineSpacing(op.lineSpacing);
        if (v !== null) extra.lineSpacing = v;
      }
      if (op.spaceBefore !== undefined) {
        const v = clampPoint(op.spaceBefore);
        if (v !== null) extra.spaceBefore = v;
      }
      if (op.spaceAfter !== undefined) {
        const v = clampPoint(op.spaceAfter);
        if (v !== null) extra.spaceAfter = v;
      }
      if (op.widowControl !== undefined) extra.widowControl = op.widowControl;

      const hasNonList = heading !== null || Object.keys(extra).length > 0;
      if (!hasNonList && list === null) {
        errors.push({
          code: "EMPTY_OP",
          opIndex: i,
          paragraphId: p.id,
          message: "formatParagraph must specify at least one property to change.",
        });
        continue;
      }

      if (hasNonList) {
        const nonListOp: Extract<CanonicalOp, { type: "formatParagraph" }> = {
          type: "formatParagraph",
          paragraphId: p.id,
          expectedText: p.text,
          heading,
          list: null,
          ...extra,
        };
        if (isFormatParagraphNoOp(p, nonListOp)) {
          noOpCount++;
        } else {
          operations.push(nonListOp);
          summaries.push(`Formatted paragraph ${p.id}`);
        }
      }

      if (list !== null) {
        const listOp: Extract<CanonicalOp, { type: "formatParagraph" }> = {
          type: "formatParagraph",
          paragraphId: p.id,
          expectedText: p.text,
          heading: null,
          list,
        };
        if (isFormatParagraphNoOp(p, listOp)) {
          noOpCount++;
        } else {
          operations.push(listOp);
          summaries.push(`Set list style (${list}) on ${p.id}`);
        }
      }
    }
  }

  return { operations, errors, noOpCount, summaries };
}
