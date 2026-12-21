import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { URL } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { relations } from "../src/db/relations";
import { closeDb } from "../src/db";
import { document } from "../src/db/schema";
import { user } from "../src/db/auth-schema";
import {
  cancelChatSchema,
  chatInputSchema,
  chatToolResultSchema,
  editBatchSchema,
  inspectionDataSchema,
  inspectionRequestSchema,
  inspectionToolInputSchema,
  snapshotSchema,
  validateAppliedResult,
  validateEditBatch,
  type PendingEdit,
  type Snapshot,
} from "../src/lib/chat/contracts";
import type { DocumentChatStub } from "../src/lib/chat/engine";
import { createChatModel } from "../src/lib/chat/pipeline";
import { createChatRoute } from "../src/routes/chat.route";
import { documentRoute } from "../src/routes/document.route";

const postgres = new PGlite();
const client = new Client();
Object.defineProperty(client, "query", {
  value: async (
    config: {
      text: string;
      rowMode?: "array";
      types: { getTypeParser: (id: number) => (value: string) => unknown };
    },
    values: unknown[],
  ) => {
    return postgres.query(config.text, values, {
      rowMode: config.rowMode,
      parsers: Object.fromEntries(
        [1082, 1114, 1184, 1186].map((id) => [
          id,
          config.types.getTypeParser(id),
        ]),
      ),
    });
  },
});
const db = drizzle({ client, relations });

const snapshot: Snapshot = {
  revision: "editor-session:1",
  selection: null,
  paragraphs: [
    { id: "p1", text: "Hello world", heading: 0, list: "none", marks: [] },
  ],
};

const batch = editBatchSchema.parse({
  revision: snapshot.revision,
  operations: [
    {
      type: "replaceText",
      paragraphId: "p1",
      expectedText: "Hello world",
      start: 6,
      end: 11,
      text: "there",
    },
  ],
});

const pending: PendingEdit = {
  toolCallId: "call-1",
  batch,
  expiresAt: new Date(Date.now() + 300_000).toISOString(),
};

const applied: Snapshot = {
  ...snapshot,
  revision: "editor-session:2",
  paragraphs: [{ ...snapshot.paragraphs[0], text: "Hello there" }],
};

before(async () => {
  await postgres.exec("CREATE ROLE anon; CREATE ROLE authenticated;");
  for (const directory of (
    await readdir(new URL("../drizzle/", import.meta.url))
  ).sort()) {
    await postgres.exec(
      await readFile(
        new URL(`../drizzle/${directory}/migration.sql`, import.meta.url),
        "utf8",
      ),
    );
  }
  await db
    .insert(user)
    .values({ id: "owner", name: "Owner", email: "owner@example.test" });
});

after(async () => {
  await postgres.close();
});

async function fixture() {
  const [doc] = await db
    .insert(document)
    .values({
      userId: "owner",
      title: "Draft",
      fileName: "draft.docx",
      storageKey: crypto.randomUUID(),
    })
    .returning();
  return { doc };
}

function input() {
  return {
    requestId: crypto.randomUUID(),
    message: "Make the greeting friendlier",
    snapshot,
  };
}

test("chat tables remain private to backend database connection", async () => {
  const tables = await postgres.query<{
    relname: string;
    relrowsecurity: boolean;
    anonAccess: boolean;
    authenticatedAccess: boolean;
  }>(`
    SELECT c.relname, c.relrowsecurity,
      has_table_privilege('anon', c.oid, 'SELECT') AS "anonAccess",
      has_table_privilege('authenticated', c.oid, 'SELECT') AS "authenticatedAccess"
    FROM pg_class c
    WHERE c.relname IN ('document_chat', 'document_chat_turn')
    ORDER BY c.relname
  `);
  assert.equal(tables.rows.length, 2);
  for (const table of tables.rows) {
    assert.equal(table.relrowsecurity, true);
    assert.equal(table.anonAccess, false);
    assert.equal(table.authenticatedAccess, false);
  }
});

