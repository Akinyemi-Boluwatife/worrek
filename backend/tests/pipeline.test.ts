import assert from "node:assert/strict";
import { test } from "node:test";
import { simulateReadableStream, type ModelMessage } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { z } from "zod";
import {
  type ChatEvent,
  type PendingEdit,
  type QueuedIntent,
  type Snapshot,
  type StoredChatTurn,
  type TurnStatus,
  validateEditBatch,
} from "../src/lib/chat/contracts";
import { assertProviderSequence, toProviderMessages } from "../src/lib/chat/history";
import {
  browserInspectToolSchema,
  editIntentSchema,
  findTextToolSchema,
  readParagraphsToolSchema,
} from "../src/lib/chat/intent";
import {
  runChatPipeline,
  shouldScheduleSummary,
  type PipelineStorePort,
} from "../src/lib/chat/pipeline";
import { planBatches } from "../src/lib/chat/plan";
import { resolveIntent } from "../src/lib/chat/resolve";
import {
  formatSnapshotForPrompt,
  readSnapshotParagraphs,
  searchSnapshotText,
} from "../src/lib/chat/snapshotFormat";

const usage = {
  inputTokens: {
    total: 20,
    noCache: 20,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};

function makeModel(
  sequences: Array<{
    parts: LanguageModelV4StreamPart[];
    finish?: "stop" | "tool-calls" | "length";
  }>,
) {
  let idx = 0;
  return new MockLanguageModelV4({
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
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });
}

function makeStore(historyTurns: StoredChatTurn[] = []) {
  const finished: Array<Parameters<PipelineStorePort["finishTurn"]>[0]> = [];
  const store: PipelineStorePort = {
    loadContextTurns: (summarizedThrough, beforeSequence) =>
      historyTurns.filter(
        (t) => t.sequence > summarizedThrough && t.sequence < beforeSequence,
      ),
    finishTurn: (params) => {
      finished.push(params);
    },
  };
  return { store, finished };
}

function baseTurn(overrides: Partial<StoredChatTurn> = {}): StoredChatTurn {
  return {
    id: crypto.randomUUID(),
    sequence: 1,
    status: "running",
    messages: [{ role: "user", content: "Edit the doc" }],
    snapshot: null,
    pendingEdit: null,
    intentQueue: null,
    stepCount: 0,
    createdAt: new Date(1_000).toISOString(),
    updatedAt: new Date(1_000).toISOString(),
    ...overrides,
  };
}

test("intent tool schemas all have object JSON schema roots", () => {
  for (const schema of [
    editIntentSchema,
    findTextToolSchema,
    readParagraphsToolSchema,
    browserInspectToolSchema,
  ]) {
    assert.equal(z.toJSONSchema(schema).type, "object");
  }
});

test("resolveIntent handles UTF-16 emoji surrogates, curly quotes, NBSP, soft breaks, ambiguity, missing text, and no-op pruning", () => {
  const emojiText = "🚀 Launch\u00a0the \u201cbeta\u201d\nsoon beta";
  const snap: Snapshot = {
    revision: "rev:1",
    selection: null,
    paragraphs: [
      { id: "p1", text: emojiText, heading: 0, list: "none", marks: [] },
      {
        id: "p2",
        text: "Already bold",
        heading: 0,
        list: "none",
        marks: [{ start: 0, end: 12, bold: true, italic: false }],
      },
    ],
  };

  // Curly quote + NBSP normalization maps back to exact UTF-16 code units after 🚀 (2 code units!)
  const normalized = resolveIntent(
    {
      operations: [
        {
          type: "replaceText",
          paragraphId: "p1",
          target: { find: 'Launch the "beta"' },
          replaceWith: 'Ship the "release"',
        },
      ],
    },
    snap,
    "turn-1",
  );
  assert.equal(normalized.errors.length, 0);
  assert.equal(normalized.operations.length, 1);
  const op = normalized.operations[0];
  assert.equal(op.type, "replaceText");
  if (op.type === "replaceText") {
    assert.equal(op.start, 3); // "🚀 " = 2 + 1 UTF-16 code units
    assert.equal(
      emojiText.slice(op.start, op.end),
      "Launch\u00a0the \u201cbeta\u201d",
    );
  }

  // Soft line break target matches accurately
  const softBreak = resolveIntent(
    {
      operations: [
        {
          type: "replaceText",
          paragraphId: "p1",
          target: { find: "soon" },
          replaceWith: "today",
        },
      ],
    },
    snap,
    "turn-1",
  );
  assert.equal(softBreak.errors.length, 0);
  assert.equal(softBreak.operations[0].type, "replaceText");
  if (softBreak.operations[0].type === "replaceText") {
    assert.equal(
      emojiText.slice(softBreak.operations[0].start, softBreak.operations[0].end),
      "soon",
    );
  }

  // Ambiguous match returns FIND_AMBIGUOUS with candidates
  const ambiguous = resolveIntent(
    {
      operations: [
        {
          type: "formatText",
          paragraphId: "p1",
          target: { find: "beta" },
          bold: true,
        },
      ],
    },
    snap,
    "turn-1",
  );
  assert.equal(ambiguous.errors.length, 1);
  assert.equal(ambiguous.errors[0].code, "FIND_AMBIGUOUS");
  assert.ok((ambiguous.errors[0].candidates?.length ?? 0) >= 2);

  // Missing match returns FIND_NOT_FOUND
  const missing = resolveIntent(
    {
      operations: [
        {
          type: "replaceText",
          paragraphId: "p1",
          target: { find: "does not exist" },
          replaceWith: "x",
        },
      ],
    },
    snap,
    "turn-1",
  );
  assert.equal(missing.errors[0].code, "FIND_NOT_FOUND");

  // Already-applied formatting is pruned as a no-op
  const noop = resolveIntent(
    {
      operations: [
        {
          type: "formatText",
          paragraphId: "p2",
          target: { find: "Already bold" },
          bold: true,
        },
      ],
    },
    snap,
    "turn-1",
  );
  assert.equal(noop.errors.length, 0);
  assert.equal(noop.operations.length, 0);
  assert.equal(noop.noOpCount, 1);
});

test("planBatches splits multi-op same-paragraph edits and isolates list toggles into single-op batches", () => {
  const snap: Snapshot = {
    revision: "rev:1",
    selection: null,
    paragraphs: [
      { id: "p1", text: "Hello world", heading: 0, list: "none", marks: [] },
      { id: "p2", text: "Item one", heading: 0, list: "none", marks: [] },
    ],
  };

  const resolved = resolveIntent(
    {
      operations: [
        {
          type: "replaceText",
          paragraphId: "p1",
          target: { find: "world" },
          replaceWith: "team",
        },
        {
          type: "formatText",
          paragraphId: "p1",
          target: { find: "Hello" },
          bold: true,
        },
        {
          type: "formatParagraph",
          paragraphId: "p2",
          list: "bullet",
        },
      ],
    },
    snap,
    "turn-2",
  );
  assert.equal(resolved.errors.length, 0);
  const batches = planBatches(resolved.operations, snap);
  assert.equal(batches.length, 3);
  validateEditBatch(batches[0], snap);
  assert.equal(
    batches.some(
      (b) =>
        b.operations.length === 1 &&
        b.operations[0].type === "formatParagraph" &&
        b.operations[0].list === "bullet",
    ),
    true,
  );
});

test("snapshotFormat uses outline mode above 60k chars and server read helpers work", () => {
  const bigParagraphs = Array.from({ length: 120 }, (_, i) => ({
    id: `p${i + 1}`,
    text: `Paragraph ${i + 1} ` + "detail ".repeat(85),
    heading: i % 20 === 0 ? 1 : 0,
    list: "none" as const,
    marks: [],
  }));
  const bigSnap: Snapshot = {
    revision: "rev:big",
    selection: { paragraphId: "p60", start: 0, end: 12 },
    paragraphs: bigParagraphs,
  };
  const formatted = formatSnapshotForPrompt(bigSnap, "Big Doc");
  assert.match(formatted, /Mode: outline/);
  assert.match(formatted, /Paragraph 60/);

  const found = searchSnapshotText(bigSnap, "Paragraph 99", {});
  assert.equal(found.totalMatches, 1);
  assert.equal(found.matches[0].paragraphId, "p99");

  const read = readSnapshotParagraphs(bigSnap, "p10", 3);
  assert.deepEqual(
    read.paragraphs.map((p) => p.id),
    ["p10", "p11", "p12"],
  );
});

test("history sanitization strips mid-history system roles, merges adjacent user turns, and pairs tool calls", () => {
  const snap: Snapshot = {
    revision: "rev:1",
    selection: null,
    paragraphs: [{ id: "p1", text: "Hello", heading: 0, list: "none", marks: [] }],
  };
  const historyTurns: StoredChatTurn[] = [
    baseTurn({
      sequence: 1,
      status: "failed",
      messages: [
        { role: "user", content: "First question" },
        { role: "system", content: "Legacy failure note" } as ModelMessage,
      ],
    }),
    baseTurn({
      sequence: 2,
      status: "interrupted",
      messages: [
        { role: "user", content: "Second question" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "dangling-1",
              toolName: "editDocument",
              input: {},
            },
          ],
        },
      ],
    }),
  ];

  const messages = toProviderMessages({
    summary: "Prior summary",
    historyTurns,
    currentTurn: { messages: [{ role: "user", content: "Latest ask" }] },
    snapshot: snap,
    title: "Draft",
  });
  assertProviderSequence(messages);
  assert.equal(
    messages.some((m) => m.role === "system"),
    false,
  );
  assert.match(JSON.stringify(messages), /\[Status note\] Legacy failure note/);
  assert.match(JSON.stringify(messages), /dangling-1/);
});

