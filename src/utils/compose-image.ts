import Image from '@tiptap/extension-image';

/**
 * The composer's image node. A picture placed in a message is held as a
 * data: address until the message is sent, and the stock node leaves those
 * out whenever it reads HTML. That lost every inline picture when a draft
 * was reopened, when a desktop compose window was seeded, and when a reply
 * quoted a message that had one, so they are let in here.
 */
export const ImageWithSize = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: { default: null },
      height: { default: null },
    };
  },
}).configure({ allowBase64: true });
