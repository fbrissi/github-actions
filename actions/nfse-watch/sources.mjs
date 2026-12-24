// Discovery of every official NFS-e Nacional publication on gov.br, without a per-note list. The gov.br portal is a
// Plone (Volto) site: each page's JSON (the same "blocks" the HTML embeds) is served under `++api++`, with its folder
// items (files and subpages, with `modified` and size), its HTML and slate blocks (links and tables), and the news
// listing. The crawl turns that into entities (pages, files, table rows, news) with a fingerprint each, and the diff
// against the previous state turns them into typed changes. No dependencies; network access is injected.

import { createHash } from 'node:crypto';

export const SITE = 'https://www.gov.br/nfse/';
export const DEFAULT_ROOTS = [
  'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica',
  'https://www.gov.br/nfse/pt-br/nfs-e-via/documentacao-tecnica',
  'https://www.gov.br/nfse/pt-br/biblioteca/portarias-e-resolucoes-cgnfs-e',
  'https://www.gov.br/nfse/pt-br/noticias'
];
export const FILE_EXTENSIONS = ['.pdf', '.xlsx', '.xls', '.zip', '.csv', '.json', '.yaml', '.yml', '.xsd', '.xml', '.doc', '.docx', '.odt', '.ods'];
export const KINDS = ['technical-note', 'xsd', 'annex', 'document', 'regulation', 'schedule', 'table-row', 'api', 'page', 'news'];
const CRAWLED_TYPES = new Set(['Document', 'Folder']);
const METADATA = 'metadata_fields=modified&metadata_fields=getObjSize&metadata_fields=effective&b_size=500';
const NOTE_START = /^(?:nt|nota[-_ ]?t[eé]cnica)(?:[-_ ]?se[-_ ]?cgnfs[-_ ]?e)?(?:[-_ ]?n[oº°]?)?[-_ ]?0*(\d{1,3})(?=\D|$)/i;
const NOTE_ANYWHERE = /(?:^|[^a-z])(?:nt|nota[-_ ]?t[eé]cnica)(?:[-_ ]?se[-_ ]?cgnfs[-_ ]?e)?(?:[-_ ]?n[oº°]?)?[-_ ]?0*(\d{1,3})(?=\D|$)/i;
const VERSION = /(?:^|[-_. ])v(?:ers[aã]o)?[-_. ]?(\d{1,2}(?:[-_.]\d{1,2}){0,3})(?=\D|$)/i;
const SCHEDULE = /produ|restrit|homolog|implant|release|vig[eê]ncia|cronograma/i;
const DATE = /\b(\d{2})\/(\d{2})\/(\d{4})\b/g;

export class SourceError extends Error {}

export const hash = (text, length = 16) => createHash('sha256').update(text).digest('hex').slice(0, length);

export function apiUrl(pageUrl) {
  if (!pageUrl.startsWith(SITE)) throw new SourceError(`refusing ${pageUrl}: only ${SITE} pages are watched`);
  return `${SITE}++api++/${pageUrl.slice(SITE.length).replace(/\/$/, '')}?${METADATA}`;
}

// Canonical URL of an official file or page: absolute, without the Plone view suffixes, query, or fragment.
export function canonicalUrl(href, base = SITE) {
  let url;
  try {
    url = new URL(decodeEntities(String(href)).trim(), base);
  } catch {
    return '';
  }
  url.hash = '';
  url.search = '';
  let text = url.toString().replace(/\/(?:@@download|@@display-file|@@images)\/[^/]+$/, '').replace(/\/(?:@@download|view)$/, '');
  text = text.replace(/\/$/, '');
  return text;
}

export function decodeEntities(text) {
  return String(text)
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export const squash = (text) => String(text ?? '').replace(/[\s\u00a0]+/g, ' ').trim();

export function htmlText(html) {
  return squash(decodeEntities(String(html).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')));
}

export function htmlLinks(html) {
  return [...String(html).matchAll(/<a\b[^>]*\bhref\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)].map((match) => ({ url: canonicalUrl(match[1]), label: htmlText(match[2]) })).filter((link) => link.url);
}

export function isoDates(text) {
  const dates = [];
  for (const [, day, month, year] of String(text).matchAll(DATE)) {
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (date.getUTCDate() === Number(day) && date.getUTCMonth() === Number(month) - 1) dates.push(`${year}-${month}-${day}`);
  }
  return dates;
}

// Slate (Volto rich text) nodes: plain text and the link URLs.
export function slateText(nodes) {
  const parts = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (typeof node.text === 'string') parts.push(node.text);
    if (node.children) walk(node.children);
    if (['p', 'li', 'h1', 'h2', 'h3', 'h4', 'callout'].includes(node.type)) parts.push(' ');
  };
  walk(nodes);
  return squash(parts.join(''));
}

export function slateLinks(nodes) {
  const links = [];
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    if (node.type === 'link' && node.data?.url) {
      const url = canonicalUrl(node.data.url);
      if (url) links.push({ url, label: slateText(node.children) });
    }
    if (node.children) walk(node.children);
  };
  walk(nodes);
  return links;
}

function attribute(attributes, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attributes);
  return match ? match[1] : '';
}

