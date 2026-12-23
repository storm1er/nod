const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function shorten(text: string, limit: number) {
  if (text.length <= limit) return text;
  let count = 0;
  let cut = 0;
  for (const { index } of graphemes.segment(text)) {
    if (count === limit - 1) cut = index;
    if (count === limit) return `${text.slice(0, cut).trimEnd()}…`;
    count++;
  }
  return text;
}

function isEmailLocalChar(code: number) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 46 ||
    code === 95 ||
    code === 37 ||
    code === 43 ||
    code === 45
  );
}

function isEmailDomainChar(code: number) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 46 ||
    code === 45
  );
}

export function extractEmails(text: string): string[] {
  const results: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const at = text.indexOf('@', cursor);
    if (at < 0) break;
    let start = at;
    const minStart = Math.max(0, at - 64);
    while (start > minStart && isEmailLocalChar(text.charCodeAt(start - 1))) {
      start--;
    }
    let end = at + 1;
    const maxEnd = Math.min(text.length, at + 1 + 253);
    while (end < maxEnd && isEmailDomainChar(text.charCodeAt(end))) {
      end++;
    }
    const local = text.slice(start, at);
    let domain = text.slice(at + 1, end);
    while (domain.endsWith('.')) {
      domain = domain.slice(0, -1);
      end--;
    }
    const dot = domain.lastIndexOf('.');
    if (
      local.length > 0 &&
      !local.startsWith('.') &&
      !local.endsWith('.') &&
      !local.includes('..') &&
      dot > 0 &&
      !domain.startsWith('.') &&
      !domain.includes('..')
    ) {
      const tld = domain.slice(dot + 1);
      if (tld.length >= 2 && /^[A-Za-z]+$/.test(tld)) {
        results.push(`${local}@${domain}`);
      }
    }
    cursor = Math.max(at + 1, end);
  }
  return results;
}
