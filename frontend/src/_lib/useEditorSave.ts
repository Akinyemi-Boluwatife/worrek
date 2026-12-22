import { useRouter } from "next/navigation";
import { useRef, type RefObject } from "react";
import type { DocxEditorInstance } from "@docx-editor.dev/core/editor";
import { downloadEditorDocument, saveEditorDocument } from "@/_lib/editorPage";
import { saveDocument } from "@/_lib/documentClient";
import { useEditorStore } from "@/_stores/editor.store";

export function useEditorSave({
  editorRef,
  isBlank,
  isLoadingDocument,
  isEditorReady,
  fileName,
}: {
  editorRef: RefObject<DocxEditorInstance | null>;
  isBlank: boolean;
  isLoadingDocument: boolean;
  isEditorReady: boolean;
  fileName: string;
}) {
  const router = useRouter();
  const autoSaveInFlightRef = useRef(false);
  const pendingAutoSaveRef = useRef(false);

  const currentDocumentId = useEditorStore((state) => state.currentDocumentId);
  const currentDocumentTitle = useEditorStore(
    (state) => state.currentDocumentTitle,
  );
  const isDocumentSaved = useEditorStore((state) => state.isDocumentSaved);
  const saveStatus = useEditorStore((state) => state.saveStatus);
  const saveError = useEditorStore((state) => state.saveError);
  const setCurrentDocument = useEditorStore(
    (state) => state.setCurrentDocument,
  );
  const setSaveStatus = useEditorStore((state) => state.setSaveStatus);

  const isSaving = saveStatus === "saving";
  const saveLabel = isSaving
    ? "Saving…"
    : currentDocumentId
      ? "Save changes"
      : "Save to Worrek";
  const statusLabel = isSaving
    ? "Saving…"
    : isDocumentSaved
      ? "Saved to Worrek"
      : currentDocumentId
        ? "Unsaved changes"
        : "Not saved yet";

  function onSaveToWorrek() {
    if (isBlank || isLoadingDocument || !isEditorReady || isSaving) return;

    setSaveStatus("saving");

    const editor = editorRef.current;
    void saveEditorDocument({
      editor,
      documentId: currentDocumentId,
      fileName,
      title: currentDocumentTitle,
    })
      .then(({ result, revisionAtSave }) => {
        if (!result) {
          setSaveStatus(
            "error",
            "We couldn't read this document. Please try again.",
          );
          return;
        }

        if (result.success) {
          router.refresh();
          setCurrentDocument({
            id: result.document.id,
            title: result.document.title,
          });
          if (editor?.getDocumentHandle().revision !== revisionAtSave)
            setSaveStatus("idle");
          if (!currentDocumentId)
            router.replace(`/editor/${result.document.id}`);
          return;
        }

        setSaveStatus("error", result.message);
      })
      .catch((error) => {
        console.error(
          "Saving document to Worrek failed:",
          error instanceof Error ? error.message : "Unknown error",
        );

        setSaveStatus(
          "error",
          "We couldn't save this document right now. Please try again.",
        );
      });
  }

  async function onAutoSaveAfterAiEdit() {
    const editor = editorRef.current;
    const docId = useEditorStore.getState().currentDocumentId;
    if (!editor || !docId) return;

    if (autoSaveInFlightRef.current) {
      pendingAutoSaveRef.current = true;
      return;
    }

    autoSaveInFlightRef.current = true;
    setSaveStatus("saving");
    try {
      do {
        pendingAutoSaveRef.current = false;
        const revisionAtSave = editor.getDocumentHandle().revision;
        const content = await editor.save();
        if (!content) {
          setSaveStatus(
            "error",
            "We couldn't read this document. Please try again.",
          );
          return;
        }
        const result = await saveDocument(docId, content);
        if (result.success) {
          setCurrentDocument({
            id: result.document.id,
            title: result.document.title,
          });
          if (editor.getDocumentHandle().revision !== revisionAtSave) {
            pendingAutoSaveRef.current = true;
          }
        } else {
          setSaveStatus("error", result.message);
          return;
        }
      } while (pendingAutoSaveRef.current);
    } catch (error) {
      console.error(
        "Auto-saving document after AI edit failed:",
        error instanceof Error ? error.message : "Unknown error",
      );
      setSaveStatus(
        "error",
        "We couldn't save this document right now. Please try again.",
      );
    } finally {
      autoSaveInFlightRef.current = false;
    }
  }

  function onSaveDocx() {
    if (!isEditorReady) return;
    void downloadEditorDocument(editorRef.current, fileName);
  }

  return {
    currentDocumentId,
    currentDocumentTitle,
    saveStatus,
    saveError,
    isSaving,
    saveLabel,
    statusLabel,
    setSaveStatus,
    onSaveToWorrek,
    onAutoSaveAfterAiEdit,
    onSaveDocx,
  };
}
