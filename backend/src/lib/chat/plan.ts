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

function shortSnippet(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > 48 ? `${cleaned.slice(0, 45).trimEnd()}…` : cleaned;
}

export function summarizeBatchOperations(batch: EditBatch): string {
  if (batch.operations.length === 0) return "Updated the document.";

  const types = new Set(batch.operations.map((op) => op.type));
  if (batch.operations.length === 1) {
    const op = batch.operations[0];
    switch (op.type) {
      case "deleteParagraph": {
        const snippet = shortSnippet(op.expectedText);
        return snippet ? `Removed "${snippet}".` : "Removed the paragraph.";
      }
      case "replaceParagraph": {
        const snippet = shortSnippet(op.text);
        return snippet
          ? `Updated the paragraph to "${snippet}".`
          : "Updated the paragraph.";
      }
      case "replaceText":
        return op.start === op.end
          ? "Added the requested text."
          : op.text === ""
            ? "Removed the requested text."
            : "Updated the requested text.";
      case "insertParagraph": {
        const snippet = shortSnippet(op.text);
        return snippet ? `Added "${snippet}".` : "Added a new paragraph.";
      }
      case "formatText":
        return "Updated the text formatting.";
      case "formatParagraph":
        return "Updated the paragraph formatting.";
    }
  }

  if (types.size === 1) {
    const only = [...types][0];
    switch (only) {
      case "deleteParagraph": {
        const firstSnippet = shortSnippet(
          batch.operations.find((op) => op.type === "deleteParagraph")
            ?.expectedText ?? "",
        );
        return firstSnippet
          ? `Removed "${firstSnippet}" and related lines.`
          : "Removed the requested paragraphs.";
      }
      case "insertParagraph":
        return "Added the requested paragraphs.";
      case "replaceParagraph":
      case "replaceText":
        return "Updated the requested sections.";
      case "formatText":
        return "Updated the text formatting.";
      case "formatParagraph":
        return "Updated the paragraph formatting.";
    }
  }

  return "Updated the document as requested.";
}
