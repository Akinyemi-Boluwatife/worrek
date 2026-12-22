import type {
  ChatOperation,
  PendingChatEdit,
  PendingChatInspection,
} from "@/_lib/chatEditor";
import type { AppliedChangeCard } from "@/_lib/chatClient";

export type EditApprovalMode = "review" | "auto";

export type PendingEditState = {
  turnId: string;
  edit: PendingChatEdit;
  recovered: boolean;
  autoApprove: boolean;
};

export type PendingInspectionState = {
  turnId: string;
  inspection: PendingChatInspection;
};

export const BADGE_STYLES: Record<AppliedChangeCard["badgeTone"], string> = {
  rose: "border-rose-200/60 bg-rose-50 text-rose-700",
  emerald: "border-emerald-200/60 bg-emerald-50 text-emerald-700",
  blue: "border-blue-200/60 bg-blue-50 text-blue-700",
};

export function operationBadge(operation: ChatOperation): {
  label: AppliedChangeCard["badge"];
  tone: AppliedChangeCard["badgeTone"];
} {
  switch (operation.type) {
    case "deleteParagraph":
      return { label: "Removed", tone: "rose" };
    case "insertParagraph":
      return { label: "Added", tone: "emerald" };
    case "formatText":
    case "formatParagraph":
      return { label: "Formatted", tone: "blue" };
    case "replaceText":
      return operation.text === ""
        ? { label: "Removed", tone: "rose" }
        : operation.start === operation.end
          ? { label: "Added", tone: "emerald" }
          : { label: "Updated", tone: "blue" };
    default:
      return { label: "Updated", tone: "blue" };
  }
}

export function buildLiveAppliedCard(
  opTypes: string[],
  summaryText: string,
): AppliedChangeCard {
  const count = opTypes.length;
  const heading =
    count > 1
      ? `Applied ${count} changes`
      : count === 1
        ? "Applied 1 change"
        : "Applied changes";
  const lowered = summaryText.toLowerCase();
  if (
    (count > 0 && opTypes.every((t) => t === "deleteParagraph")) ||
    lowered.startsWith("removed") ||
    lowered.startsWith("deleted")
  ) {
    return {
      heading,
      badge: "Removed",
      badgeTone: "rose",
      summary: summaryText,
      canUndo: true,
    };
  }
  if (
    (count > 0 && opTypes.every((t) => t === "insertParagraph")) ||
    lowered.startsWith("added") ||
    lowered.startsWith("inserted")
  ) {
    return {
      heading,
      badge: "Added",
      badgeTone: "emerald",
      summary: summaryText,
      canUndo: true,
    };
  }
  if (
    count > 0 &&
    opTypes.every((t) => t === "formatText" || t === "formatParagraph")
  ) {
    return {
      heading,
      badge: "Formatted",
      badgeTone: "blue",
      summary: summaryText,
      canUndo: true,
    };
  }
  return {
    heading,
    badge: "Updated",
    badgeTone: "blue",
    summary: summaryText,
    canUndo: true,
  };
}

export function operationDescription(operation: ChatOperation) {
  switch (operation.type) {
    case "replaceParagraph":
      return {
        title: "Rewrite paragraph",
        before: operation.expectedText,
        after: operation.text,
      };
    case "replaceText":
      return {
        title: "Replace text",
        before: operation.expectedText.slice(operation.start, operation.end),
        after: operation.text,
      };
    case "insertParagraph":
      return { title: "Add paragraph", before: "", after: operation.text };
    case "deleteParagraph":
      return {
        title: "Delete paragraph",
        before: operation.expectedText,
        after: "",
      };
    case "formatText":
      return {
        title: "Format text",
        before: operation.expectedText.slice(operation.start, operation.end),
        after: [
          operation.bold === null
            ? null
            : operation.bold
              ? "Bold"
              : "Remove bold",
          operation.italic === null
            ? null
            : operation.italic
              ? "Italic"
              : "Remove italic",
          operation.name ? `Font ${operation.name}` : null,
          operation.size === undefined ? null : `${operation.size} pt`,
          operation.color ? `Text color ${operation.color}` : null,
          operation.underline === undefined
            ? null
            : operation.underline === "None"
              ? "Remove underline"
              : `${operation.underline} underline`,
          operation.highlightColor === undefined
            ? null
            : operation.highlightColor === null
              ? "Remove highlight"
              : `Highlight ${operation.highlightColor}`,
          operation.strikeThrough === undefined
            ? null
            : operation.strikeThrough
              ? "Strikethrough"
              : "Remove strikethrough",
          operation.subscript === undefined
            ? null
            : operation.subscript
              ? "Subscript"
              : "Remove subscript",
          operation.superscript === undefined
            ? null
            : operation.superscript
              ? "Superscript"
              : "Remove superscript",
        ]
          .filter(Boolean)
          .join(" · "),
      };
    case "formatParagraph":
      return {
        title: "Format paragraph",
        before: operation.expectedText,
        after: [
          operation.heading === null
            ? null
            : operation.heading === 0
              ? "Body text"
              : `Heading ${operation.heading}`,
          operation.list === null
            ? null
            : operation.list === "none"
              ? "Remove list"
              : `${operation.list} list`,
          operation.alignment ? `${operation.alignment} alignment` : null,
          operation.firstLineIndent === undefined
            ? null
            : `First line indent ${operation.firstLineIndent} pt`,
          operation.leftIndent === undefined
            ? null
            : `Left indent ${operation.leftIndent} pt`,
          operation.rightIndent === undefined
            ? null
            : `Right indent ${operation.rightIndent} pt`,
          operation.lineSpacing === undefined
            ? null
            : `Line spacing ${operation.lineSpacing} pt`,
          operation.spaceBefore === undefined
            ? null
            : `Space before ${operation.spaceBefore} pt`,
          operation.spaceAfter === undefined
            ? null
            : `Space after ${operation.spaceAfter} pt`,
          operation.widowControl === undefined
            ? null
            : operation.widowControl
              ? "Keep lines together"
              : "Allow widow lines",
        ]
          .filter(Boolean)
          .join(" · "),
      };
  }
}
