import { describe, expect, it } from 'vitest';
import { textLinks } from './text_links';

describe('inline links', () => {
  it.each([
    ['看看 https://a.test/p，接着 www.b.test/x。', ['https://a.test/p','https://www.b.test/x']],
    ['(https://a.test/a(b)) https://b.test/a[x]。', ['https://a.test/a(b)','https://b.test/a[x]']],
    ['https://a.test\nhttps://b.test?q=1#x', ['https://a.test','https://b.test?q=1#x']],
    ['异常 https://bad 地址 ftp://a.test javascript:alert(1)', ['https://bad']],
    ['https://a.test/a（b））', ['https://a.test/a（b）']],
    ['请访问example.com再看HTTP://example.org以及www.example.net。', ['https://example.com', 'HTTP://example.org', 'https://www.example.net']],
    ['见 sub.example.co.uk/path，另见 co.uk 或 example.test。', ['https://sub.example.co.uk/path']],
    ['查看t.bilibili.com/123456789012345678，或 https://t.bilibili.com/456?spm_id_from=share', ['https://t.bilibili.com/123456789012345678', 'https://t.bilibili.com/456?spm_id_from=share']],
    ['（example.com:8443/a(b)?q=[value]#条目）]).!?；example.net。', ['https://example.com:8443/a(b)?q=[value]#条目', 'https://example.net']],
    ['https://example.com/a)(b)))!., https://a.test,https://b.test', ['https://example.com/a)(b)', 'https://a.test', 'https://b.test']],
    ['example.com/路径?查询=值#段落，后文 https://例子.中国/你好,下一句', ['https://example.com/路径?查询=值#段落', 'https://例子.中国/你好']],
    ['example.com/r,a?values=x,y#part https://[::1]:8080/a', ['https://example.com/r,a?values=x,y#part', 'https://[::1]:8080/a']],
    ['report.zip demo.mov README.md deploy.sh archive.tar.zip page.html notes.txt', []],
    ['report.zip:8443/p demo.mov/片段 README.md?raw=1 deploy.sh#用法 www.report.zip http://demo.mov', ['https://report.zip:8443/p', 'https://demo.mov/片段', 'https://README.md?raw=1', 'https://deploy.sh#用法', 'https://www.report.zip', 'http://demo.mov']],
    ['邮箱 alice@example.com、sales.example.org+tag@example.net 和 user@www.example.com', []],
    ['相对路径 ./example.com ../www.example.org /docs/example.com docs/example.net //www.example.org C:\docs\www.example.com', []],
    ['协议 ftp://www.example.org mailto:user@example.net custom:example.com data:text/plain,example.net tel:1234', []],
    ['无效 https://[not-ip]/ https:///example.com www. example.com:99999 example.org:80bad', []]
  ])('preserves original text and extracts %s', (text, hrefs) => {
    const parts = textLinks(text);
    expect(parts.map(part => part.text).join('')).toBe(text);
    expect(parts.flatMap(part => part.href ? [part.href] : [])).toEqual(hrefs);
  });
  it('leaves a link at the truncated edge disabled until the full text arrives', () => {
    expect(textLinks('https://a.test then https://b.test/part', false).filter(part => part.href)).toHaveLength(1);
    expect(textLinks('https://a.test then https://b.test/part', true).filter(part => part.href)).toHaveLength(2);
  });
  it.each(['example.com', 'example.com.', 'example.com:4', 'www.example.com/a)?', 'https://example.com/路径'])(
    'keeps a possibly truncated %s as text',
    (edge) => {
      const preview = 'keep example.org then ' + edge;
      expect(textLinks(preview, false).flatMap(part => part.href ?? [])).toEqual(['https://example.org']);
      expect(textLinks(preview, true).filter(part => part.href)).toHaveLength(2);
    }
  );
  it('links a host followed by a complete boundary in a partial preview', () => {
    expect(textLinks('访问example.com继续', false).flatMap(part => part.href ?? [])).toEqual(['https://example.com']);
    expect(textLinks('example.com。', false).flatMap(part => part.href ?? [])).toEqual(['https://example.com']);
  });
});
