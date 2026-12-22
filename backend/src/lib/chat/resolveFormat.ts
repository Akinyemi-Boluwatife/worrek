const WORD_HIGHLIGHTS: Array<{
  hex: string;
  r: number;
  g: number;
  b: number;
}> = [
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

export type ValidUnderline = (typeof VALID_UNDERLINES)[number];
export type ValidAlignment = "Left" | "Centered" | "Right" | "Justified";
export type ValidList = "none" | "bullet" | "number";

const UNDERLINE_MAP = new Map<string, ValidUnderline>(
  VALID_UNDERLINES.map((u) => [u.toLowerCase(), u]),
);

export function normalizeColor(raw: string): string | null {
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

export function snapHighlightColor(
  raw: string | null,
): string | null | undefined {
  if (raw === null) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "none" || trimmed === "clear" || trimmed === "transparent")
    return null;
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

export function normalizeFontSize(size: number): number | null {
  if (!Number.isFinite(size)) return null;
  const clamped = Math.min(400, Math.max(0.5, size));
  return Math.round(clamped * 2) / 2;
}

export function normalizeUnderline(
  raw: string | boolean | null,
): ValidUnderline | null {
  if (raw === null || raw === false) return "None";
  if (raw === true) return "Single";
  const key = raw.trim().toLowerCase();
  if (key === "none" || key === "clear" || key === "off" || key === "false")
    return "None";
  if (key === "single" || key === "solid" || key === "true") return "Single";
  return UNDERLINE_MAP.get(key) ?? null;
}

export function normalizeAlignment(raw: string): ValidAlignment | null {
  const key = raw.trim().toLowerCase();
  if (key === "left" || key === "start") return "Left";
  if (
    key === "center" ||
    key === "centered" ||
    key === "centre" ||
    key === "middle"
  )
    return "Centered";
  if (key === "right" || key === "end") return "Right";
  if (key === "justify" || key === "justified" || key === "both")
    return "Justified";
  return null;
}

export function normalizeList(raw: string): ValidList | null {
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
  if (
    key === "none" ||
    key === "clear" ||
    key === "remove" ||
    key === "off" ||
    key === "normal"
  ) {
    return "none";
  }
  return null;
}

export function clampHeading(raw: number): number {
  if (!Number.isFinite(raw)) return 0;
  return Math.min(6, Math.max(0, Math.round(raw)));
}

export function clampPoint(raw: number): number | null {
  if (!Number.isFinite(raw)) return null;
  return Math.min(720, Math.max(-720, raw));
}

export function clampLineSpacing(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.min(720, raw);
}
