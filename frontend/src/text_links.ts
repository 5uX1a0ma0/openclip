export type TextPart = { text: string; href?: string };

export function textLinks(text: string, complete = true): TextPart[] {
  const parts: TextPart[] = [];
  const pattern = /https?:\/\/[^\s<>"'，。！？；：、【】「」『』“”‘’]+|www\.[^\s<>"'，。！？；：、【】「」『』“”‘’]+/gi;
  let offset = 0;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    if (start > offset) parts.push({ text: text.slice(offset, start) });
    let url = match[0].replace(/[.,!?;:]+$/, '');
    for (;;) {
      const end = url.at(-1);
      const open = end === ')' ? '(' : end === ']' ? '[' : end === '}' ? '{' : end === '）' ? '（' : undefined;
      if (!open || url.split(end!).length <= url.split(open).length) break;
      url = url.slice(0, -1);
    }
    const truncated = !complete && start + match[0].length === text.length;
    parts.push({ text: url, ...(!truncated && url ? { href: /^www\./i.test(url) ? `https://${url}` : url } : {}) });
    offset = start + url.length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}