// One HTML table as { caption, headers, rows: [{ cells: [{ text, links, header }] }] }. Rows under <thead>, or made of
// `scope="col"` header cells only, are headers; the rest are rows.
export function parseHtmlTables(html) {
  return [...String(html).matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi)].map(([, body]) => {
    const caption = htmlText(/<caption\b[^>]*>([\s\S]*?)<\/caption>/i.exec(body)?.[1] ?? '');
    const head = /<thead\b[^>]*>([\s\S]*?)<\/thead>/i.exec(body)?.[1] ?? '';
    const rest = head ? body.replace(/<thead\b[^>]*>[\s\S]*?<\/thead>/i, '') : body;
    const parseRow = (row) =>
      [...row.matchAll(/<(th|td)\b([^>]*)>([\s\S]*?)<\/\1>/gi)].map(([, tag, attributes, cell]) => ({
        tag: tag.toLowerCase(),
        scope: attribute(attributes, 'scope').toLowerCase(),
        colspan: Number(attribute(attributes, 'colspan')) || 1,
        rowspan: Number(attribute(attributes, 'rowspan')) || 1,
        text: htmlText(cell),
        links: htmlLinks(cell)
      }));
    const rows = [...rest.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(([, row]) => parseRow(row)).filter((cells) => cells.length);
    let headers = [...head.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)].map(([, row]) => parseRow(row)).at(-1)?.map((cell) => cell.text) ?? [];
    if (!headers.length && rows.length && rows[0].every((cell) => cell.tag === 'th' && cell.scope === 'col')) headers = rows.shift().map((cell) => cell.text);
    return { caption, headers, rows };
  });
}

export function parseSlateTable(block) {
  const rows = (block.table?.rows ?? []).map((row) =>
    (row.cells ?? []).map((cell) => ({
      tag: cell.type === 'header' ? 'th' : 'td',
      scope: cell.type === 'header' ? 'col' : '',
      colspan: 1,
      rowspan: 1,
      text: slateText(cell.value),
      links: slateLinks(cell.value)
    }))
  );
  let headers = [];
  if (rows.length && rows[0].every((cell) => cell.tag === 'th')) headers = rows.shift().map((cell) => cell.text);
  return { caption: '', headers, rows };
}

const slug = (text) =>
  squash(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);

// Rows of one table, keyed by their row header (section / first cell). A cell with rowspan keeps naming the rows it
// spans; a row that is only a colspan header names the section of the rows below it.
export function tableRows(table) {
  const out = [];
  const seen = new Map();
  let section = '';
  let carry = null;
  for (const cells of table.rows) {
    if (cells.length === 1 && cells[0].tag === 'th' && cells[0].colspan > 1) {
      section = cells[0].text;
      continue;
    }
    let row = cells;
    const startsWithHeader = row[0].tag === 'th' && ['row', 'rowgroup'].includes(row[0].scope);
    if (carry && carry.remaining > 0 && !startsWithHeader) {
      row = [{ ...carry.cell }, ...row];
      carry.remaining -= 1;
    } else if (row[0].rowspan > 1) {
      carry = { cell: row[0], remaining: row[0].rowspan - 1 };
    } else {
      carry = null;
    }
    const name = row[0].text.replace(/\s*\*+$/, '') || row[0].links[0]?.label || '';
    let key = squash([section, name].filter(Boolean).join(' / ')) || `row ${out.length + 1}`;
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count > 1) key = `${key} (${count})`;
    const values = row.slice(1).map((cell, index) => ({ header: table.headers[index + 1] ?? '', text: cell.text, links: cell.links.map((link) => link.url) }));
    out.push({ key, header: table.headers[0] ?? '', name: row[0].text, values, links: row.flatMap((cell) => cell.links) });
  }
  return out;
}