test("pipeline self-repairs invalid find on attempt 1 without emitting invalid edit_request or storing system role", async () => {
  const snap: Snapshot = {
    revision: "rev:1",
    selection: null,
    paragraphs: [
      { id: "p1", text: "Hello world", heading: 0, list: "none", marks: [] },
    ],
  };
  const model = makeModel([
    {
      parts: [
        { type: "text-start", id: "draft" },
        { type: "text-delta", id: "draft", delta: "Sure, updating now." },
        { type: "text-end", id: "draft" },
        {
          type: "tool-call",
          toolCallId: "bad-1",
          toolName: "editDocument",
          input: JSON.stringify({
            operations: [
              {
                type: "replaceText",
                paragraphId: "p1",
                target: { find: "missing phrase" },
                replaceWith: "team",
              },
            ],
          }),
        },
      ],
      finish: "tool-calls",
    },
    {
      parts: [
        {
          type: "tool-call",
          toolCallId: "good-1",
          toolName: "editDocument",
          input: JSON.stringify({
            operations: [
              {
                type: "replaceText",
                paragraphId: "p1",
                target: { find: "world" },
                replaceWith: "team",
              },
            ],
          }),
        },
      ],
      finish: "tool-calls",
    },
  ]);

  const { store, finished } = makeStore();
  const events: ChatEvent[] = [];
  await runChatPipeline({
    model,
    store,
    meta: { summary: "", summarizedThrough: 0, activeTurnId: null },
    turn: baseTurn(),
    snapshot: snap,
    title: "Draft",
    signal: new AbortController().signal,
    emit: (e) => {
      events.push(e);
    },
  });

  assert.equal(model.doStreamCalls.length, 2);
  assert.equal(
    events.filter((e) => e.type === "edit_request").length,
    1,
  );
  assert.equal(
    events.some((e) => e.type === "text_reset"),
    true,
  );
  assert.equal(finished.length, 1);
  assert.equal(finished[0].status, "awaiting_tools");
  assert.equal(
    finished[0].messages.some((m) => m.role === "system"),
    false,
  );
  // Attempt 2 prompt should include structured FIND_NOT_FOUND feedback
  assert.match(JSON.stringify(model.doStreamCalls[1].prompt), /FIND_NOT_FOUND/);
});

