import { z } from "zod";

export const editTargetSchema = z.union([
  z.literal("selection"),
  z
    .object({
      find: z.string(),
      occurrence: z
        .union([z.number().int().positive(), z.enum(["first", "last", "all"])])
        .optional(),
      matchCase: z.boolean().optional(),
    })
    .strip(),
  z
    .object({
      insert: z.union([
        z.enum(["start", "end"]),
        z.object({ after: z.string() }).strip(),
        z.object({ before: z.string() }).strip(),
      ]),
    })
    .strip(),
]);

export const insertParagraphItemSchema = z
  .object({
    text: z.string(),
    heading: z.number().optional(),
    list: z.string().optional(),
  })
  .strip();

export const intentOperationSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("replaceParagraph"),
      paragraphId: z.string(),
      text: z.string(),
    })
    .strip(),
  z
    .object({
      type: z.literal("replaceText"),
      paragraphId: z.string().optional(),
      target: editTargetSchema,
      replaceWith: z.string(),
    })
    .strip(),
  z
    .object({
      type: z.literal("formatText"),
      paragraphId: z.string().optional(),
      target: editTargetSchema,
      bold: z.boolean().nullable().optional(),
      italic: z.boolean().nullable().optional(),
      name: z.string().optional(),
      size: z.number().optional(),
      color: z.string().optional(),
      underline: z.union([z.string(), z.boolean(), z.null()]).optional(),
      highlightColor: z.string().nullable().optional(),
      strikeThrough: z.boolean().optional(),
      subscript: z.boolean().optional(),
      superscript: z.boolean().optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal("insertParagraphs"),
      afterId: z.string().nullable(),
      paragraphs: z.array(insertParagraphItemSchema).min(1).max(50),
    })
    .strip(),
  z
    .object({
      type: z.literal("deleteParagraph"),
      paragraphId: z.string(),
    })
    .strip(),
  z
    .object({
      type: z.literal("formatParagraph"),
      paragraphId: z.string(),
      heading: z.number().nullable().optional(),
      list: z.string().nullable().optional(),
      alignment: z.string().optional(),
      firstLineIndent: z.number().optional(),
      leftIndent: z.number().optional(),
      rightIndent: z.number().optional(),
      lineSpacing: z.number().optional(),
      spaceBefore: z.number().optional(),
      spaceAfter: z.number().optional(),
      widowControl: z.boolean().optional(),
    })
    .strip(),
]);

// Root z.object required by DeepSeek function calling schemas.
export const editIntentSchema = z
  .object({
    summary: z
      .string()
      .trim()
      .max(240)
      .optional()
      .describe(
        "Short, natural past-tense sentence describing what was changed for the user, with no paragraph IDs or Markdown (for example: 'Removed the Waitress experience section.').",
      ),
    operations: z.array(intentOperationSchema).min(1).max(50),
  })
  .strip();

export const serverInspectToolSchema = z
  .object({
    type: z.enum(["findText", "readParagraphs"]),
    query: z.string().optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(100).optional(),
    matchCase: z.boolean().optional(),
    matchWholeWord: z.boolean().optional(),
    fromId: z.string().optional(),
    count: z.number().int().positive().max(100).optional(),
  })
  .strip();

export const findTextToolSchema = z
  .object({
    query: z.string().min(1).max(200),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(50).optional(),
    matchCase: z.boolean().optional(),
    matchWholeWord: z.boolean().optional(),
  })
  .strip();

export const readParagraphsToolSchema = z
  .object({
    fromId: z.string().min(1),
    count: z.number().int().positive().max(50).optional(),
  })
  .strip();

export const browserInspectToolSchema = z
  .object({
    type: z.enum(["listTables", "inspectTable"]),
    tableId: z.string().optional(),
  })
  .strip();

export type EditTarget = z.infer<typeof editTargetSchema>;
export type IntentOperation = z.infer<typeof intentOperationSchema>;
export type EditIntent = z.infer<typeof editIntentSchema>;
export type ServerInspectInput = z.infer<typeof serverInspectToolSchema>;
export type BrowserInspectInput = z.infer<typeof browserInspectToolSchema>;
