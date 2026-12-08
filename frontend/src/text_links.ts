import { parse } from 'tldts-icann';

export type TextPart = { text: string; href?: string };

const fileSuffixes = new Set(['md', 'mov', 'sh', 'zip']);
const authorityPunctuation = /[,!;(){}（）｛｝]/;
const hanAfterHost = /^(?:[^@]*@)?(?:[a-z0-9_-]+\.)+[a-z0-9_-]+(?::\d+)?(?=\p{Script=Han})/iu;
const pathPunctuation = /[.,!;:]\p{Script=Han}/u;
const tailPunctuation = /[.,!?;:]/;
const closingBrackets: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{', '）': '（', '］': '［', '｝': '｛' };

function trimLinkEnd(value: string) {
  const open = new Map<string, number>();
  const unmatched = new Set<number>();
  for (const match of value.matchAll(/[()[\]{}（）［］｛｝]/g)) {
    const bracket = match[0];
    const opener = closingBrackets[bracket];
    if (!opener) {
      open.set(bracket, (open.get(bracket) ?? 0) + 1);
    } else {
      const count = open.get(opener) ?? 0;
      if (count) open.set(opener, count - 1);
      else unmatched.add(match.index);
    }
  }
  let end = value.length;
  while (end && (tailPunctuation.test(value[end - 1]) || unmatched.has(end - 1))) end--;
  return end;
}

export function textLinks(text: string, complete = true): TextPart[] {
  const parts: TextPart[] = [];
  const starts = /(?:(?<=\p{Script=Han})|(?<![\p{L}\p{N}\p{M}_.%+~=@/\\-]))(?:([a-z][a-z0-9+.-]*):|(www\.)|[a-z0-9_-]+(?:\.[a-z0-9_-]+)+|((?:[a-z0-9_-]+|\.{1,2}|~)?[/\\]))/giu;
  const token = /[^\s<>"'，。！？；：、【】「」『』“”‘’《》〈〉…]+/y;
  const port = /:\d+/y;
  const mailbox = /[a-z0-9_.+!$%&*=\x60{|}~^-]*@/iy;
  const previewTail = /[.,!?;:)\]}）］｝]*$/y;
  function tokenEnd(start: number) {
    token.lastIndex = start;
    return token.test(text) ? token.lastIndex : start;
  }

  function pathEnd(start: number, end: number) {
    const punctuation = text.slice(start, end).search(pathPunctuation);
    return punctuation < 0 ? end : start + punctuation;
  }

  let offset = 0;
  for (let match; (match = starts.exec(text));) {
    const [head, scheme, www, relative] = match;
    const start = match.index;
    const afterHead = start + head.length;
    const explicit = /^https?$/i.test(scheme ?? '') && text.startsWith('//', afterHead);
    const withWWW = Boolean(www) || /^www\./i.test(scheme ?? '');
    const afterColon = text[afterHead] ?? '';
    // A dotted host followed by a port or a sentence-ending colon is also a candidate.
    const hostWithColon = scheme?.includes('.') && !/[a-z_/\\]/i.test(afterColon);
    if (relative || (scheme && !explicit && !hostWithColon)) {
      starts.lastIndex = tokenEnd(afterHead);
      continue;
    }

    const hostStart = explicit ? afterHead + 2 : start;
    let end: number;
    let hostEnd: number;
    if (explicit || withWWW) {
      end = tokenEnd(hostStart);
      const authority = text.slice(hostStart, end).split(/[/?#\\]/, 1)[0];
      const punctAt = authority.search(authorityPunctuation);
      const host = punctAt < 0 ? authority : authority.slice(0, punctAt);
      const ascii = hanAfterHost.exec(host);
      hostEnd = hostStart + (ascii?.[0] ?? host).length;
      if (hostEnd === hostStart) {
        starts.lastIndex = end;
        continue;
      }
      end = hostEnd < hostStart + authority.length ? hostEnd : pathEnd(hostEnd, end);
    } else {
      hostEnd = scheme ? afterHead - 1 : afterHead;
      mailbox.lastIndex = hostEnd;
      if (mailbox.test(text) || text[hostEnd] === '\\') continue;
      port.lastIndex = hostEnd;
      end = port.test(text) ? port.lastIndex : hostEnd;
      if (end > hostEnd && /^(?:[a-z0-9_%-]|\.[a-z0-9])/i.test(text.slice(end, end + 2))) {
        starts.lastIndex = tokenEnd(end);
        continue;
      }
      if (/[/?#]/.test(text[end] ?? '')) end = pathEnd(end, tokenEnd(end));
    }

    starts.lastIndex = Math.max(afterHead, end);
    previewTail.lastIndex = end;
    if (!complete && previewTail.test(text) && previewTail.lastIndex === text.length) continue;
    const raw = text.slice(start, end);
    const length = trimLinkEnd(raw);
    const value = raw.slice(0, length);
    const href = explicit ? value : 'https://' + value;
    if (!validLink(href, explicit, withWWW, start + length > hostEnd)) continue;
    if (start > offset) parts.push({ text: text.slice(offset, start) });
    parts.push({ text: value, href });
    offset = start + length;
  }
  if (offset < text.length) parts.push({ text: text.slice(offset) });
  return parts;
}

function validLink(href: string, explicit: boolean, withWWW: boolean, hasSuffix: boolean) {
  let url: URL;
  try { url = new URL(href); }
  catch { return false; }
  if (!url.hostname || (url.protocol !== 'http:' && url.protocol !== 'https:')) return false;
  if (explicit) return true;
  if (url.username || url.password) return false;
  if (withWWW) return /^www\.[^.]/.test(url.hostname);
  const { domain, isIcann, publicSuffix } = parse(url.hostname, { extractHostname: false });
  return Boolean(domain && isIcann && (hasSuffix || !fileSuffixes.has(publicSuffix ?? '')));
}
