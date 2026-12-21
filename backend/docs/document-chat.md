# Document chat

Hono routes authenticated document chat requests to a per-document SQLite-backed Cloudflare Durable Object (`DocumentChatDO`), which runs DeepSeek via AI SDK 7 and `@ai-sdk/deepseek`. Every endpoint checks the session, document ownership, and Trash status against PostgreSQL at the Worker edge, then releases the database connection immediately before waking the Durable Object. No document bytes are modified by these endpoints. The browser supplies its live context and later applies validated edits through the editor API.

## Setup

1. Configure the `DOCUMENT_CHAT` Durable Object binding and `new_sqlite_classes` migration in `backend/wrangler.jsonc`. SQLite-backed Durable Objects are required because chat snapshots allow up to 2 MiB payloads (exceeding legacy KV-backed DO value limits).
2. Add `DEEPSEEK_API_KEY` to the ignored `backend/.dev.vars` for local development, or configure the Worker secret for deployment. Never use a `NEXT_PUBLIC_` variable for the key.
3. Set `API_URL` in `frontend/.env.local` to the backend Worker origin. The Next.js handlers under `/api/documents/:id/chat` (including `/tool-results`, `/stream`, and `/cancel`) forward cookies, query parameters, and streaming bodies to the backend. The provider key stays on the backend.
4. Optionally configure `DEEPSEEK_MODEL`; the default is `deepseek-flash`. Thinking is explicitly disabled. Switching to thinking requires testing provider reasoning metadata with stored tool messages.
5. Local development: `wrangler dev` automatically emulates SQLite-backed Durable Objects, Workers RPC, and Alarms locally inside `.wrangler/state`.
6. Verification: run `npm run cf-typegen`, `npm run typecheck`, and `npm test` from `backend`; run `npm run lint`, TypeScript checks, and `npm run build` from `frontend`. Backend tests run `DocumentChatEngine` directly against Node 22 built-in `node:sqlite`, `MockLanguageModelV4`, and `PGlite` for Postgres route checks — no API key or production database is used.

The editor panel reads the open DOCX, streams chat text, and offers Review edit (the default) or Auto approve edit. Review mode presents each edit batch for Apply or Reject. Auto mode applies each new validated proposal through the same revision and conflict checks, then sends its result to the server. Suggestions recovered after the editor is reopened still require manual dismissal. Applying changes modifies the live editor and creates an undo step. The user still saves the DOCX through the existing save button. A fresh or locally opened file must first be saved to Worrek to use document chat.

The model uses semantic editing intents (`find` targets / selections rather than raw UTF-16 offsets). The backend resolves those intents against the current snapshot into canonical `EditBatch` operations, validates them, and runs up to 3 internal self-repair attempts when validation or matching fails. When a prompt requires operations that `@docx-editor.dev/core` cannot apply in a single atomic batch (for example, list toggles combined with heading/text changes or multiple edits on the same paragraph), the planner queues sequential batches with zero extra LLM calls.

For read inspection, `findText` and `readParagraphs` run server-side inside the Durable Object against the live snapshot without browser round-trips. Only `listTables` and `inspectTable` emit `inspection_request` to the browser.

## Architecture

- **`backend/src/durable-objects/documentChat.do.ts`**: Thin `DurableObject<CloudflareBindings>` shell exposing RPC methods (`getHistory`, `cancelActiveTurn`, `destroy`), HTTP `fetch` (`/start`, `/tool-results`, `/stream`), and `alarm()`.
- **`backend/src/lib/chat/engine.ts`**: Pure TypeScript `DocumentChatEngine` managing 4 SQLite tables (`chat_meta`, `chat_turns`, `chat_requests`, `turn_events`), 0-ms boot crash recovery (`running` -> `interrupted`), single-flight exclusivity, multi-subscriber resumable SSE fan-out, and a unified Alarm multiplexer (5-minute `awaiting_tools` expiry, off-TTFT background summarization, and 10-minute `turn_events` pruning).
- **`backend/src/lib/chat/sqlStore.ts`**: `ChatSqlAdapter` interface and `CloudflareSqlAdapter` wrapper so tests swap in `node:sqlite` with zero `"cloudflare:workers"` runtime imports.
- **Document lifecycle**: Moving a document to Trash (`POST /api/documents/:id/trash`) cancels any active turn while keeping chat history intact for Restore (`POST /api/documents/:id/restore`). Permanent deletion (`DELETE /api/documents/:id`) calls `destroy()` to abort active work, remove alarms, and wipe DO SQLite storage.
- **Legacy Postgres tables**: `document_chat` and `document_chat_turn` are no longer read or written by the runtime chat pipeline.

