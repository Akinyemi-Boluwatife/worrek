import type { EditBatch, Snapshot } from "./contracts";
import type { EditIntent, EditTarget, IntentOperation } from "./intent";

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

const WORD_HIGHLIGHTS: Array<{ hex: string; r: number; g: number; b: number }> = [
  "#FFFF00",
  "#00FF00",
  "#00FFFF",
  "#FF00FF",
  "#0000FF",
  "#FF0000",
  "#000080",
  "#008080",
  "#008000",
  "#800080",
  "#800000",
  "#808000",
  "#808080",
  "#C0C0C0",
  "#000000",
  "#FFFFFF",
].map((hex) => ({
  hex,
  r: Number.parseInt(hex.slice(1, 3), 16),
  g: Number.parseInt(hex.slice(3, 5), 16),
  b: Number.parseInt(hex.slice(5, 7), 16),
}));

const NAMED_COLORS: Record<string, string> = {
  black: "#000000",
  white: "#FFFFFF",
  red: "#FF0000",
  green: "#008000",
  lime: "#00FF00",
  blue: "#0000FF",
  yellow: "#FFFF00",
  cyan: "#00FFFF",
  aqua: "#00FFFF",
  magenta: "#FF00FF",
  purple: "#800080",
  navy: "#000080",
  teal: "#008080",
  maroon: "#800000",
  olive: "#808000",
  gray: "#808080",
  grey: "#808080",
  silver: "#C0C0C0",
  orange: "#FFA500",
};

const VALID_UNDERLINES = [
  "None",
  "Single",
  "Word",
  "Double",
  "Thick",
  "Dotted",
  "DottedHeavy",
  "DashLine",
  "DashLineHeavy",
  "DashLineLong",
  "DashLineLongHeavy",
  "DotDashLine",
  "DotDashLineHeavy",
  "TwoDotDashLine",
  "TwoDotDashLineHeavy",
  "Wave",
  "WaveHeavy",
  "WaveDouble",
] as const;

type ValidUnderline = (typeof VALID_UNDERLINES)[number];
type ValidAlignment = "Left" | "Centered" | "Right" | "Justified";
type ValidList = "none" | "bullet" | "number";

const UNDERLINE_MAP = new Map<string, ValidUnderline>(
  VALID_UNDERLINES.map((u) => [u.toLowerCase(), u]),
);

const CHAR_NORMALIZE: Record<string, string> = {
  "\u2018": "'",
  "\u2019": "'",
  "\u201A": "'",
  "\u201B": "'",
  "\u201C": '"',
  "\u201D": '"',
  "\u201E": '"',
  "\u201F": '"',
  "\u00A0": " ",
  "\u2007": " ",
  "\u202F": " ",
  "\u2009": " ",
  "\t": " ",
  "\u2013": "-",
  "\u2014": "-",
};

