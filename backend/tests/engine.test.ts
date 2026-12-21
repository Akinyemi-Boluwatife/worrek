import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  type ChatEvent,
  type Snapshot,
} from "../src/lib/chat/contracts";
import { DocumentChatEngine } from "../src/lib/chat/engine";
import type { ChatSqlAdapter } from "../src/lib/chat/sqlStore";

const usage = {
  inputTokens: {
    total: 20,
    noCache: 20,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};

class NodeSqliteAdapter implements ChatSqlAdapter {
  readonly db: DatabaseSync;
  constructor(db = new DatabaseSync(":memory:")) {
    this.db = db;
  }

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): T[] {
    const stmt = this.db.prepare(query);
    const params = bindings as Array<string | number | bigint | Uint8Array | null>;
    const trimmed = query.trimStart().toUpperCase();
    if (trimmed.startsWith("SELECT") || trimmed.startsWith("PRAGMA")) {
      return stmt.all(...params) as T[];
    }
    stmt.run(...params);
    return [];
  }

  transactionSync<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async deleteAll(): Promise<void> {
    this.db.exec("DROP TABLE IF EXISTS turn_events");
    this.db.exec("DROP TABLE IF EXISTS chat_requests");
    this.db.exec("DROP TABLE IF EXISTS chat_turns");
    this.db.exec("DROP TABLE IF EXISTS chat_meta");
  }
}

class FakeClock {
  nowMs: number;
  constructor(startMs = 1_700_000_000_000) {
    this.nowMs = startMs;
  }
  now = () => this.nowMs;
  advance(ms: number) {
    this.nowMs += ms;
  }
}

function makeModel(
  sequences: Array<{
    parts: LanguageModelV4StreamPart[];
    finish?: "stop" | "tool-calls" | "length";
    delayMs?: number;
  }>,
  summaryText?: string,
) {
  let idx = 0;
  const model = new MockLanguageModelV4({
    doStream: async () => {
      const next = sequences[idx] ?? sequences[sequences.length - 1];
      idx += 1;
      return {
        stream: simulateReadableStream({
          chunks: [
            ...next.parts,
            {
              type: "finish",
              finishReason: { unified: next.finish ?? "stop", raw: undefined },
              usage,
            },
          ],
          initialDelayInMs: next.delayMs ?? null,
          chunkDelayInMs: next.delayMs ?? null,
        }),
      };
    },
  });
  if (summaryText !== undefined) {
    model.doGenerate = async () => ({
      content: [{ type: "text", text: summaryText }],
      finishReason: { unified: "stop", raw: undefined },
      usage,
      warnings: [],
    });
  }
  return model;
}

const snapshot: Snapshot = {
  revision: "rev:1",
  selection: null,
  paragraphs: [
    { id: "p1", text: "Hello world", heading: 0, list: "none", marks: [] },
    { id: "p2", text: "Item one", heading: 0, list: "none", marks: [] },
  ],
};

function createHarness(
  model: MockLanguageModelV4,
  options: { sql?: NodeSqliteAdapter; clock?: FakeClock } = {},
) {
  const sql = options.sql ?? new NodeSqliteAdapter();
  const clock = options.clock ?? new FakeClock();
  const alarms: Array<number | null> = [];
  const pendingWork: Promise<unknown>[] = [];
  const engine = new DocumentChatEngine({
    sql,
    setAlarm: async (atMs) => {
      alarms.push(atMs);
    },
    deleteAlarm: async () => {
      alarms.push(null);
    },
    waitUntil: (p) => {
      pendingWork.push(p);
    },
    createModel: () => model,
    now: clock.now,
    keepaliveIntervalMs: 50,
  });
  const drain = async () => {
    while (pendingWork.length > 0) {
      const batch = pendingWork.splice(0);
      await Promise.allSettled(batch);
    }
  };
  return { engine, sql, clock, alarms, drain };
}

function parseSse(text: string): Array<{ id?: number; event: string; data: ChatEvent }> {
  const frames: Array<{ id?: number; event: string; data: ChatEvent }> = [];
  for (const rawBlock of text.split("\n\n")) {
    const block = rawBlock.trim();
    if (!block || block.startsWith(":")) continue;
    let id: number | undefined;
    let event = "message";
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("id: ")) id = Number(line.slice(4));
      else if (line.startsWith("event: ")) event = line.slice(7);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    if (data) frames.push({ id, event, data: JSON.parse(data) as ChatEvent });
  }
  return frames;
}

function startReq(body: unknown, accept = "text/event-stream") {
  return new Request("http://do/start", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: accept,
      "X-Document-Title": encodeURIComponent("Draft"),
    },
    body: JSON.stringify(body),
  });
}