test("inspection and cancel schemas use object root schemas", () => {
  assert.equal(z.toJSONSchema(inspectionToolInputSchema).type, "object");
  assert.equal(
    inspectionRequestSchema.safeParse({
      type: "findText",
      revision: snapshot.revision,
      query: "world",
      offset: 100,
    }).success,
    true,
  );
  assert.equal(
    inspectionRequestSchema.safeParse({
      type: "findText",
      revision: snapshot.revision,
      query: "world",
      offset: -1,
    }).success,
    false,
  );
  assert.equal(cancelChatSchema.safeParse({}).success, true);
  assert.equal(
    cancelChatSchema.safeParse({
      turnId: crypto.randomUUID(),
      reason: "User stopped generation.",
    }).success,
    true,
  );
  assert.equal(
    cancelChatSchema.safeParse({ turnId: "not-a-uuid" }).success,
    false,
  );
});

test("snapshotSchema allows Word soft line breaks while model inserts stay single-paragraph", () => {
  const softBreakSnapshot: Snapshot = {
    revision: "editor-session:1",
    selection: null,
    paragraphs: [
      {
        id: "p1",
        text: "Line one\nLine two\r\nLine three",
        heading: 0,
        list: "none",
        marks: [],
      },
    ],
  };
  assert.equal(snapshotSchema.safeParse(softBreakSnapshot).success, true);
  assert.equal(
    editBatchSchema.safeParse({
      revision: softBreakSnapshot.revision,
      operations: [
        {
          type: "replaceText",
          paragraphId: "p1",
          expectedText: "Line one\nLine two\r\nLine three",
          start: 0,
          end: 8,
          text: "First line",
        },
      ],
    }).success,
    true,
  );
  assert.equal(
    editBatchSchema.safeParse({
      revision: softBreakSnapshot.revision,
      operations: [
        {
          type: "insertParagraph",
          id: "p2",
          afterId: "p1",
          text: "Has\nnewline",
        },
      ],
    }).success,
    false,
  );
  assert.equal(
    editBatchSchema.safeParse({
      revision: softBreakSnapshot.revision,
      operations: [
        {
          type: "replaceParagraph",
          paragraphId: "p1",
          expectedText: "Line one\nLine two\r\nLine three",
          text: "Bad\nnewline",
        },
      ],
    }).success,
    false,
  );
});

test("validates snapshot identity, selection and bounded context", () => {
  assert.equal(snapshotSchema.safeParse(snapshot).success, true);
  assert.equal(
    snapshotSchema.safeParse({
      ...snapshot,
      paragraphs: [...snapshot.paragraphs, ...snapshot.paragraphs],
    }).success,
    false,
  );
  assert.equal(
    snapshotSchema.safeParse({
      ...snapshot,
      selection: { paragraphId: "missing", start: 0, end: 1 },
    }).success,
    false,
  );
  assert.equal(
    chatInputSchema.safeParse({
      ...input(),
      messages: [{ role: "system", content: "spoof" }],
    }).success,
    false,
  );
});

test("rejects stale, unknown, overlapping and out-of-range edits", () => {
  validateEditBatch(batch, snapshot);
  assert.throws(() =>
    validateEditBatch({ ...batch, revision: "old" }, snapshot),
  );
  assert.throws(() =>
    validateEditBatch(
      { ...batch, operations: [...batch.operations, ...batch.operations] },
      snapshot,
    ),
  );
  assert.throws(
    () =>
      validateEditBatch(
        editBatchSchema.parse({
          ...batch,
          operations: [{ ...batch.operations[0], end: 100 }],
        }),
        snapshot,
      ),
    /end offset 100 exceeds paragraph length 11/,
  );
  assert.throws(() =>
    validateEditBatch(
      editBatchSchema.parse({
        ...batch,
        operations: [{ ...batch.operations[0], paragraphId: "unknown" }],
      }),
      snapshot,
    ),
  );
});