test("pipeline exhausts 3 repairs gracefully as completed instead of error", async () => {
  const snap: Snapshot = {
    revision: "rev:1",
    selection: null,
    paragraphs: [
      { id: "p1", text: "Hello world", heading: 0, list: "none", marks: [] },
    ],
  };
  const badCall: LanguageModelV4StreamPart[] = [
    {
      type: "tool-call",
      toolCallId: "bad-x",
      toolName: "editDocument",
      input: JSON.stringify({
        operations: [
          {
            type: "replaceText",
            paragraphId: "p1",
            target: { find: "nope" },
            replaceWith: "team",
          },
        ],
      }),
    },
  ];
  const model = makeModel([
    { parts: badCall, finish: "tool-calls" },
    { parts: badCall, finish: "tool-calls" },
    { parts: badCall, finish: "tool-calls" },
    { parts: badCall, finish: "tool-calls" },
  ]);

  const { store, finished } = makeStore();
  const events: ChatEvent[] = [];
  await runChatPipeline({
    model,
    store,
    meta: { summary: "", summarizedThrough: 0, activeTurnId: null },
    turn: baseTurn(),
    snapshot: snap,
    title: "Draft",
    signal: new AbortController().signal,
    emit: (e) => {
      events.push(e);
    },
  });

  assert.equal(
    events.some((e) => e.type === "edit_request"),
    false,
  );
  assert.equal(
    events.some((e) => e.type === "error"),
    false,
  );
  assert.equal(events.at(-1)?.type, "finish");
  assert.equal(finished[0].status, "completed");
  assert.equal(
    finished[0].messages.some((m) => m.role === "system"),
    false,
  );
});