function toolResultReq(body: unknown) {
  return new Request("http://do/tool-results", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "X-Document-Title": encodeURIComponent("Draft"),
    },
    body: JSON.stringify(body),
  });
}

test("single-flight exclusivity and duplicate requestId SSE replay + hash mismatch 409", async () => {
  const model = makeModel([
    {
      parts: [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "First " },
        { type: "text-delta", id: "t1", delta: "reply." },
        { type: "text-end", id: "t1" },
      ],
    },
  ]);
  const { engine, drain } = createHarness(model);
  const reqBody = {
    requestId: crypto.randomUUID(),
    message: "Say hi",
    snapshot,
  };

  const res1 = await engine.handleStreamRequest(startReq(reqBody));
  assert.equal(res1.status, 200);
  const firstText = await res1.text();
  await drain();
  const frames1 = parseSse(firstText);
  assert.deepEqual(
    frames1.map((f) => f.event),
    ["turn", "text_delta", "text_delta", "finish"],
  );

  // Duplicate with SSE Accept replays stream from seq=0
  const replay = await engine.handleStreamRequest(startReq(reqBody));
  assert.equal(replay.status, 200);
  assert.match(replay.headers.get("Content-Type") ?? "", /text\/event-stream/);
  const replayFrames = parseSse(await replay.text());
  assert.equal(replayFrames.length, frames1.length);

  // Duplicate with JSON Accept returns duplicate metadata
  const dupJson = await engine.handleStreamRequest(
    startReq(reqBody, "application/json"),
  );
  assert.equal(dupJson.status, 200);
  const dupBody = (await dupJson.json()) as { duplicate: boolean; status: string };
  assert.equal(dupBody.duplicate, true);
  assert.equal(dupBody.status, "completed");

  // Same requestId with different payload -> 409
  const mismatch = await engine.handleStreamRequest(
    startReq({ ...reqBody, message: "Different content" }),
  );
  assert.equal(mismatch.status, 409);

  // Single-flight blocks concurrent run
  const slowModel = makeModel([
    {
      parts: [
        { type: "text-start", id: "s1" },
        { type: "text-delta", id: "s1", delta: "Working" },
        { type: "text-end", id: "s1" },
      ],
      delayMs: 30,
    },
  ]);
  const slow = createHarness(slowModel);
  const runningRes = await slow.engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Slow 1", snapshot }),
  );
  const conflict = await slow.engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Slow 2", snapshot }),
  );
  assert.equal(conflict.status, 409);
  await runningRes.text();
  await slow.drain();
});

test("mid-stream client disconnect continues generation and GET /stream?afterSeq resumes losslessly", async () => {
  const model = makeModel([
    {
      parts: [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Part 1. " },
        { type: "text-delta", id: "t1", delta: "Part 2. " },
        { type: "text-delta", id: "t1", delta: "Part 3." },
        { type: "text-end", id: "t1" },
      ],
      delayMs: 15,
    },
  ]);
  const { engine, drain } = createHarness(model);
  const res = await engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Tell me", snapshot }),
  );
  const reader = res.body!.getReader();
  const firstChunk = await reader.read();
  const partialFrames = parseSse(new TextDecoder().decode(firstChunk.value));
  assert.ok(partialFrames.length >= 1);
  const turnId = (partialFrames[0].data as { turnId: string }).turnId;
  const lastSeq = partialFrames.at(-1)!.id ?? 1;
  // Simulate client disconnect mid-stream
  await reader.cancel();
  await drain();

  // Resume from lastSeq catches every remaining event through finish
  const resumed = await engine.handleStreamRequest(
    new Request(`http://do/stream?turnId=${turnId}&afterSeq=${lastSeq}`, {
      method: "GET",
      headers: { Accept: "text/event-stream" },
    }),
  );
  assert.equal(resumed.status, 200);
  const resumedFrames = parseSse(await resumed.text());
  assert.ok(resumedFrames.length >= 1);
  assert.equal(resumedFrames.at(-1)?.event, "finish");
  assert.ok(resumedFrames.every((f) => (f.id ?? 0) > lastSeq));
});