// Dates of a row by column header, plus the restricted-production and production dates when the headers name them.
export function rowDates(row) {
  const byColumn = {};
  const add = (header, text) => {
    const dates = isoDates(text);
    if (dates.length) byColumn[header || '-'] = [...(byColumn[header || '-'] ?? []), ...dates];
  };
  add(row.header, row.name);
  for (const value of row.values) add(value.header, value.text);
  const dates = { columns: byColumn };
  const environment = (header) => (/restrit|homolog|teste/i.test(header) ? 'restrictedProduction' : /produ/i.test(header) ? 'production' : '');
  // A row named by its date (a deployment history) dates each environment column that has content on that day.
  const rowDate = /^\d{2}\/\d{2}\/\d{4}$/.test(squash(row.name)) ? isoDates(row.name)[0] : undefined;
  if (rowDate) {
    dates.date = rowDate;
    for (const value of row.values) {
      const field = environment(value.header);
      if (field && !/^[\s\-—–]*$/.test(value.text)) dates[field] ??= rowDate;
    }
    return dates;
  }
  for (const [header, values] of Object.entries(byColumn)) {
    const field = environment(header);
    if (field) dates[field] ??= values[0];
  }
  return dates;
}

export function fileName(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
  } catch {
    return '';
  }
}

export function extension(url) {
  const match = /(\.[a-z0-9]{2,5})$/i.exec(fileName(url));
  return match ? match[1].toLowerCase() : '';
}

// What an official file is: a technical note (number and version), an XSD package, an annex, or another document.
export function classifyFile(url, title = '') {
  const name = fileName(url);
  const ext = extension(url);
  const base = ext ? name.slice(0, -ext.length) : name;
  const text = `${base} ${title}`;
  const version = VERSION.exec(base)?.[1] ?? VERSION.exec(title)?.[1];
  const normalizedVersion = version ? version.replace(/[-_]/g, '.') : undefined;
  const reference = NOTE_ANYWHERE.exec(text)?.[1];
  if (ext === '.zip' && /esquema|xsd|schema/i.test(text)) return { kind: 'xsd', version: normalizedVersion, note: reference ? Number(reference) : undefined };
  if (/^anexo/i.test(base) || /^anexo/i.test(squash(title))) return { kind: 'annex', version: normalizedVersion, note: reference ? Number(reference) : undefined };
  const note = NOTE_START.exec(base)?.[1] ?? NOTE_START.exec(squash(title))?.[1];
  if (note && (ext === '.pdf' || ext === '')) return { kind: 'technical-note', note: Number(note), version: normalizedVersion };
  return { kind: 'document', version: normalizedVersion, note: reference ? Number(reference) : undefined };
}

function objectSize(item) {
  if (Number.isFinite(item?.file?.size)) return String(item.file.size);
  return item?.getObjSize ? String(item.getObjSize) : '';
}

const lastSegment = (url) => new URL(url).pathname.split('/').pop() ?? '';
const isApiPage = (url) => /(?:^|-)apis?(?:-|$)/i.test(lastSegment(url));
const isRegulationPage = (url) => /portaria|resolu/i.test(lastSegment(url));

// Kind of a table row: API page rows, regulation rows, schedule rows (dated rows of a release or deployment table),
// or other rows.
export function rowKind(url, table, dates) {
  if (isApiPage(url)) return 'api';
  if (isRegulationPage(url)) return 'regulation';
  const dated = Object.keys(dates.columns).length > 0;
  return dated && SCHEDULE.test(`${table.caption} ${table.headers.join(' ')}`) ? 'schedule' : 'table-row';
}

