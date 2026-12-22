// Any sender can write this, so no pattern may scan to the end again from
// every "<" (see stripHtmlToPlaintext in sync-helpers.ts).
export const truncatePreview = (text, maxLength = 50) => {
  if (!text) return '';
  const str = String(text)
    .replace(/<style[^<>]*>[\s\S]*?(?:<\/style>|$)/gi, ' ')
    .replace(/<script[^<>]*>[\s\S]*?(?:<\/script>|$)/gi, ' ')
    .replace(/<[^<>]+>/g, ' ')
    .replace(/&(?:#x?[\da-f]+|[a-z][a-z\d]*);/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (str.length <= maxLength) return str;
  return str.substring(0, maxLength).trim() + '...';
};
