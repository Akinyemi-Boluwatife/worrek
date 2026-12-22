import type { Snapshot } from "./contracts";
import type { EditTarget } from "./intent";
import type { ResolveError } from "./resolve";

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

type NormalizedString = {
  text: string;
  startMap: number[];
  endMap: number[];
};

export type MatchSpan = { paragraphId: string; start: number; end: number };

function buildNormalized(
  input: string,
  caseInsensitive: boolean,
): NormalizedString {
  let out = "";
  const startMap: number[] = [];
  const endMap: number[] = [];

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

function findAllOccurrences(
  haystack: string,
  needle: string,
): Array<[number, number]> {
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

export function findInParagraphs(
  paragraphs: Snapshot["paragraphs"],
  needle: string,
  matchCase = false,
): MatchSpan[] {
  if (!needle.length) return [];

  const exact: MatchSpan[] = [];
  for (const p of paragraphs) {
    for (const [start, end] of findAllOccurrences(p.text, needle)) {
      exact.push({ paragraphId: p.id, start, end });
    }
  }
  if (exact.length > 0) return exact;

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

export function contextAround(
  text: string,
  start: number,
  end: number,
  radius = 40,
): string {
  const from = Math.max(0, start - radius);
  const to = Math.min(text.length, end + radius);
  const prefix = from > 0 ? "…" : "";
  const suffix = to < text.length ? "…" : "";
  return `${prefix}${text.slice(from, to).replace(/\r?\n/g, "\\n")}${suffix}`;
}

export function snippet(text: string, maxLen = 160): string {
  const clean = text.replace(/\r?\n/g, "\\n");
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

export function selectTargetSpans(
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
        message:
          "There is no active editor selection. Use a { find } target or paragraphId instead.",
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
    const anchorText =
      "after" in insertSpec ? insertSpec.after : insertSpec.before;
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
          context: contextAround(
            paraMap.get(m.paragraphId)!.text,
            m.start,
            m.end,
          ),
        })),
      });
      return null;
    }
    const pos = isAfter ? matches[0].end : matches[0].start;
    return [{ paragraphId: matches[0].paragraphId, start: pos, end: pos }];
  }

  const matches = findInParagraphs(
    scoped,
    target.find,
    target.matchCase ?? false,
  );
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
