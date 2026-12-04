/**
 * `new Image()` for the terminal.
 *
 * Browsers preload pictures with `new Image()`: contact and profile avatars
 * (bits-ui's Avatar), the favicon unread badge and the photo croppers. TermDOM
 * has `<img>` elements but no `Image` constructor, so the first contact with
 * a photo crashed the app ("ReferenceError: Image is not defined").
 *
 * The terminal draws a message's pictures (its image attachments and inline
 * images, see terminal.css) and nothing of the app's own, so the image this
 * returns reports that it could not load, as a broken image does in a
 * browser: avatars show their initials and the badge and croppers take their
 * error paths. The error is sent after the current task, because callers set
 * `src` before attaching `onload` and `onerror`. The address is kept here and
 * never given to the element, which would load and decode a picture nothing
 * shows.
 */
import { PX_PER_COLUMN, PX_PER_ROW } from './px-to-cells.js';

type ImageElement = HTMLElement & {
  src: string;
  width: number;
  height: number;
};

export function createImageConstructor(win: Record<string, unknown>) {
  const doc = win.document as Document;
  const EventCtor = win.Event as typeof Event;
  const ImageElementCtor = win.HTMLImageElement as { prototype: object } | undefined;

  function Image(this: unknown, width?: number, height?: number) {
    const img = doc.createElement('img') as unknown as ImageElement;
    if (width !== undefined) img.width = width;
    if (height !== undefined) img.height = height;
    let src = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    Object.defineProperty(img, 'src', {
      configurable: true,
      enumerable: true,
      get() {
        return src;
      },
      set(value: unknown) {
        src = String(value ?? '');
        clearTimeout(timer);
        if (!src) return;
        timer = setTimeout(() => img.dispatchEvent(new EventCtor('error')), 0);
      },
    });
    for (const name of ['naturalWidth', 'naturalHeight']) {
      Object.defineProperty(img, name, { configurable: true, get: () => 0 });
    }
    // A browser reports a failed image as complete, with no size.
    Object.defineProperty(img, 'complete', { configurable: true, get: () => true });
    return img;
  }
  if (ImageElementCtor) Image.prototype = ImageElementCtor.prototype;
  return Image as unknown as typeof globalThis.Image;
}

/**
 * Fits an attachment's picture (the list under a message, the preview) in
 * the box its max-width and max-height give it, keeping its shape. TermDOM
 * applies each limit on its own, so a tall photo in the preview was
 * stretched to the box's shape. Lengths here are the app's pixels, which
 * viewport.ts turns into cells.
 */
export function installPictureFit(win: Record<string, unknown>) {
  const doc = win.document as Document;
  doc.addEventListener(
    'load',
    (event) => {
      const img = event.target as HTMLImageElement | null;
      if (img?.localName !== 'img' || !img.classList.contains('fe-attachment-image')) return;
      img.style.removeProperty('width');
      img.style.removeProperty('height');
      const width = img.naturalWidth * PX_PER_COLUMN;
      const height = img.naturalHeight * PX_PER_ROW;
      const box = img.getBoundingClientRect();
      if (!width || !height || !box.width || !box.height) return;
      const scale = Math.min(1, box.width / width, box.height / height);
      img.style.width = `${Math.round(width * scale)}px`;
      img.style.height = `${Math.round(height * scale)}px`;
    },
    true,
  );
}

/** Pictures with more pixels than this are not drawn (see pictureSize). */
export const MAX_PICTURE_PIXELS = 1 << 25;

/**
 * The width and height a PNG, GIF, BMP or JPEG says it has, from its first
 * bytes, or null when they do not say. A message can carry a picture of a
 * few kilobytes that decodes to gigabytes; the terminal reads its size
 * before decoding it, and leaves out one too large (environment.ts).
 */
export function pictureSize(bytes: Uint8Array): { width: number; height: number } | null {
  const u16 = (at: number) => (bytes[at] << 8) | bytes[at + 1];
  const u16le = (at: number) => bytes[at] | (bytes[at + 1] << 8);
  const u32 = (at: number) => ((u16(at) << 16) >>> 0) + u16(at + 2);
  const i32le = (at: number) =>
    bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24);
  // PNG: the IHDR chunk comes first.
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e) {
    return { width: u32(16), height: u32(20) };
  }
  // GIF: the logical screen.
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: u16le(6), height: u16le(8) };
  }
  // BMP: a negative height is a top-down picture.
  if (bytes.length >= 26 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { width: Math.abs(i32le(18)), height: Math.abs(i32le(22)) };
  }
  // JPEG: the first start-of-frame marker (not DHT, JPG or DAC).
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let at = 2;
    while (at + 9 < bytes.length) {
      if (bytes[at] !== 0xff) return null;
      const marker = bytes[at + 1];
      if (marker === 0xff) {
        at += 1;
        continue;
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: u16(at + 7), height: u16(at + 5) };
      }
      at += 2 + u16(at + 2);
    }
  }
  return null;
}

/**
 * Whether a data: URL is a picture not to draw: more than MAX_PICTURE_PIXELS
 * by what its first bytes say, or one whose size they do not say.
 */
export function isPictureTooLarge(url: string): boolean {
  const comma = url.indexOf(',');
  if (comma < 0) return true;
  const head = url.slice(0, comma);
  // Enough of the start for a JPEG's frame header after its metadata.
  const body = url.slice(comma + 1, comma + 1 + 256 * 1024);
  let bytes: Uint8Array;
  try {
    bytes = /;base64$/i.test(head)
      ? Buffer.from(body.slice(0, body.length - (body.length % 4)), 'base64')
      : Buffer.from(decodeURIComponent(body.replace(/%(?![\da-f]{2})/gi, '%25')), 'latin1');
  } catch {
    return true;
  }
  const size = pictureSize(bytes);
  return size === null || size.width * size.height > MAX_PICTURE_PIXELS;
}