## Endpoints

Types and Zod schemas live in `src/lib/chat/contracts.ts`. Unknown fields and client-supplied message history are rejected; history is assembled inside the Durable Object.

### `GET /api/documents/:id/chat?before=<sequence>`

Returns `{ data, nextCursor }` with up to 30 turns, newest first. Snapshots, request fingerprints, and queued intents are omitted from history responses. Expired `pendingEdit` entries are reported as `interrupted` with `pendingEdit: null`.

### `POST /api/documents/:id/chat`

Starts a new user turn with JSON `{ requestId, message, snapshot }`. Word soft line breaks (`\r` / `\n`) are permitted inside incoming snapshot paragraphs and `expectedText`, while inserted paragraph text remains single-paragraph.

Each request carries a UUID `requestId`. Retrying an identical payload with `Accept: text/event-stream` replays or attaches to the existing turn's SSE stream from `seq=0`; with a JSON `Accept` header it returns `{ duplicate: true, turnId, status }`. Reusing a `requestId` with a different payload returns `409`.

### `POST /api/documents/:id/chat/tool-results`

Submits an edit acknowledgement (`applied`, `conflict`, `rejected`, or `failed`) or browser table inspection result (`kind: "inspection"`, `status: "ok" | "conflict" | "failed"`). `applied` results verify revision advancement, text/ordering, `underline: "None"` clearing, `0.06 pt` twip-quantization tolerance on paragraph metrics, and tolerate inherited heading/list styles on newly inserted paragraphs.

If a queued multi-batch intent remains after an `applied` result, the backend resolves the next batch against the fresh snapshot and emits the next `edit_request` immediately with zero additional LLM calls.

### `GET /api/documents/:id/chat/stream?turnId=<uuid>&afterSeq=<n>`

Replays persisted `turn_events` with `seq > afterSeq` and attaches to the live subscriber stream if the turn is still running. Closes cleanly after terminal `finish` or `error` events.

### `POST /api/documents/:id/chat/cancel`

Accepts optional JSON `{ turnId?, reason? }` and immediately aborts an active `running` generation or cleanly dismisses an unexpired `awaiting_tools` proposal (persisting a valid synthetic tool cancellation + assistant note and clearing active state) so the composer unlocks without waiting for expiry.

## Streaming protocol

Successful streaming responses return `text/event-stream` with `id: <seq>`, named events, and JSON data (each object also includes `type` and `seq`):

| Event | Fields | Meaning |
| --- | --- | --- |
| `turn` | `turnId`, `seq` | Persistent turn identifier |
| `text_delta` | `text`, `seq` | Append response text immediately |
| `text_reset` | `turnId`, `seq` | Clear draft narration when a validated tool call or repair replaces it |
| `edit_request` | `turnId`, `edit`, `seq` | Complete validated canonical batch, persisted before emission |
| `inspection_request` | `turnId`, `inspection`, `seq` | Browser table inspection request, persisted before emission |
| `finish` | `turnId`, `status`, `seq` | `completed` or `awaiting_tools` |
| `error` | `turnId`, `message`, `seq` | Response failed; refresh history before retrying |

The Durable Object emits `: keepalive` SSE comments every 15 seconds (and every 3 seconds during silent intervals) so proxies do not drop idle streams. Client disconnects remove only that subscriber while the turn finishes and persists inside `waitUntil`.

## Editor adapter contract

`edit_request.edit` contains `toolCallId`, `expiresAt`, and `batch: { revision, operations }`. Supported canonical operations remain `replaceParagraph`, `replaceText`, `insertParagraph`, `deleteParagraph`, `formatText`, and `formatParagraph`.

Only one operation per existing paragraph is allowed in a batch, insertions require distinct untouched anchors, and list changes run alone in their own batch. When a model proposes combined changes, the server planner splits them into sequential canonical batches automatically.

## Context and operational behavior

- **Self-repair & history hygiene**: Never persists mid-history `role: "system"` notes. Legacy system notes are converted to assistant notes before sending to DeepSeek.
- **Background summarization**: Triggered asynchronously via DO Alarm after turn completion when unsummarized history exceeds 12 turns and 60,000 characters, keeping user TTFT unblocked.
- **Event retention**: `turn_events` for terminal turns are pruned by DO Alarm after 10 minutes; `snapshot_json` and `intent_queue_json` are cleared upon reaching terminal status.
- **Security & logging**: Logs contain structured metadata (`event`, `turnId`, `errorName`, `reasonCode`, `providerStatus`, durations, token usage), never prompts or document text.
