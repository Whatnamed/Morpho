const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const han = /^\p{Script=Han}$/u;
export const words = (text: string) => Array.from(segmenter.segment(text), part => part.isWordLike ? part.segment : '').filter(Boolean);
export const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const shortToken = (text: string) => Array.from(text, char => char.codePointAt(0)!.toString(16)).join('x');

export function matchTerms(query: string) {
  const chars = Array.from(query);
  const wordMatch = words(query).map(word => `"${word.replaceAll('"','""')}"*`).join(' AND ');
  const short = chars.length <= 2 && chars.every(char => han.test(char)) ? `short:${shortToken(query)}` : '';
  return [wordMatch && `words:(${wordMatch})`, short].filter(Boolean).join(' OR ');
}

export function fragments(body: string, unit = 0) {
  const parts: Array<{ unit: number; offset: number; body: string; words: string; short: string }> = [];
  for (let offset = 0; offset < body.length; offset += 2048) {
    const text = body.slice(offset, offset + 2048 + 160);
    if (!text.trim()) continue;
    const chars = Array.from(text), terms = new Set<string>();
    for (let i = 0; i < chars.length; i++) {
      if (!han.test(chars[i])) continue;
      terms.add(shortToken(chars[i]));
      if (i + 1 < chars.length && han.test(chars[i + 1])) terms.add(shortToken(chars[i] + chars[i + 1]));
    }
    parts.push({ unit, offset, body: text, words: words(text).join(' '), short: [...terms].join(' ') });
    if (offset + text.length === body.length) break;
  }
  return parts;
}

export type DocumentIndex = {
  parts: ReturnType<typeof fragments>;
  state: 'complete' | 'empty' | 'budget';
  version: string;
};