test("simulated isolate restart performs 0-ms boot recovery of running turn to interrupted without system role", async () => {
  const sharedDb = new DatabaseSync(":memory:");
  const sql1 = new NodeSqliteAdapter(sharedDb);
  const clock = new FakeClock();
  const h1 = createHarness(makeModel([]), { sql: sql1, clock });
  const stuckTurnId = crypto.randomUUID();
  sql1.exec(
    `INSERT INTO chat_turns (id, status, messages_json, snapshot_json, pending_tool_json, intent_queue_json, step_count, created_at, updated_at)
     VALUES (?, 'running', ?, ?, NULL, NULL, 0, ?, ?)`,
    stuckTurnId,
    JSON.stringify([{ role: "user", content: "Mid-flight" }]),
    JSON.stringify(snapshot),
    clock.now(),
    clock.now(),
  );
  sql1.exec(
    `UPDATE chat_meta SET active_turn_id = ?, updated_at = ? WHERE id = 1`,
    stuckTurnId,
    clock.now(),
  );

  // Restart a brand-new engine over the exact same SQLite database
  const h2 = createHarness(makeModel([]), {
    sql: new NodeSqliteAdapter(sharedDb),
    clock,
  });
  const history = await h2.engine.getHistory();
  assert.equal(history.data[0].id, stuckTurnId);
  assert.equal(history.data[0].status, "interrupted");
  assert.equal(
    history.data[0].messages.some((m) => m.role === "system"),
    false,
  );
  assert.equal(
    history.data[0].messages.at(-1)?.role,
    "assistant",
  );
  assert.ok(h1);
  await h2.drain();
});

test("multi-batch edit chains sequentially with 0 extra LLM calls on applied receipt", async () => {
  const model = makeModel([
    {
      parts: [
        {
          type: "tool-call",
          toolCallId: "root-edit",
          toolName: "editDocument",
          input: JSON.stringify({
            operations: [
              {
                type: "replaceText",
                paragraphId: "p1",
                target: { find: "world" },
                replaceWith: "team",
              },
              {
                type: "formatParagraph",
                paragraphId: "p2",
                list: "bullet",
              },
            ],
          }),
        },
      ],
      finish: "tool-calls",
    },
  ]);
  const { engine, drain } = createHarness(model);
  const res1 = await engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Edit and bullet", snapshot }),
  );
  const frames1 = parseSse(await res1.text());
  await drain();
  assert.equal(model.doStreamCalls.length, 1);
  const edit1 = frames1.find((f) => f.event === "edit_request");
  assert.ok(edit1 && edit1.data.type === "edit_request");

  // Apply first batch -> DO chains second batch (bullet list) with 0 extra LLM calls
  const afterBatch1: Snapshot = {
    revision: "rev:2",
    selection: null,
    paragraphs: [
      { id: "p1", text: "Hello team", heading: 0, list: "none", marks: [] },
      { id: "p2", text: "Item one", heading: 0, list: "none", marks: [] },
    ],
  };
  const res2 = await engine.handleStreamRequest(
    toolResultReq({
      requestId: crypto.randomUUID(),
      turnId: edit1.data.turnId,
      toolCallId: edit1.data.edit.toolCallId,
      status: "applied",
      snapshot: afterBatch1,
    }),
  );
  const frames2 = parseSse(await res2.text());
  await drain();
  assert.equal(model.doStreamCalls.length, 1);
  const edit2 = frames2.find((f) => f.event === "edit_request");
  assert.ok(edit2 && edit2.data.type === "edit_request");
  assert.equal(edit2.data.edit.batch.operations[0].type, "formatParagraph");

  // Apply second batch -> completes with concise summary and 0 extra LLM calls
  const afterBatch2: Snapshot = {
    revision: "rev:3",
    selection: null,
    paragraphs: [
      { id: "p1", text: "Hello team", heading: 0, list: "none", marks: [] },
      { id: "p2", text: "Item one", heading: 0, list: "bullet", marks: [] },
    ],
  };
  const res3 = await engine.handleStreamRequest(
    toolResultReq({
      requestId: crypto.randomUUID(),
      turnId: edit2.data.turnId,
      toolCallId: edit2.data.edit.toolCallId,
      status: "applied",
      snapshot: afterBatch2,
    }),
  );
  const frames3 = parseSse(await res3.text());
  await drain();
  assert.equal(model.doStreamCalls.length, 1);
  assert.equal(frames3.at(-1)?.event, "finish");
  assert.equal((await engine.getHistory()).data[0].status, "completed");
});

