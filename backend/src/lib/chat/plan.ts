import {
  ChatError,
  validateEditBatch,
  type EditBatch,
  type Snapshot,
} from "./contracts";
import type { CanonicalOp, ResolvedOp } from "./resolve";

const MAX_BATCH_OPS = 50;

function toCanonicalOp(
  op: ResolvedOp,
  virtualParagraphs: Map<string, Snapshot["paragraphs"][number]>,
): CanonicalOp {
  if (op.type === "insertParagraph") {
    return {
      type: "insertParagraph",
      id: op.id,
      afterId: op.afterId,
      text: op.text,
    };
  }
  const p = virtualParagraphs.get(op.paragraphId);
  if (!p) return op;
  return {
    ...op,
    expectedText: p.text,
  };
}

function applyToVirtualSnapshot(snapshot: Snapshot, batch: EditBatch): Snapshot {
  const paragraphs = snapshot.paragraphs.map((p) => ({ ...p }));
  for (const op of batch.operations) {
    if (op.type === "insertParagraph") {
      const idx =
        op.afterId === null
          ? -1
          : paragraphs.findIndex((p) => p.id === op.afterId);
      paragraphs.splice(idx + 1, 0, {
        id: op.id,
        text: op.text,
        heading: 0,
        list: "none",
        marks: [],
      });
      continue;
    }
    const idx = paragraphs.findIndex((p) => p.id === op.paragraphId);
    if (idx === -1) continue;
    const p = paragraphs[idx];
    if (op.type === "deleteParagraph") paragraphs.splice(idx, 1);
    else if (op.type === "replaceParagraph") p.text = op.text;
    else if (op.type === "replaceText") {
      p.text = p.text.slice(0, op.start) + op.text + p.text.slice(op.end);
    } else if (op.type === "formatParagraph") {
      if (op.heading !== null) p.heading = op.heading;
      if (op.list !== null) p.list = op.list;
    }
  }
  return { ...snapshot, paragraphs };
}

function isListOp(op: ResolvedOp): boolean {
  return op.type === "formatParagraph" && op.list !== null;
}

export function planBatches(
  resolvedOps: ResolvedOp[],
  snapshot: Snapshot,
): EditBatch[] {
  if (!resolvedOps.length) return [];

  const remaining = [...resolvedOps];
  const batches: EditBatch[] = [];
  let virtual = snapshot;

  while (remaining.length > 0) {
    const virtualMap = new Map(virtual.paragraphs.map((p) => [p.id, p]));
    const batchOps: CanonicalOp[] = [];
    const touched = new Set<string>();
    const insertionAnchors = new Set<string>();
    const insertedIds = new Set<string>();
    const deferred: ResolvedOp[] = [];

    for (const op of remaining) {
      if (batchOps.length >= MAX_BATCH_OPS) {
        deferred.push(op);
        continue;
      }

      if (isListOp(op)) {
        if (batchOps.length === 0) {
          if (op.type === "formatParagraph" && virtualMap.has(op.paragraphId)) {
            batchOps.push(toCanonicalOp(op, virtualMap));
            touched.add(op.paragraphId);
            // List changes must be the only operation in their batch.
            deferred.push(...remaining.slice(remaining.indexOf(op) + 1));
            break;
          }
          deferred.push(op);
          continue;
        }
        deferred.push(op);
        continue;
      }

      if (op.type === "insertParagraph") {
        const anchor = op.afterId ?? "<start>";
        const anchorReady = op.afterId === null || virtualMap.has(op.afterId);
        const anchorFree =
          !insertionAnchors.has(anchor) &&
          (op.afterId === null || !touched.has(op.afterId));
        const idFree = !virtualMap.has(op.id) && !insertedIds.has(op.id);
        if (anchorReady && anchorFree && idFree) {
          batchOps.push(toCanonicalOp(op, virtualMap));
          insertionAnchors.add(anchor);
          insertedIds.add(op.id);
        } else {
          deferred.push(op);
        }
        continue;
      }

      // Existing-paragraph op
      const targetReady = virtualMap.has(op.paragraphId);
      const targetFree =
        !touched.has(op.paragraphId) && !insertionAnchors.has(op.paragraphId);
      if (targetReady && targetFree) {
        batchOps.push(toCanonicalOp(op, virtualMap));
        touched.add(op.paragraphId);
      } else {
        deferred.push(op);
      }
    }

    if (batchOps.length === 0) {
      throw new ChatError(
        409,
        "Could not schedule remaining document edits safely.",
      );
    }

    const batch: EditBatch = { revision: virtual.revision, operations: batchOps };
    if (batches.length === 0) {
      validateEditBatch(batch, snapshot);
    } else {
      validateEditBatch(batch, virtual);
    }
    batches.push(batch);
    virtual = applyToVirtualSnapshot(virtual, batch);
    remaining.length = 0;
    remaining.push(...deferred);
  }

  return batches;
}

export function summarizeBatchOperations(batch: EditBatch): string {
  const parts: string[] = [];
  for (const op of batch.operations) {
    switch (op.type) {
      case "replaceParagraph":
        parts.push(`Rewrote paragraph ${op.paragraphId}`);
        break;
      case "replaceText":
        parts.push(
          op.start === op.end
            ? `Inserted text in ${op.paragraphId}`
            : op.text === ""
              ? `Deleted text in ${op.paragraphId}`
              : `Updated text in ${op.paragraphId}`,
        );
        break;
      case "insertParagraph":
        parts.push(
          `Inserted paragraph${op.afterId ? ` after ${op.afterId}` : " at start"}`,
        );
        break;
      case "deleteParagraph":
        parts.push(`Deleted paragraph ${op.paragraphId}`);
        break;
      case "formatText":
        parts.push(`Formatted text in ${op.paragraphId}`);
        break;
      case "formatParagraph":
        if (op.list !== null) parts.push(`Set list (${op.list}) on ${op.paragraphId}`);
        else if (op.heading !== null)
          parts.push(`Set heading H${op.heading} on ${op.paragraphId}`);
        else parts.push(`Formatted paragraph ${op.paragraphId}`);
        break;
    }
  }
  if (parts.length <= 3) return parts.join("; ");
  return `${parts.slice(0, 2).join("; ")}; and ${parts.length - 2} more change(s)`;
}