// Entities of one page JSON. `isFileLink` keeps only links to official files.
export function pageEntities(url, data) {
  if (!data || typeof data !== 'object' || typeof data['@type'] !== 'string') throw new SourceError(`${url}: not a page document (layout changed?)`);
  if (!data.blocks && !Array.isArray(data.items)) throw new SourceError(`${url}: page has neither blocks nor items (layout changed?)`);
  const entities = [];
  const subpages = [];
  const order = data.blocks_layout?.items ?? Object.keys(data.blocks ?? {});
  const texts = [squash(data.title), squash(data.description)];
  const links = [];
  let tableIndex = 0;
  const addTable = (table) => {
    tableIndex += 1;
    const id = slug(table.caption) || slug(table.headers.join(' ')) || `table-${tableIndex}`;
    for (const row of tableRows(table)) {
      links.push(...row.links);
      const dates = rowDates(row);
      const content = [row.name, ...row.values.map((value) => `${value.text} ${value.links.join(' ')}`)].map(squash).join(' | ');
      entities.push({
        key: `row:${url}#${id}:${row.key}`,
        kind: rowKind(url, table, dates),
        fp: hash(content),
        page: url,
        url,
        title: `${table.caption || data.title}: ${row.key}`,
        table: table.caption || id,
        row: row.key,
        cells: [{ header: row.header, text: row.name }, ...row.values.map(({ header, text }) => ({ header, text }))],
        dates
      });
    }
  };
  for (const key of order) {
    const block = data.blocks?.[key];
    if (!block) continue;
    if (block['@type'] === 'html') {
      const html = String(block.html ?? '');
      parseHtmlTables(html).forEach(addTable);
      const outside = html.replace(/<table\b[\s\S]*?<\/table>/gi, ' ');
      texts.push(htmlText(outside));
      links.push(...htmlLinks(outside));
    } else if (block['@type'] === 'slateTable') {
      addTable(parseSlateTable(block));
    } else if (block['@type'] === 'slate') {
      texts.push(slateText(block.value) || squash(block.plaintext));
      links.push(...slateLinks(block.value));
    } else if (block['@type'] === 'text' && block.text?.blocks) {
      texts.push(squash(block.text.blocks.map((entry) => entry.text).join(' ')));
    }
  }
  entities.unshift({ key: `page:${url}`, kind: isApiPage(url) ? 'api' : 'page', fp: hash(texts.filter(Boolean).join('\n')), page: url, url, title: squash(data.title), modified: data.modified ?? '' });
  const files = new Map();
  for (const item of data.items ?? []) {
    const itemUrl = canonicalUrl(item['@id']);
    if (!itemUrl.startsWith(SITE)) continue;
    if (CRAWLED_TYPES.has(item['@type'])) {
      subpages.push(itemUrl);
    } else if (item['@type'] === 'File') {
      files.set(itemUrl, { title: squash(item.title), modified: item.modified ?? '', size: objectSize(item) });
    } else if (item['@type'] === 'News Item') {
      entities.push({ key: `news:${itemUrl}`, kind: 'news', fp: hash(squash(item.title)), page: url, url: itemUrl, title: squash(item.title), date: String(item.effective ?? '').slice(0, 10) });
    }
  }
  for (const link of links) {
    if (!link.url.startsWith(SITE) || files.has(link.url)) continue;
    if (FILE_EXTENSIONS.includes(extension(link.url))) files.set(link.url, { title: link.label, modified: '', size: '', linked: true });
  }
  for (const [fileUrl, file] of files) {
    const info = classifyFile(fileUrl, file.title);
    entities.push({
      key: `file:${fileUrl}`,
      kind: info.kind === 'document' && isRegulationPage(url) ? 'regulation' : info.kind,
      fp: file.modified || file.size ? `${file.modified}|${file.size}` : '',
      page: url,
      url: fileUrl,
      title: file.title || fileName(fileUrl),
      modified: file.modified,
      size: file.size,
      ...(info.note !== undefined ? { note: info.note } : {}),
      ...(info.version ? { version: info.version } : {}),
      ...(file.linked ? { linked: true } : {})
    });
  }
  return { entities, subpages };
}

// Crawls every root and its subpages (Documents and Folders under the root). One page that fails to fetch or parse is
// recorded in `failures` and never hides the entities of the others.
export async function crawl({ roots = DEFAULT_ROOTS, fetchJson, maxPages = 80 }) {
  const entities = new Map();
  const failures = [];
  const visited = new Set();
  const queue = roots.map((root) => ({ url: canonicalUrl(root), root: canonicalUrl(root) }));
  while (queue.length) {
    const { url, root } = queue.shift();
    if (visited.has(url)) continue;
    if (visited.size >= maxPages) {
      failures.push({ page: url, error: `page limit (${maxPages}) reached before this page; raise max-pages` });
      continue;
    }
    visited.add(url);
    try {
      const { entities: found, subpages } = pageEntities(url, await fetchJson(apiUrl(url)));
      for (const entity of found) {
        const existing = entities.get(entity.key);
        // A file found both in a folder listing and as a link keeps the listing's metadata.
        if (!existing || (existing.linked && !entity.linked)) entities.set(entity.key, entity);
      }
      for (const subpage of subpages) if (subpage.startsWith(`${root}/`) && !visited.has(subpage)) queue.push({ url: subpage, root });
    } catch (error) {
      failures.push({ page: url, error: String(error?.message ?? error) });
    }
  }
  return { entities: [...entities.values()], failures, pages: [...visited] };
}

