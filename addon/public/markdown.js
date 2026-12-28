// Turns Claude's markdown into page elements. Text only ever goes in as text,
// never as HTML, so nothing in a message can run in the page.

/** @returns {{tag: string, children: (string|object)[], href?: string}[]} */
export function parseInline(text) {
  const out = [];
  const rule = /(`+)([\s\S]+?)\1|\*\*([\s\S]+?)\*\*|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|(?<!\w)_([^_\s][^_]*?)_(?!\w)|~~([\s\S]+?)~~|!?\[([^\]]*)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"]*")?\s*\)|(https?:\/\/[^\s<>"')\]]*[^\s<>"')\].,;:!?])/g;
  let end = 0;
  for (const m of text.matchAll(rule)) {
    if (m.index > end) out.push(text.slice(end, m.index));
    end = m.index + m[0].length;
    if (m[2] !== undefined) out.push({ tag: 'code', children: [m[2]] });
    else if (m[3] !== undefined) out.push({ tag: 'strong', children: parseInline(m[3]) });
    else if (m[4] !== undefined || m[5] !== undefined) out.push({ tag: 'em', children: parseInline(m[4] ?? m[5]) });
    else if (m[6] !== undefined) out.push({ tag: 's', children: parseInline(m[6]) });
    else if (m[8] !== undefined) out.push(link(m[8], m[7] || m[8], m[0]));
    else out.push(link(m[9], m[9], m[0]));
  }
  if (end < text.length) out.push(text.slice(end));
  return out;
}

/** Web links only. Anything else, such as javascript:, stays plain text. */
function link(address, label, raw) {
  try {
    const url = new URL(address);
    if (url.protocol === 'https:' || url.protocol === 'http:') return { tag: 'a', href: url.href, children: [label] };
  } catch {}
  return /^[\w./-]+(:\d+)?$/.test(address) ? { tag: 'code', children: [label] } : raw;
}

export function parse(text) {
  const lines = text.replace(/\r/g, '').split('\n');
  const blocks = [];
  let i = 0;
  const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)/.exec(line);
    if (fence) {
      const code = [];
      while (++i < lines.length && !lines[i].trim().startsWith(fence[1])) code.push(lines[i]);
      i++;
      blocks.push({ tag: 'pre', children: [{ tag: 'code', children: [code.join('\n')] }] });
    } else if (!line.trim()) i++;
    else if (/^#{1,6}\s/.test(line)) {
      blocks.push({ tag: 'h3', children: parseInline(line.replace(/^#+\s+/, '')) });
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push({ tag: 'hr', children: [] });
      i++;
    } else if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push({ tag: 'blockquote', children: parse(quote.join('\n')) });
    } else if (line.includes('|') && /^\s*\|?[\s:|-]*-[\s:|-]*$/.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const row = (tag, r) => ({ tag: 'tr', children: cells(r).map((c) => ({ tag, children: parseInline(c) })) });
      const rows = [row('th', line)];
      i += 2;
      while (i < lines.length && lines[i].includes('|')) rows.push(row('td', lines[i++]));
      blocks.push({ tag: 'table', children: rows });
    } else if (item.test(line)) {
      const [, indent, mark] = item.exec(line);
      const numbered = /\d/.test(mark);
      const list = { tag: numbered ? 'ol' : 'ul', children: [] };
      while (i < lines.length) {
        const m = item.exec(lines[i]);
        if (!m || m[1].length < indent.length || /\d/.test(m[2]) !== numbered) break;
        const body = [m[3]];
        i++;
        // Deeper lines belong to this item.
        while (i < lines.length && lines[i].trim() && /^\s*/.exec(lines[i])[0].length > indent.length) body.push(lines[i++].slice(indent.length + 2));
        const inner = parse(body.join('\n'));
        list.children.push({ tag: 'li', children: inner[0]?.tag === 'p' ? [...inner[0].children, ...inner.slice(1)] : inner });
        while (i + 1 < lines.length && !lines[i].trim() && item.exec(lines[i + 1])?.[1].length === indent.length) i++;
      }
      blocks.push(list);
    } else {
      const words = [];
      while (i < lines.length && lines[i].trim() && !/^\s*(```|~~~|>|#{1,6}\s)/.test(lines[i]) && !(words.length && item.test(lines[i]))) words.push(lines[i++]);
      if (!words.length) words.push(lines[i++]);
      blocks.push({ tag: 'p', children: parseInline(words.join('\n')) });
    }
  }
  return blocks;
}

/** Builds real elements from what `parse` returned. */
export function build(blocks, page = document) {
  const piece = page.createDocumentFragment();
  for (const block of blocks) {
    if (typeof block === 'string') {
      piece.append(block);
      continue;
    }
    const element = page.createElement(block.tag);
    if (block.href) Object.assign(element, { href: block.href, target: '_blank', rel: 'noopener noreferrer' });
    element.append(build(block.children, page));
    if (block.tag === 'table') {
      const box = page.createElement('div');
      box.className = 'wide';
      box.append(element);
      piece.append(box);
    } else piece.append(element);
  }
  return piece;
}

export const markdown = (text) => build(parse(text));
