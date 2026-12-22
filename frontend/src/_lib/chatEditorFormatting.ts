import type { AutomationParagraphFormatWrite } from "@docx-editor.dev/core/automation";
import type { ChatOperation, ChatParagraphFormat } from "./chatEditorTypes";

export function paragraphFormatting(
  operation: Extract<ChatOperation, { type: "formatParagraph" }>,
): AutomationParagraphFormatWrite {
  return {
    ...(operation.alignment === undefined
      ? {}
      : { alignment: operation.alignment }),
    ...(operation.firstLineIndent === undefined
      ? {}
      : { firstLineIndent: operation.firstLineIndent }),
    ...(operation.leftIndent === undefined
      ? {}
      : { leftIndent: operation.leftIndent }),
    ...(operation.rightIndent === undefined
      ? {}
      : { rightIndent: operation.rightIndent }),
    ...(operation.lineSpacing === undefined
      ? {}
      : { lineSpacing: operation.lineSpacing }),
    ...(operation.spaceBefore === undefined
      ? {}
      : { spaceBefore: operation.spaceBefore }),
    ...(operation.spaceAfter === undefined
      ? {}
      : { spaceAfter: operation.spaceAfter }),
    ...(operation.widowControl === undefined
      ? {}
      : { widowControl: operation.widowControl }),
  };
}

export function authoredParagraphFormat(
  format: ChatParagraphFormat,
): Partial<ChatParagraphFormat> {
  return {
    ...(format.style === null ? {} : { style: format.style }),
    ...(format.alignment === "Unknown" || format.alignment === "Mixed"
      ? {}
      : { alignment: format.alignment }),
    ...(format.firstLineIndent === null
      ? {}
      : { firstLineIndent: format.firstLineIndent }),
    ...(format.leftIndent === null ? {} : { leftIndent: format.leftIndent }),
    ...(format.rightIndent === null ? {} : { rightIndent: format.rightIndent }),
    ...(format.lineSpacing === null ? {} : { lineSpacing: format.lineSpacing }),
    ...(format.spaceBefore === null ? {} : { spaceBefore: format.spaceBefore }),
    ...(format.spaceAfter === null ? {} : { spaceAfter: format.spaceAfter }),
    ...(format.widowControl === null
      ? {}
      : { widowControl: format.widowControl }),
  };
}