test("validateAppliedResult handles underline None clearing, 0.05pt twip rounding, and inherited insert styles", () => {
  // 1. underline: "None" passes when run.font.underline is absent/undefined OR "None"
  const clearUnderline: PendingEdit = {
    ...pending,
    batch: {
      revision: snapshot.revision,
      operations: [
        {
          type: "formatText",
          paragraphId: "p1",
          expectedText: "Hello world",
          start: 0,
          end: 5,
          bold: null,
          italic: null,
          underline: "None",
        },
      ],
    },
  };
  const withUnderline: Snapshot = {
    ...snapshot,
    paragraphs: [
      {
        ...snapshot.paragraphs[0],
        formatting: [{ start: 0, end: 5, font: { underline: "Single" } }],
      },
    ],
  };
  validateAppliedResult(clearUnderline, withUnderline, {
    ...snapshot,
    revision: "editor-session:2",
    paragraphs: [{ ...snapshot.paragraphs[0], formatting: [] }],
  });
  validateAppliedResult(clearUnderline, withUnderline, {
    ...snapshot,
    revision: "editor-session:2",
    paragraphs: [
      {
        ...snapshot.paragraphs[0],
        formatting: [{ start: 0, end: 5, font: { underline: "None" } }],
      },
    ],
  });
  assert.throws(() =>
    validateAppliedResult(clearUnderline, withUnderline, {
      ...snapshot,
      revision: "editor-session:2",
      paragraphs: [
        {
          ...snapshot.paragraphs[0],
          formatting: [{ start: 0, end: 5, font: { underline: "Single" } }],
        },
      ],
    }),
  );

  // 2. Numeric paragraph metrics allow 0.05 pt DOCX twip quantization (<= 0.06 tolerance)
  const spacingBatch: PendingEdit = {
    ...pending,
    batch: {
      revision: snapshot.revision,
      operations: [
        {
          type: "formatParagraph",
          paragraphId: "p1",
          expectedText: "Hello world",
          heading: null,
          list: null,
          spaceAfter: 10,
          firstLineIndent: 18,
          leftIndent: 36,
          rightIndent: 12,
          lineSpacing: 14.4,
          spaceBefore: 6,
        },
      ],
    },
  };
  validateAppliedResult(spacingBatch, snapshot, {
    ...snapshot,
    revision: "editor-session:2",
    paragraphs: [
      {
        ...snapshot.paragraphs[0],
        paragraphFormat: {
          spaceAfter: 10.05,
          firstLineIndent: 17.95,
          leftIndent: 36.05,
          rightIndent: 11.95,
          lineSpacing: 14.45,
          spaceBefore: 6.05,
        },
      },
    ],
  });
  assert.throws(() =>
    validateAppliedResult(spacingBatch, snapshot, {
      ...snapshot,
      revision: "editor-session:2",
      paragraphs: [
        {
          ...snapshot.paragraphs[0],
          paragraphFormat: {
            spaceAfter: 10.2,
            firstLineIndent: 18,
            leftIndent: 36,
            rightIndent: 12,
            lineSpacing: 14.4,
            spaceBefore: 6,
          },
        },
      ],
    }),
  );

  // Missing numeric value still fails
  assert.throws(() =>
    validateAppliedResult(spacingBatch, snapshot, {
      ...snapshot,
      revision: "editor-session:2",
      paragraphs: [
        {
          ...snapshot.paragraphs[0],
          paragraphFormat: {
            firstLineIndent: 18,
            leftIndent: 36,
            rightIndent: 12,
            lineSpacing: 14.4,
            spaceBefore: 6,
          },
        },
      ],
    }),
  );

  // 3. insertParagraph inherits heading/list from afterId without spurious 409
  const headingSnap: Snapshot = {
    revision: "editor-session:1",
    selection: null,
    paragraphs: [
      { id: "h1", text: "Section", heading: 1, list: "bullet", marks: [] },
    ],
  };
  const insertOp: PendingEdit = {
    ...pending,
    batch: {
      revision: headingSnap.revision,
      operations: [
        {
          type: "insertParagraph",
          id: "p-new",
          afterId: "h1",
          text: "Inherited paragraph",
        },
      ],
    },
  };
  validateAppliedResult(insertOp, headingSnap, {
    revision: "editor-session:2",
    selection: null,
    paragraphs: [
      { id: "h1", text: "Section", heading: 1, list: "bullet", marks: [] },
      {
        id: "p-new",
        text: "Inherited paragraph",
        heading: 1,
        list: "bullet",
        marks: [],
      },
    ],
  });
});

