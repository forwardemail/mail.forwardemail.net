/**
 * The files a paste carries, when files are what was copied.
 *
 * A clipboard often holds several forms of the same thing. Cells copied
 * from a spreadsheet come as text, as a table, and as a picture of the
 * cells; the picture is not what the person wants pasted. So files count
 * only when no plain text came with them: a screenshot, a picture copied
 * from a web page or an image editor, or files copied in the file manager.
 */
export function filesToPaste(clipboard: DataTransfer | null | undefined): File[] {
  if (!clipboard) return [];
  const files = Array.from(clipboard.files || []);
  if (!files.length) return [];
  if (clipboard.getData('text/plain').trim()) return [];
  return files;
}
