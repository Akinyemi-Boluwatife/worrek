export const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export const MAX_DOCX_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = MAX_DOCX_BYTES + 64 * 1024;
export const MAX_FILE_NAME_LENGTH = 255;
export const MAX_TITLE_LENGTH = 255;
export const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function runInBackground(
  c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  task: Promise<unknown>,
) {
  try {
    c.executionCtx.waitUntil(task);
  } catch {
    void task;
  }
}

export function capFileName(name: string): string {
  if (name.length <= MAX_FILE_NAME_LENGTH) return name;

  const extension = name.slice(-5);
  return name.slice(0, MAX_FILE_NAME_LENGTH - extension.length) + extension;
}

export function resolveTitle(
  requested: string | undefined,
  fileName: string,
): string {
  const title = requested?.trim();

  if (title) return title.slice(0, MAX_TITLE_LENGTH);

  return fileName.replace(/\.docx$/i, "").slice(0, MAX_TITLE_LENGTH);
}
