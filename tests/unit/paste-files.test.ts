import { describe, expect, it } from 'vitest';
import { filesToPaste } from '../../src/utils/paste-files';

const clipboard = (data: Record<string, string>, files: File[]) =>
  ({ files, getData: (type: string) => data[type] || '' }) as unknown as DataTransfer;

const shot = new File([new Uint8Array([137, 80, 78, 71])], 'Screenshot.png', { type: 'image/png' });
const pdf = new File(['%PDF-1.7'], 'invoice.pdf', { type: 'application/pdf' });

describe('files in a paste', () => {
  it('takes a screenshot, which comes with nothing else', () => {
    expect(filesToPaste(clipboard({}, [shot]))).toEqual([shot]);
  });

  it('takes a picture copied from a web page, which comes with its markup', () => {
    const copied = clipboard({ 'text/html': '<img src="https://example.com/a.png">' }, [shot]);
    expect(filesToPaste(copied)).toEqual([shot]);
  });

  it('takes several files copied in the file manager', () => {
    expect(filesToPaste(clipboard({}, [shot, pdf]))).toEqual([shot, pdf]);
  });

  it('leaves spreadsheet cells to be pasted as cells, not as their picture', () => {
    const cells = clipboard(
      { 'text/plain': 'Q1\t120\nQ2\t140', 'text/html': '<table><tr><td>Q1</td></tr></table>' },
      [shot],
    );
    expect(filesToPaste(cells)).toEqual([]);
  });

  it('has nothing for a paste of text, or for no clipboard at all', () => {
    expect(filesToPaste(clipboard({ 'text/plain': 'hello' }, []))).toEqual([]);
    expect(filesToPaste(null)).toEqual([]);
  });

  it('does not let blank text hide a file', () => {
    expect(filesToPaste(clipboard({ 'text/plain': '  \n' }, [pdf]))).toEqual([pdf]);
  });
});