const under = (url, prefix) => url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}#`);

export function changeId(key, change, fp) {
  return hash(`${key}\u0000${change}\u0000${fp ?? ''}`, 12);
}

// Typed changes between the previous state and the current crawl. Entities of a failed page (and below it) keep their
// previous state and never show up as removed. A page whose text changed only gets its own change when nothing else
// on it changed in the same run (the file or row change already says what moved).
export function diff(previous, current, failures = []) {
  const before = new Map(Object.entries(previous ?? {}));
  const after = new Map(current.map((entity) => [entity.key, entity]));
  const failed = failures.map((failure) => failure.page);
  const changes = [];
  const touchedPages = new Set();
  const isFailed = (entity) => failed.some((page) => under(entity.page ?? '', page) || under(entity.url ?? '', page));
  for (const [key, entity] of after) {
    const old = before.get(key);
    if (!old) {
      changes.push({ change: 'added', entity });
    } else if (old.fp !== entity.fp && old.fp !== '' && entity.fp !== '' && entity.kind !== 'news') {
      changes.push({ change: 'changed', entity, previous: old });
    }
  }
  for (const [key, old] of before) {
    if (after.has(key) || old.kind === 'news' || isFailed(old)) continue;
    changes.push({ change: 'removed', entity: null, previous: { key, ...old } });
  }
  for (const item of changes) {
    const entity = item.entity ?? item.previous;
    if (!entity.key.startsWith('page:')) touchedPages.add(entity.page);
  }
  const result = changes
    .filter((item) => {
      const entity = item.entity ?? item.previous;
      return !(entity.key.startsWith('page:') && item.change === 'changed' && touchedPages.has(entity.page));
    })
    .map((item) => describe(item));
  const next = {};
  for (const [key, old] of before) if ((old.kind === 'news' && !after.has(key)) || (isFailed(old) && !after.has(key))) next[key] = old;
  for (const [key, entity] of after) {
    next[key] = stateEntry(entity);
    // Content digests (added by the caller after downloading) stay while the file metadata does not move.
    const old = before.get(key);
    if (old && (old.fp === entity.fp || old.fp === '' || entity.fp === '')) for (const field of ['sha256', 'canonical']) if (old[field]) next[key][field] = old[field];
  }
  return { changes: result, state: next };
}

// What the state keeps per entity: enough to describe a later change or removal.
export function stateEntry(entity) {
  const { key, ...rest } = entity;
  void key;
  return Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined && value !== ''));
}

const KIND_LABELS = {
  'technical-note': 'technical note',
  xsd: 'XSD package',
  annex: 'annex',
  document: 'document',
  schedule: 'schedule row',
  'table-row': 'table row',
  regulation: 'regulation',
  api: 'API page',
  page: 'page',
  news: 'news'
};

export function describe({ change, entity, previous }) {
  const subject = entity ?? previous;
  const key = entity?.key ?? previous.key;
  const fp = entity?.fp ?? previous?.fp ?? '';
  const noteLabel = subject.note !== undefined ? `NT ${String(subject.note).padStart(3, '0')}${subject.version ? ` v${subject.version}` : ''}` : '';
  const what = subject.kind === 'technical-note' && noteLabel ? `${KIND_LABELS[subject.kind]} ${noteLabel}` : `${KIND_LABELS[subject.kind] ?? subject.kind}`;
  const verb = { added: 'new', changed: 'changed', removed: 'removed' }[change];
  const title = `NFS-e: ${verb} ${what} - ${subject.title}`.slice(0, 240);
  return {
    v: 1,
    id: changeId(key, change, fp),
    change,
    kind: subject.kind,
    key,
    title,
    url: subject.url,
    page: subject.page,
    ...(subject.note !== undefined ? { note: subject.note } : {}),
    ...(subject.version ? { version: subject.version } : {}),
    ...(subject.date ? { date: subject.date } : {}),
    ...(subject.dates ? { dates: subject.dates } : {}),
    ...(subject.table ? { table: subject.table, row: subject.row } : {}),
    before: previous ? summary(previous) : null,
    after: entity ? summary(entity) : null
  };
}

function summary(entity) {
  return Object.fromEntries(
    ['title', 'modified', 'size', 'cells', 'dates', 'fp', 'linked', 'sha256', 'canonical', 'version'].filter((field) => entity[field] !== undefined && entity[field] !== '').map((field) => [field, entity[field]])
  );
}