test("whole-paragraph rewrites and text/formatting validation", () => {
  const originalText = "A results-oriented Frontend Developer "
    .repeat(20)
    .slice(0, 794);
  const replacement = "Frontend developer focused on clear, useful interfaces.";
  const before: Snapshot = {
    ...snapshot,
    paragraphs: [{ ...snapshot.paragraphs[0], text: originalText }],
  };
  const rewrite = editBatchSchema.parse({
    revision: before.revision,
    operations: [
      {
        type: "replaceParagraph",
        paragraphId: "p1",
        expectedText: originalText,
        text: replacement,
      },
    ],
  });
  validateEditBatch(rewrite, before);
  validateAppliedResult({ ...pending, batch: rewrite }, before, {
    ...before,
    revision: "editor-session:2",
    paragraphs: [{ ...before.paragraphs[0], text: replacement }],
  });
  validateAppliedResult(pending, snapshot, applied);
  assert.throws(() =>
    validateAppliedResult(pending, snapshot, { ...snapshot, revision: "2" }),
  );
});

test("missing provider credentials fails before creating a model", () => {
  assert.throws(() => createChatModel({}), /not configured/);
});

test("closeDb is idempotent and never double-closes pg.Client", async () => {
  let endCalls = 0;
  const fakeDb = {
    $client: {
      end: async () => {
        endCalls += 1;
      },
    },
  } as unknown as Parameters<typeof closeDb>[0];
  await closeDb(fakeDb);
  await closeDb(fakeDb);
  await closeDb(undefined);
  assert.equal(endCalls, 1);
});