function normalizeColor(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const named = NAMED_COLORS[trimmed.toLowerCase()];
  if (named) return named;
  const short = /^#([0-9A-Fa-f]{3})$/.exec(trimmed);
  if (short) {
    const [r, g, b] = short[1].toUpperCase();
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const full = /^#([0-9A-Fa-f]{6})$/.exec(trimmed);
  if (full) return `#${full[1].toUpperCase()}`;
  return null;
}

function snapHighlightColor(raw: string | null): string | null | undefined {
  if (raw === null) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none" || trimmed === "clear" || trimmed === "transparent") return null;
  const hex = normalizeColor(raw);
  if (!hex) return undefined;
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  let best = WORD_HIGHLIGHTS[0];
  let bestDist = Infinity;
  for (const candidate of WORD_HIGHLIGHTS) {
    const dr = r - candidate.r;
    const dg = g - candidate.g;
    const db = b - candidate.b;
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best.hex;
}

function normalizeFontSize(size: number): number | null {
  if (!Number.isFinite(size)) return null;
  const clamped = Math.min(400, Math.max(0.5, size));
  return Math.round(clamped * 2) / 2;
}

function normalizeUnderline(raw: string | boolean | null): ValidUnderline | null {
  if (raw === null || raw === false) return "None";
  if (raw === true) return "Single";
  const key = raw.trim().toLowerCase();
  if (key === "none" || key === "clear" || key === "off" || key === "false") return "None";
  if (key === "single" || key === "solid" || key === "true") return "Single";
  return UNDERLINE_MAP.get(key) ?? null;
}

function normalizeAlignment(raw: string): ValidAlignment | null {
  const key = raw.trim().toLowerCase();
  if (key === "left" || key === "start") return "Left";
  if (key === "center" || key === "centered" || key === "centre" || key === "middle")
    return "Centered";
  if (key === "right" || key === "end") return "Right";
  if (key === "justify" || key === "justified" || key === "both") return "Justified";
  return null;
}

function normalizeList(raw: string): ValidList | null {
  const key = raw.trim().toLowerCase();
  if (
    key === "bullet" ||
    key === "bullets" ||
    key === "bulleted" ||
    key === "unordered" ||
    key === "ul" ||
    key === "disc"
  ) {
    return "bullet";
  }
  if (
    key === "number" ||
    key === "numbers" ||
    key === "numbered" ||
    key === "ordered" ||
    key === "ol" ||
    key === "decimal"
  ) {
    return "number";
  }
  if (key === "none" || key === "clear" || key === "remove" || key === "off" || key === "normal") {
    return "none";
  }
  return null;
}

function clampHeading(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.min(6, Math.max(0, Math.round(raw)));
}

function clampPoint(raw: number): number | null {
  if (!Number.isFinite(raw)) return null;
  return Math.min(720, Math.max(-720, raw));
}

function clampLineSpacing(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.min(720, raw);
}

type NormalizedString = {
  text: string;
  startMap: number[];
  endMap: number[];
};

function buildNormalized(input: string, caseInsensitive: boolean): NormalizedString {
  let out = "";
  const startMap: number[] = [];
  const endMap: number[] = [];

  // Group base code point + following combining marks so NFC matches accurately while
  // preserving exact UTF-16 code unit offsets into the original paragraph string.
  let i = 0;
  while (i < input.length) {
    const cp = input.codePointAt(i)!;
    const origStart = i;
    i += cp > 0xffff ? 2 : 1;
    while (i < input.length) {
      const nextCp = input.codePointAt(i)!;
      const nextLen = nextCp > 0xffff ? 2 : 1;
      const nextCh = input.slice(i, i + nextLen);
      if (!/^\p{M}$/u.test(nextCh)) break;
      i += nextLen;
    }
    const origEnd = i;
    let chunk = input.slice(origStart, origEnd);
    chunk = chunk.normalize("NFC");
    let mapped = "";
    for (const ch of chunk) {
      mapped += CHAR_NORMALIZE[ch] ?? ch;
    }
    if (caseInsensitive) {
      mapped = mapped.toLowerCase();
    }
    for (let k = 0; k < mapped.length; k++) {
      startMap.push(origStart);
      endMap.push(origEnd);
    }
    out += mapped;
  }

  return { text: out, startMap, endMap };
}

function findAllOccurrences(haystack: string, needle: string): Array<[number, number]> {
  if (!needle.length) return [];
  const matches: Array<[number, number]> = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    matches.push([idx, idx + needle.length]);
    pos = idx + needle.length;
  }
  return matches;
}

type MatchSpan = { paragraphId: string; start: number; end: number };

function findInParagraphs(
  paragraphs: Snapshot["paragraphs"],
  needle: string,
  matchCase = false,
): MatchSpan[] {
  if (!needle.length) return [];

  // Tier 1: exact UTF-16 match
  const exact: MatchSpan[] = [];
  for (const p of paragraphs) {
    for (const [start, end] of findAllOccurrences(p.text, needle)) {
      exact.push({ paragraphId: p.id, start, end });
    }
  }
  if (exact.length > 0) return exact;

  // Tier 2: normalized quotes / whitespace / dashes / NFC with exact UTF-16 offset map
  const normNeedle = buildNormalized(needle, false).text;
  if (normNeedle.length > 0) {
    const normalized: MatchSpan[] = [];
    for (const p of paragraphs) {
      const hay = buildNormalized(p.text, false);
      for (const [ns, ne] of findAllOccurrences(hay.text, normNeedle)) {
        normalized.push({
          paragraphId: p.id,
          start: hay.startMap[ns],
          end: hay.endMap[ne - 1],
        });
      }
    }
    if (normalized.length > 0) return normalized;
  }

  if (matchCase) return [];

  // Tier 3: case-insensitive normalized match
  const lowerNeedle = buildNormalized(needle, true).text;
  if (!lowerNeedle.length) return [];
  const insensitive: MatchSpan[] = [];
  for (const p of paragraphs) {
    const hay = buildNormalized(p.text, true);
    for (const [ns, ne] of findAllOccurrences(hay.text, lowerNeedle)) {
      insensitive.push({
        paragraphId: p.id,
        start: hay.startMap[ns],
        end: hay.endMap[ne - 1],
      });
    }
  }
  return insensitive;
}

function contextAround(text: string, start: number, end: number, radius = 40): string {
  const from = Math.max(0, start - radius);
  const to = Math.min(text.length, end + radius);
  const prefix = from > 0 ? "…" : "";
  const suffix = to < text.length ? "…" : "";
  return `${prefix}${text.slice(from, to).replace(/\r?\n/g, "\\n")}${suffix}`;
}

function snippet(text: string, maxLen = 160): string {
  const clean = text.replace(/\r?\n/g, "\\n");
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

function selectTargetSpans(
  target: EditTarget,
  paragraphId: string | undefined,
  snapshot: Snapshot,
  opIndex: number,
  errors: ResolveError[],
): MatchSpan[] | null {
  const paraMap = new Map(snapshot.paragraphs.map((p) => [p.id, p]));

  if (target === "selection") {
    if (!snapshot.selection) {
      errors.push({
        code: "NO_SELECTION",
        opIndex,
        message: "There is no active editor selection. Use a { find } target or paragraphId instead.",
      });
      return null;
    }
    return [
      {
        paragraphId: snapshot.selection.paragraphId,
        start: snapshot.selection.start,
        end: snapshot.selection.end,
      },
    ];
  }

  let scoped = snapshot.paragraphs;
  if (paragraphId !== undefined) {
    const p = paraMap.get(paragraphId);
    if (!p) {
      errors.push({
        code: "UNKNOWN_PARAGRAPH",
        opIndex,
        paragraphId,
        message: `Paragraph "${paragraphId}" does not exist in the current snapshot.`,
      });
      return null;
    }
    scoped = [p];
  }

  if ("insert" in target) {
    const insertSpec = target.insert;
    if (insertSpec === "start") {
      const p = scoped[0];
      if (!p) {
        errors.push({
          code: "UNKNOWN_PARAGRAPH",
          opIndex,
          message: "Document has no paragraphs.",
        });
        return null;
      }
      return [{ paragraphId: p.id, start: 0, end: 0 }];
    }
    if (insertSpec === "end") {
      const p = scoped[scoped.length - 1];
      if (!p) {
        errors.push({
          code: "UNKNOWN_PARAGRAPH",
          opIndex,
          message: "Document has no paragraphs.",
        });
        return null;
      }
      return [{ paragraphId: p.id, start: p.text.length, end: p.text.length }];
    }
    const anchorText = "after" in insertSpec ? insertSpec.after : insertSpec.before;
    const isAfter = "after" in insertSpec;
    const matches = findInParagraphs(scoped, anchorText, false);
    if (matches.length === 0) {
      const detail =
        scoped.length === 1
          ? ` Current text of ${scoped[0].id}: "${snippet(scoped[0].text)}".`
          : "";
      errors.push({
        code: "FIND_NOT_FOUND",
        opIndex,
        paragraphId,
        message: `Could not find insertion anchor "${anchorText}".${detail}`,
      });
      return null;
    }
    if (matches.length > 1) {
      errors.push({
        code: "FIND_AMBIGUOUS",
        opIndex,
        paragraphId,
        message: `Insertion anchor "${anchorText}" matched ${matches.length} places. Specify paragraphId or a longer phrase.`,
        candidates: matches.slice(0, 8).map((m, idx) => ({
          paragraphId: m.paragraphId,
          index: idx + 1,
          context: contextAround(paraMap.get(m.paragraphId)!.text, m.start, m.end),
        })),
      });
      return null;
    }
    const pos = isAfter ? matches[0].end : matches[0].start;
    return [{ paragraphId: matches[0].paragraphId, start: pos, end: pos }];
  }

  // { find, occurrence?, matchCase? }
  const matches = findInParagraphs(scoped, target.find, target.matchCase ?? false);
  if (matches.length === 0) {
    const detail =
      scoped.length === 1
        ? ` Current text of ${scoped[0].id}: "${snippet(scoped[0].text)}".`
        : "";
    errors.push({
      code: "FIND_NOT_FOUND",
      opIndex,
      paragraphId,
      message: `Could not find "${target.find}".${detail}`,
    });
    return null;
  }

  const occurrence = target.occurrence;
  if (occurrence === "all") return matches;
  if (occurrence === "first") return [matches[0]];
  if (occurrence === "last") return [matches[matches.length - 1]];
  if (typeof occurrence === "number") {
    if (occurrence > matches.length) {
      errors.push({
        code: "FIND_NOT_FOUND",
        opIndex,
        paragraphId,
        message: `Requested occurrence ${occurrence} of "${target.find}", but only ${matches.length} match(es) exist.`,
      });
      return null;
    }
    return [matches[occurrence - 1]];
  }
  if (matches.length > 1) {
    errors.push({
      code: "FIND_AMBIGUOUS",
      opIndex,
      paragraphId,
      message: `"${target.find}" matched ${matches.length} places. Specify occurrence (1..${matches.length}, "first", "last", or "all"), paragraphId, or a longer unique phrase.`,
      candidates: matches.slice(0, 8).map((m, idx) => ({
        paragraphId: m.paragraphId,
        index: idx + 1,
        context: contextAround(paraMap.get(m.paragraphId)!.text, m.start, m.end),
      })),
    });
    return null;
  }
  return [matches[0]];
}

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
