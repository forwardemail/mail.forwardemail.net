import { readFileSync } from 'node:fs';
import path from 'node:path';

// Source with each translated string written out in English, so a check for
// the words a screen shows still finds them once they live in en.json.
const en = JSON.parse(readFileSync(path.join(process.cwd(), 'src/locales/en.json'), 'utf8'));
const english = (key) => key.split('.').reduce((o, k) => (o ? o[k] : undefined), en);

export function withEnglish(src) {
  const call = String.raw`(?:\$t|i18n\.t|t)\(\s*'([\w.]+)'\s*(?:,[^()]*(?:\([^()]*\)[^()]*)*)?\)`;
  const written = src
    .replace(new RegExp(String.raw`\{${call}\}`, 'g'), (m, key) =>
      typeof english(key) === 'string' ? english(key) : m,
    )
    .replace(new RegExp(call, 'g'), (m, key) =>
      typeof english(key) === 'string' ? `'${english(key)}'` : m,
    );
  // Both, so a check for the key itself still passes too.
  return `${src}\n${written}`;
}