test("chat routes enforce auth, ownership, trash, Origin, validation, and close PG before DO execution", async () => {
  const { doc } = await fixture();
  const events: string[] = [];
  let cancelCalls: Array<string | undefined> = [];
  let getHistoryBefore: number | undefined;
  let lastDoUrl = "";

  const stub: DocumentChatStub = {
    getHistory: async (before) => {
      events.push("do:getHistory");
      getHistoryBefore = before;
      return { data: [], nextCursor: null };
    },
    cancelActiveTurn: async (reason) => {
      events.push("do:cancel");
      cancelCalls.push(reason);
      return { cancelled: true, turnId: crypto.randomUUID() };
    },
    destroy: async () => {
      events.push("do:destroy");
    },
    fetch: async (request) => {
      events.push("do:fetch");
      lastDoUrl = request.url;
      if (request.url.includes("/stream")) {
        return new Response("id: 1\nevent: finish\ndata: {\"type\":\"finish\",\"turnId\":\"t1\",\"status\":\"completed\",\"seq\":1}\n\n", {
          status: 200,
          headers: { "Content-Type": "text/event-stream; charset=utf-8" },
        });
      }
      return new Response("id: 1\nevent: turn\ndata: {\"type\":\"turn\",\"turnId\":\"t1\",\"seq\":1}\n\n", {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    },
  };

  let closeCount = 0;
  const route = createChatRoute({
    getChatStub: () => stub,
    authenticate: async (c, next) => {
      const owner = c.req.header("X-Test-User");
      const closeCurrentDb = async () => {
        closeCount += 1;
        events.push("db:close");
      };
      if (!owner) {
        await closeCurrentDb();
        return c.json({ message: "Unauthorized" }, 401);
      }
      const [account] = await db
        .select()
        .from(user)
        .where(eq(user.id, owner))
        .limit(1);
      if (!account) {
        await closeCurrentDb();
        return c.json({ message: "Unauthorized" }, 401);
      }
      c.set("db", db as unknown as typeof db);
      c.set("closeDb", closeCurrentDb);
      c.set("timings", []);
      c.set("user", {
        id: account.id,
        name: account.name,
        email: account.email,
      } as never);
      c.set("session", { id: "s1" } as never);
      await next();
    },
  });

  const env = {} as never;

  // 401 closes DB
  events.length = 0;
  const unauth = await route.request(`/${doc.id}/chat`, undefined, env);
  assert.equal(unauth.status, 401);
  assert.deepEqual(events, ["db:close"]);

  // Origin mismatch -> 403 and closes DB without calling DO
  events.length = 0;
  const badOrigin = await route.request(
    `/${doc.id}/chat`,
    {
      method: "POST",
      headers: {
        "X-Test-User": "owner",
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input()),
    },
    env,
  );
  assert.equal(badOrigin.status, 403);
  assert.deepEqual(events, ["db:close"]);

  // Invalid body -> 400 and closes DB without calling DO
  events.length = 0;
  const badBody = await route.request(
    `/${doc.id}/chat`,
    {
      method: "POST",
      headers: {
        "X-Test-User": "owner",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ nope: true }),
    },
    env,
  );
  assert.equal(badBody.status, 400);
  assert.deepEqual(events, ["db:close"]);

  // GET history closes DB BEFORE DO call and forwards cursor
  events.length = 0;
  const historyRes = await route.request(
    `/${doc.id}/chat?before=5`,
    { headers: { "X-Test-User": "owner" } },
    env,
  );
  assert.equal(historyRes.status, 200);
  assert.equal(getHistoryBefore, 5);
  assert.deepEqual(events, ["db:close", "do:getHistory"]);

  // POST /chat closes DB BEFORE DO call and sets SSE anti-buffering headers
  events.length = 0;
  const startRes = await route.request(
    `/${doc.id}/chat`,
    {
      method: "POST",
      headers: {
        "X-Test-User": "owner",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input()),
    },
    env,
  );
  assert.equal(startRes.status, 200);
  assert.deepEqual(events, ["db:close", "do:fetch"]);
  assert.equal(startRes.headers.get("X-Accel-Buffering"), "no");
  assert.equal(startRes.headers.get("Content-Encoding"), "Identity");
  assert.equal(
    startRes.headers.get("Cache-Control"),
    "private, no-cache, no-transform",
  );

  // GET /stream validates turnId and forwards query params
  events.length = 0;
  const badStream = await route.request(
    `/${doc.id}/chat/stream?turnId=bad`,
    { headers: { "X-Test-User": "owner" } },
    env,
  );
  assert.equal(badStream.status, 400);

  const turnId = crypto.randomUUID();
  events.length = 0;
  const streamRes = await route.request(
    `/${doc.id}/chat/stream?turnId=${turnId}&afterSeq=4`,
    { headers: { "X-Test-User": "owner" } },
    env,
  );
  assert.equal(streamRes.status, 200);
  assert.equal(lastDoUrl, `http://do/stream?turnId=${turnId}&afterSeq=4`);
  assert.deepEqual(events, ["db:close", "do:fetch"]);

  // POST /cancel calls stub.cancelActiveTurn
  events.length = 0;
  cancelCalls = [];
  const cancelRes = await route.request(
    `/${doc.id}/chat/cancel`,
    {
      method: "POST",
      headers: {
        "X-Test-User": "owner",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ turnId, reason: "Stop now" }),
    },
    env,
  );
  assert.equal(cancelRes.status, 200);
  assert.deepEqual(cancelCalls, ["Stop now"]);
  assert.deepEqual(events, ["db:close", "do:cancel"]);

  // Unknown user / trashed document -> 404 and closes DB
  await db
    .update(document)
    .set({ deletedAt: new Date() })
    .where(eq(document.id, doc.id));
  events.length = 0;
  const trashed = await route.request(
    `/${doc.id}/chat`,
    { headers: { "X-Test-User": "owner" } },
    env,
  );
  assert.equal(trashed.status, 404);
  assert.deepEqual(events, ["db:close"]);

  // Tool result schema smoke check
  const data = inspectionDataSchema.parse({
    type: "findText",
    query: "world",
    totalMatches: 1,
    offset: 0,
    matches: [{ paragraphId: "p1", start: 6, end: 11, context: "Hello world" }],
    nextOffset: null,
    truncated: false,
  });
  assert.equal(
    chatToolResultSchema.safeParse({
      kind: "inspection",
      requestId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      toolCallId: "inspect-1",
      status: "ok",
      snapshot,
      result: data,
    }).success,
    true,
  );
  assert.ok(closeCount >= 8);
  assert.ok(new Hono().route("/", documentRoute));
});
