export type ChatParagraph = {
  id: string;
  text: string;
  heading: number;
  list: "none" | "bullet" | "number";
  marks: Array<{ start: number; end: number; bold: boolean; italic: boolean }>;
  formatting: Array<{ start: number; end: number; font: ChatFont }>;
  paragraphFormat: Partial<ChatParagraphFormat>;
};

export type ChatFont = Partial<{
  name: string;
  size: number;
  color: string;
  underline: string;
  highlightColor: string;
  strikeThrough: boolean;
  subscript: boolean;
  superscript: boolean;
}>;

export type ChatParagraphFormat = {
  style: string | null;
  alignment: "Mixed" | "Unknown" | "Left" | "Centered" | "Right" | "Justified";
  firstLineIndent: number | null;
  leftIndent: number | null;
  rightIndent: number | null;
  lineSpacing: number | null;
  spaceBefore: number | null;
  spaceAfter: number | null;
  widowControl: boolean | null;
};

export type ChatSnapshot = {
  revision: string;
  paragraphs: ChatParagraph[];
  selection: { paragraphId: string; start: number; end: number } | null;
};

export type ChatOperation =
  | {
      type: "replaceParagraph";
      paragraphId: string;
      expectedText: string;
      text: string;
    }
  | {
      type: "replaceText";
      paragraphId: string;
      expectedText: string;
      start: number;
      end: number;
      text: string;
    }
  | {
      type: "insertParagraph";
      id: string;
      afterId: string | null;
      text: string;
    }
  | { type: "deleteParagraph"; paragraphId: string; expectedText: string }
  | {
      type: "formatText";
      paragraphId: string;
      expectedText: string;
      start: number;
      end: number;
      bold: boolean | null;
      italic: boolean | null;
      name?: string;
      size?: number;
      color?: string;
      underline?: string;
      highlightColor?: string | null;
      strikeThrough?: boolean;
      subscript?: boolean;
      superscript?: boolean;
    }
  | {
      type: "formatParagraph";
      paragraphId: string;
      expectedText: string;
      heading: number | null;
      list: "none" | "bullet" | "number" | null;
      alignment?: "Left" | "Centered" | "Right" | "Justified";
      firstLineIndent?: number;
      leftIndent?: number;
      rightIndent?: number;
      lineSpacing?: number;
      spaceBefore?: number;
      spaceAfter?: number;
      widowControl?: boolean;
    };

export type ChatBatch = { revision: string; operations: ChatOperation[] };

export type PendingChatEdit = {
  toolCallId: string;
  batch: ChatBatch;
  expiresAt: string;
};

export type EditOutcome = {
  status: "applied" | "conflict" | "failed";
  snapshot: ChatSnapshot;
  message?: string;
};

export type ChatInspectionRequest =
  | {
      type: "findText";
      revision: string;
      query: string;
      offset?: number;
      matchCase?: boolean;
      matchWholeWord?: boolean;
    }
  | { type: "listTables"; revision: string }
  | { type: "inspectTable"; revision: string; tableId: string };

export type ChatInspectionData =
  | {
      type: "findText";
      query: string;
      totalMatches: number;
      offset: number;
      matches: Array<{
        paragraphId: string;
        start: number;
        end: number;
        context: string;
      }>;
      nextOffset: number | null;
      truncated: boolean;
    }
  | {
      type: "listTables";
      totalTables: number;
      tables: Array<{
        id: string;
        rowCount: number;
        columnCount: number;
        preview: string;
      }>;
      selectedTableId: string | null;
      truncated: boolean;
    }
  | {
      type: "inspectTable";
      tableId: string;
      rowCount: number;
      columnCount: number;
      headerRowCount: number;
      style: string;
      values: string[][];
      truncated: boolean;
    };

export type PendingChatInspection = {
  kind: "inspection";
  toolCallId: string;
  request: ChatInspectionRequest;
  expiresAt: string;
};

export type InspectionOutcome = {
  status: "ok" | "conflict" | "failed";
  snapshot: ChatSnapshot;
  result?: ChatInspectionData;
  message?: string;
};