test("onAlarm expires overdue awaiting_tools turn, runs background summary, and prunes turn_events", async () => {
  const model = makeModel(
    [
      {
        parts: [
          {
            type: "tool-call",
            toolCallId: "exp-1",
            toolName: "editDocument",
            input: JSON.stringify({
              operations: [
                {
                  type: "replaceText",
                  paragraphId: "p1",
                  target: { find: "world" },
                  replaceWith: "everyone",
                },
              ],
            }),
          },
        ],
        finish: "tool-calls",
      },
    ],
    "Summary of older turns.",
  );
  const clock = new FakeClock();
  const sql = new NodeSqliteAdapter();
  const { engine, drain } = createHarness(model, { sql, clock });

  // 1. Overdue pending edit expires on alarm
  const res = await engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Edit", snapshot }),
  );
  await res.text();
  await drain();
  assert.equal((await engine.getHistory()).data[0].status, "awaiting_tools");
  clock.advance(5 * 60_000 + 1);
  await engine.onAlarm();
  const afterExpiry = (await engine.getHistory()).data[0];
  assert.equal(afterExpiry.status, "interrupted");
  assert.match(JSON.stringify(afterExpiry.messages), /unknown/);

  // 2. Old terminal turn_events pruned after 10 minutes
  clock.advance(10 * 60_000 + 1);
  await engine.onAlarm();
  const remainingEvents = sql.exec<{ count: number }>(
    `SELECT COUNT(*) AS count FROM turn_events`,
  );
  assert.equal(Number(remainingEvents[0].count), 0);

  // 3. Background summarization schedules off TTFT path and updates chat_meta via CAS
  for (let i = 0; i < 13; i++) {
    sql.exec(
      `INSERT INTO chat_turns (id, status, messages_json, snapshot_json, pending_tool_json, intent_queue_json, step_count, created_at, updated_at)
       VALUES (?, 'completed', ?, NULL, NULL, NULL, 0, ?, ?)`,
      crypto.randomUUID(),
      JSON.stringify([
        { role: "user", content: `Long turn ${i}: ` + "word ".repeat(1_200) },
        { role: "assistant", content: "Done." },
      ]),
      clock.now(),
      clock.now(),
    );
  }
  const textModel = makeModel(
    [
      {
        parts: [
          { type: "text-start", id: "t1" },
          { type: "text-delta", id: "t1", delta: "Fast reply." },
          { type: "text-end", id: "t1" },
        ],
      },
    ],
    "Concise summary saved.",
  );
  const h2 = createHarness(textModel, { sql, clock });
  const fastRes = await h2.engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Quick question", snapshot }),
  );
  const fastText = await fastRes.text();
  await h2.drain();
  assert.match(fastText, /Fast reply/);
  // Summary was NOT called synchronously on TTFT path
  const metaBefore = sql.exec<{ summary: string }>(
    `SELECT summary FROM chat_meta WHERE id = 1`,
  )[0];
  assert.equal(metaBefore.summary, "");

  // Trigger alarm after summary delay -> summary persists
  clock.advance(1_500);
  await h2.engine.onAlarm();
  const metaAfter = sql.exec<{ summary: string; summarized_through: number }>(
    `SELECT summary, summarized_through FROM chat_meta WHERE id = 1`,
  )[0];
  assert.equal(metaAfter.summary, "Concise summary saved.");
  assert.ok(Number(metaAfter.summarized_through) > 0);
});

test("cancelActiveTurn unlocks both running and awaiting_tools turns; destroy wipes SQLite and deletes alarms", async () => {
  // Cancel awaiting_tools turn
  const editModel = makeModel([
    {
      parts: [
        {
          type: "tool-call",
          toolCallId: "await-1",
          toolName: "editDocument",
          input: JSON.stringify({
            operations: [
              {
                type: "replaceText",
                paragraphId: "p1",
                target: { find: "world" },
                replaceWith: "all",
              },
            ],
          }),
        },
      ],
      finish: "tool-calls",
    },
  ]);
  const h1 = createHarness(editModel);
  const r1 = await h1.engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Edit", snapshot }),
  );
  await r1.text();
  await h1.drain();
  assert.equal((await h1.engine.getHistory()).data[0].status, "awaiting_tools");
  const cancelled1 = await h1.engine.cancelActiveTurn("Document moved to Trash.");
  assert.equal(cancelled1.cancelled, true);
  assert.equal((await h1.engine.getHistory()).data[0].status, "interrupted");

  // History stays intact for Trash -> Restore
  assert.equal((await h1.engine.getHistory()).data.length, 1);

  // Cancel running turn unlocks immediately
  const slowModel = makeModel([
    {
      parts: [
        { type: "text-start", id: "s1" },
        { type: "text-delta", id: "s1", delta: "Slow chunk 1 " },
        { type: "text-delta", id: "s1", delta: "Slow chunk 2" },
        { type: "text-end", id: "s1" },
      ],
      delayMs: 80,
    },
  ]);
  const slowRes = await h1.engine.handleStreamRequest(
    startReq({ requestId: crypto.randomUUID(), message: "Run slow", snapshot }),
  );
  const cancelled2 = await h1.engine.cancelActiveTurn("Stopped by user.");
  assert.equal(cancelled2.cancelled, true);
  await slowRes.text();
  await h1.drain();
  assert.equal((await h1.engine.getHistory()).data[0].status, "interrupted");

  // destroy() wipes SQLite tables and deletes alarms
  await h1.engine.destroy();
  assert.equal(h1.alarms.at(-1), null);
  const tables = h1.sql.exec<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('chat_meta', 'chat_turns', 'chat_requests', 'turn_events')`,
  );
  assert.equal(tables.length, 0);
  assert.deepEqual(await h1.engine.getHistory(), { data: [], nextCursor: null });
});
