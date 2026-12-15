import { describe, expect, it } from 'vitest';
import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { ImageWithSize } from '../../src/utils/compose-image';

// A 1x1 transparent PNG, as the insert-image button produces it.
const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const reload = (html: string) => {
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: [StarterKit, ImageWithSize],
    content: html,
  });
  const out = editor.getHTML();
  editor.destroy();
  return out;
};

describe('the image node of the composer', () => {
  it('keeps an inline picture when a saved draft is loaded again', () => {
    const out = reload(`<p>See below</p><img src="${PIXEL}" alt="chart"><p>Thanks</p>`);
    expect(out).toContain(`src="${PIXEL}"`);
    expect(out).toContain('alt="chart"');
    expect(out).toContain('See below');
    expect(out).toContain('Thanks');
  });

  it('keeps the size a picture was given', () => {
    const out = reload(`<img src="${PIXEL}" width="320" height="200">`);
    expect(out).toContain('width="320"');
    expect(out).toContain('height="200"');
  });

  it('keeps a picture that is linked rather than embedded', () => {
    const out = reload('<img src="https://example.com/logo.png">');
    expect(out).toContain('src="https://example.com/logo.png"');
  });
});
