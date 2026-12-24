// Stable identity of official items and canonical content digests. Issues are opened per item, never per change: a
// technical note is one item whatever its version, URL, or page; an XSD package is one item per environment; a
// schedule row is one item per note and release. Content digests tell a real change from a republication.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { extension, fileName, squash } from './sources.mjs';

const NOTE = /(?:^|[^a-z])(?:nt|nota[-_ ]?t[eé]cnica)(?:[-_ ]?se[-_ /]?cgnfs[-_ ]?e)?(?:[-_ ]?n[oº°]?)?[-_ ]?0*(\d{1,3})(?=\D|$)/i;
export const FILE_KINDS = new Set(['technical-note', 'xsd', 'annex', 'document', 'regulation']);

const pad = (number) => String(number).padStart(3, '0');
const slug = (text) =>
  squash(text)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
const path = (url) => {
  try {
    return new URL(url).pathname.replace(/^\/nfse\/pt-br\//, '');
  } catch {
    return String(url);
  }
};

export function noteNumber(text) {
  const match = NOTE.exec(squash(text));
  return match ? Number(match[1]) : undefined;
}

function environment(url) {
  const text = `${path(url)}`.toLowerCase();
  if (text.startsWith('nfs-e-via/')) return 'nfse-via';
  if (/producao-restrita|prodrest|prod-res/.test(text)) return 'restricted';
  if (/leiaute-e-esquemas-antigos|versoes-anteriores/.test(text)) return 'previous';
  return 'production';
}

// File name without extension, versions, dates, and environment prefixes: the same document across versions and pages.
export function documentStem(url) {
  const ext = extension(url);
  const name = fileName(url).toLowerCase();
  return slug(
    (ext ? name.slice(0, -ext.length) : name)
      .replace(/(?:^|[-_. ])v(?:ers[aã]o)?[-_. ]?\d{1,2}(?:[-_.]\d{1,2}){0,3}(?=\D|$)/g, ' ')
      .replace(/\b\d{8}\b|\d{2}[a-z]{3}\d{4}/g, ' ')
      .replace(/prod-?res(?:trita)?|producao-restrita/g, ' ')
      .replace(/(?:^|[-_ ])\d+(?=[-_ ]|$)/g, ' ')
  );
}

export function annexId(url) {
  const match = /^anexo[-_ ]?([ivxlc]+|[a-z])(?=[-_ .]|$)/i.exec(fileName(url));
  return match ? match[1].toLowerCase() : documentStem(url);
}

// A CGNFS-e regulation by type, number, and year, whether named by its file (`resolucaocgnfsen116032023.pdf`) or by its
// table row ("Resolução CGNFS-e nº 1, de 16/03/2023").
export function regulationId(text) {
  const plain = squash(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const type = /portaria/.test(plain) ? 'portaria' : /resolu/.test(plain) ? 'resolucao' : '';
  const row = /n[o.º°]*\s*(\d+)\s*,?\s*de\s*\d{1,2}\/\d{1,2}\/(\d{4})/.exec(plain);
  if (type && row) return `${type}-${Number(row[1])}-${row[2]}`;
  const file = /(?:resolucao|portaria)[a-z-]*?n(\d{1,3}?)(\d{2})(\d{2})(\d{4})(?:\D|$)/.exec(plain.replace(/[-_ ]/g, ''));
  if (type && file) return `${type}-${Number(file[1])}-${file[4]}`;
  return slug(text);
}

// Subject of a schedule table: the note it schedules (from the table caption or page title), else the page.
function scheduleSubject(entity) {
  const note = noteNumber(entity.table ?? '') ?? noteNumber(entity.title ?? '') ?? noteNumber(path(entity.page));
  return note !== undefined ? `nt-${pad(note)}` : slug(path(entity.page).split('/').pop());
}

// Stable item id of an entity (the hidden marker of its issue).
export function itemId(entity) {
  const key = entity.key ?? '';
  switch (entity.kind) {
    case 'technical-note':
      return `nt:${pad(entity.note)}`;
    case 'schedule':
      if (entity.dates?.date && /^\d{2}\/\d{2}\/\d{4}$/.test(squash(entity.row))) return `deployment:${entity.dates.date}`;
      return `schedule:${scheduleSubject(entity)}:${slug(entity.row)}`;
    case 'xsd':
      return entity.note !== undefined ? `nt:${pad(entity.note)}` : `xsd:${environment(entity.url)}`;
    case 'annex':
      return entity.note !== undefined ? `nt:${pad(entity.note)}` : `annex:${environment(entity.url) === 'nfse-via' ? 'nfse-via:' : ''}${annexId(entity.url)}`;
    case 'document':
      return entity.note !== undefined ? `nt:${pad(entity.note)}` : `doc:${environment(entity.url) === 'nfse-via' ? 'nfse-via:' : ''}${documentStem(entity.url)}`;
    case 'regulation':
      return `regulation:${regulationId(key.startsWith('file:') ? fileName(entity.url) : entity.row ?? entity.title)}`;
    case 'table-row': {
      const note = noteNumber(entity.row ?? '');
      return note !== undefined ? `nt:${pad(note)}` : `row:${path(entity.page)}#${slug(entity.table)}:${slug(entity.row)}`;
    }
    case 'api':
      return key.startsWith('page:') ? `api:${path(entity.url)}` : `api:${slug(entity.row)}`;
    case 'news':
      return `news:${path(entity.url)}`;
    default:
      return `page:${path(entity.url)}`;
  }
}

// --- Content ------------------------------------------------------------------------------------------------------

// Entries of a zip archive (stored or deflated), read from its central directory.
export function unzip(buffer) {
  const data = Buffer.from(buffer);
  let end = -1;
  for (let index = data.length - 22; index >= Math.max(0, data.length - 65557); index -= 1) {
    if (data.readUInt32LE(index) === 0x06054b50) {
      end = index;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip archive');
  const count = data.readUInt16LE(end + 10);
  let offset = data.readUInt32LE(end + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    if (data.readUInt32LE(offset) !== 0x02014b50) throw new Error('corrupt zip central directory');
    const method = data.readUInt16LE(offset + 10);
    const compressed = data.readUInt32LE(offset + 20);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const local = data.readUInt32LE(offset + 42);
    const name = data.toString('utf8', offset + 46, offset + 46 + nameLength);
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    const raw = data.subarray(start, start + compressed);
    if (!name.endsWith('/')) {
      if (method === 0) entries.set(name, raw);
      else if (method === 8) entries.set(name, inflateRawSync(raw));
      else throw new Error(`unsupported zip method ${method} for ${name}`);
    }
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

const sha = (text) => createHash('sha256').update(text).digest('hex');
const baseName = (name) => name.split('/').pop();

// Schemas compared without comments, line endings, indentation, or archive layout.
export function canonicalXsd(entries) {
  const files = [...entries]
    .filter(([name]) => name.toLowerCase().endsWith('.xsd'))
    .map(([name, content]) => [baseName(name), content.toString('utf8').replace(/^\uFEFF/, '').replace(/<!--[\s\S]*?-->/g, '').replace(/>\s+</g, '><').replace(/\s+/g, ' ').trim()])
    .sort(([a], [b]) => a.localeCompare(b));
  if (!files.length) return undefined;
  return sha(files.map(([name, content]) => `${name}\u0000${content}`).join('\u0000'));
}

// A spreadsheet compared by its cell values only (shared strings and sheet values), not by styles or metadata.
export function canonicalXlsx(entries) {
  const text = (name) => entries.get(name)?.toString('utf8') ?? '';
  const strings = [...text('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(([, si]) => [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((match) => match[1]).join(''));
  const sheets = [...entries.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name)).sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]));
  if (!sheets.length) return undefined;
  const values = sheets.map((name) =>
    [...text(name).matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
      .map(([, attributes, body = '']) => {
        const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? /<t[^>]*>([\s\S]*?)<\/t>/.exec(body)?.[1] ?? '';
        return /\bt="s"/.test(attributes) ? strings[Number(value)] ?? '' : value;
      })
      .join('\u0001')
  );
  return sha(values.join('\u0002'));
}

// A PDF compared by its text when `pdftotext` is installed; undefined otherwise.
export function canonicalPdf(buffer, run = execFileSync) {
  const dir = mkdtempSync(join(tmpdir(), 'nfse-watch-'));
  try {
    writeFileSync(join(dir, 'file.pdf'), buffer);
    const text = run('pdftotext', ['-q', join(dir, 'file.pdf'), '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return sha(squash(text));
  } catch {
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// SHA-256 of the bytes and, when the format allows, of the canonical content.
export function digests(url, buffer, { pdf = canonicalPdf } = {}) {
  const result = { sha256: sha(buffer) };
  const ext = extension(url);
  try {
    if (ext === '.zip') result.canonical = canonicalXsd(unzip(buffer));
    else if (ext === '.xlsx') result.canonical = canonicalXlsx(unzip(buffer));
    else if (ext === '.pdf' || buffer.subarray(0, 4).toString('latin1') === '%PDF') result.canonical = pdf(buffer);
  } catch {
    // Unreadable archive: only the byte hash is known.
  }
  if (!result.canonical) delete result.canonical;
  return result;
}