test("pipeline executes server-side findText and readParagraphs without browser inspection_request", async () => {
  const snap: Snapshot = {
    revision: "rev:1",
    selection: null,
    paragraphs: [
      { id: "p1", text: "Intro line", heading: 1, list: "none", marks: [] },
      { id: "p2", text: "Secret keyword here", heading: 0, list: "none", marks: [] },
    ],
  };
  const model = makeModel([
    {
      parts: [
        {
          type: "tool-call",
          toolCallId: "find-1",
          toolName: "findText",
          input: JSON.stringify({ query: "keyword" }),
        },
      ],
      finish: "tool-calls",
    },
    {
      parts: [
        {
          type: "tool-call",
          toolCallId: "read-1",
          toolName: "readParagraphs",
          input: JSON.stringify({ fromId: "p1", count: 2 }),
        },
      ],
      finish: "tool-calls",
    },
    {
      parts: [
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Found keyword in p2." },
        { type: "text-end", id: "t1" },
      ],
      finish: "stop",
    },
  ]);

  const { store, finished } = makeStore();
  const events: ChatEvent[] = [];
  await runChatPipeline({
    model,
    store,
    meta: { summary: "", summarizedThrough: 0, activeTurnId: null },
    turn: baseTurn(),
    snapshot: snap,
    title: "Draft",
    signal: new AbortController().signal,
    emit: (e) => {
      events.push(e);
    },
  });

  assert.equal(
    events.some((e) => e.type === "inspection_request"),
    false,
  );
  assert.equal(finished[0].status, "completed");
  assert.equal(model.doStreamCalls.length, 3);
  assert.match(JSON.stringify(events), /Found keyword in p2/);
});

test("pipeline auto-recovers conflict intent against fresh snapshot with 0 LLM calls", async () => {
  const freshSnap: Snapshot = {
    revision: "rev:2",
    selection: null,
    paragraphs: [
      {
        id: "p1",
        text: "Updated prefix Hello world",
        heading: 0,
        list: "none",
        marks: [],
      },
    ],
  };
  const queue: QueuedIntent = {
    rootToolCallId: "root-1",
    remainingOps: [],
    batchIndex: 1,
    totalBatches: 1,
    appliedSummaries: [],
    originalOps: [
      {
        type: "replaceText",
        paragraphId: "p1",
        target: { find: "world" },
        replaceWith: "universe",
      },
    ],
    conflictRetries: 0,
  };
  const pendingEdit: PendingEdit = {
    toolCallId: "root-1",
    batch: {
      revision: "rev:1",
      operations: [
        {
          type: "replaceText",
          paragraphId: "p1",
          expectedText: "Hello world",
          start: 6,
          end: 11,
          text: "universe",
        },
      ],
    },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };

  const model = makeModel([]);
  const { store, finished } = makeStore();
  const events: ChatEvent[] = [];
  await runChatPipeline({
    model,
    store,
    meta: { summary: "", summarizedThrough: 0, activeTurnId: null },
    turn: baseTurn({
      status: "running" as TurnStatus,
      pendingEdit,
      intentQueue: queue,
      messages: [
        { role: "user", content: "Change world to universe" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "root-1",
              toolName: "editDocument",
              input: {},
            },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "root-1",
              toolName: "editDocument",
              output: { type: "json", value: { status: "conflict" } },
            },
          ],
        },
      ],
    }),
    snapshot: freshSnap,
    title: "Draft",
    acknowledgement: "conflict",
    signal: new AbortController().signal,
    emit: (e) => {
      events.push(e);
    },
  });

  assert.equal(model.doStreamCalls.length, 0);
  const editEvent = events.find((e) => e.type === "edit_request");
  assert.ok(editEvent && editEvent.type === "edit_request");
  assert.equal(editEvent.edit.batch.revision, "rev:2");
  const op = editEvent.edit.batch.operations[0];
  assert.equal(op.type, "replaceText");
  if (op.type === "replaceText") {
    assert.equal(freshSnap.paragraphs[0].text.slice(op.start, op.end), "world");
  }
  assert.equal(finished[0].status, "awaiting_tools");
  assert.equal(finished[0].intentQueue?.conflictRetries, 1);
});

test("shouldScheduleSummary triggers only past threshold", () => {
  const shortTurns = Array.from({ length: 5 }, (_, i) =>
    baseTurn({ sequence: i + 1, status: "completed" }),
  );
  assert.equal(shouldScheduleSummary(shortTurns), false);
  const longTurns = Array.from({ length: 14 }, (_, i) =>
    baseTurn({
      sequence: i + 1,
      status: "completed",
      messages: [{ role: "user", content: `Instruction ${i}: ` + "x".repeat(5_500) }],
    }),
  );
  assert.equal(shouldScheduleSummary(longTurns), true);
});
