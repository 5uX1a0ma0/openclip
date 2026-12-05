import { describe, expect, it } from 'vitest';
import { textLinks } from './text_links';

describe('inline links', () => {
  it.each([
    ['看看 https://a.test/p，接着 www.b.test/x。', ['https://a.test/p','https://www.b.test/x']],
    ['(https://a.test/a(b)) https://b.test/a[x]。', ['https://a.test/a(b)','https://b.test/a[x]']],
    ['https://a.test\nhttps://b.test?q=1#x', ['https://a.test','https://b.test?q=1#x']],
    ['异常 https://bad 地址 ftp://a.test javascript:alert(1)', ['https://bad']],
    ['https://a.test/a（b））', ['https://a.test/a（b）']]
  ])('preserves original text and extracts %s', (text, hrefs) => {
    const parts = textLinks(text);
    expect(parts.map(part => part.text).join('')).toBe(text);
    expect(parts.flatMap(part => part.href ? [part.href] : [])).toEqual(hrefs);
  });
  it('leaves a link at the truncated edge disabled until the full text arrives', () => {
    expect(textLinks('https://a.test then https://b.test/part', false).filter(part => part.href)).toHaveLength(1);
    expect(textLinks('https://a.test then https://b.test/part', true).filter(part => part.href)).toHaveLength(2);
  });
});
