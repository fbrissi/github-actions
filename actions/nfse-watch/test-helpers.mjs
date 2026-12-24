// Test helpers: the saved gov.br pages, an in-memory GitHub issue tracker, and a minimal zip writer.
import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SITE, apiUrl } from './sources.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

export const PAGES = {
  rtc: `${SITE}pt-br/biblioteca/documentacao-tecnica/rtc`,
  restricted: `${SITE}pt-br/biblioteca/documentacao-tecnica/producao-restrita`,
  current: `${SITE}pt-br/biblioteca/documentacao-tecnica/documentacao-atual`,
  updates: `${SITE}pt-br/biblioteca/documentacao-tecnica/atualizacoes-e-implantacoes`,
  nt009Schedule: `${SITE}pt-br/biblioteca/documentacao-tecnica/atualizacoes-e-implantacoes/cronograma-das-releases-da-nota-tecnica-009`,
  api: `${SITE}pt-br/biblioteca/documentacao-tecnica/apis-prod-restrita-e-producao`,
  old: `${SITE}pt-br/biblioteca/documentacao-tecnica/leiaute-e-esquemas-antigos`,
  viaNotes: `${SITE}pt-br/nfs-e-via/documentacao-tecnica/notas-tecnicas`,
  news: `${SITE}pt-br/noticias`
};

// Real gov.br `++api++` responses saved on 2026-12-24 (without `@components`), one file per page.
export function fixtureName(url) {
  return `${decodeURIComponent(new URL(url).pathname).replace('/nfse/++api++/pt-br/', '').replace(/\//g, '__')}.json`;
}

export function fixture(page) {
  return JSON.parse(readFileSync(join(FIXTURES, fixtureName(apiUrl(page))), 'utf8'));
}

// fetchJson over the fixtures; `edit(page, data)` changes a page before it is served, `pages` adds new ones, `fail`
// makes pages fail.
export function fixtureFetcher({ edit = () => {}, pages = {}, fail = [] } = {}) {
  return async (url) => {
    const page = Object.keys(pages).find((candidate) => apiUrl(candidate) === url);
    if (page) return structuredClone(pages[page]);
    if (fail.some((candidate) => apiUrl(candidate) === url)) throw new Error(`GET ${url} failed with HTTP 503`);
    const data = JSON.parse(readFileSync(join(FIXTURES, fixtureName(url)), 'utf8'));
    edit(url.replace(`${SITE}++api++/`, SITE).replace(/\?.*$/, ''), data);
    return data;
  };
}

// A gov fetcher over the fixtures; file bytes come from `files` (by URL), else the URL itself.
export function fakeGov(options = {}, files = {}) {
  const json = fixtureFetcher(options);
  return {
    json,
    // pdftotext is not needed to test the watcher: PDFs compare by bytes here.
    digestOptions: { pdf: () => undefined },
    async file(url) {
      if (files[url] instanceof Error) throw files[url];
      return Buffer.from(files[url] ?? `bytes of ${url}`);
    }
  };
}

// In-memory GitHub issues: the REST routes the watcher uses.
export function fakeGitHub(repo = 'octo/app') {
  const issues = [];
  const calls = [];
  const find = (number) => issues.find((issue) => issue.number === Number(number));
  const api = {
    issues,
    calls,
    find,
    seed(issue) {
      const created = { number: issues.length + 1, state: 'open', state_reason: null, labels: [], comments: [], body: '', title: '', ...issue };
      created.labels = created.labels.map((label) => (typeof label === 'string' ? { name: label } : label));
      issues.push(created);
      return created;
    },
    async request(method, path, body) {
      calls.push({ method, path, body });
      const url = new URL(path, 'https://api.github.com');
      const parts = url.pathname.replace(`/repos/${repo}/`, '').split('/');
      if (parts[0] !== 'issues') throw Object.assign(new Error(`unexpected ${method} ${path}`), { status: 404 });
      if (method === 'GET' && parts.length === 1) {
        const label = url.searchParams.get('labels');
        const state = url.searchParams.get('state') ?? 'open';
        return { data: issues.filter((issue) => (!label || issue.labels.some((entry) => entry.name === label)) && (state === 'all' || issue.state === state)).map((issue) => structuredClone(issue)) };
      }
      if (method === 'POST' && parts.length === 1) return { data: api.seed({ title: body.title, body: body.body, labels: body.labels ?? [], assignees: body.assignees }) };
      const issue = find(parts[1]);
      if (!issue) throw Object.assign(new Error(`issue ${parts[1]} not found`), { status: 404 });
      if (method === 'GET' && parts.length === 2) return { data: structuredClone(issue) };
      if (method === 'PATCH' && parts.length === 2) {
        Object.assign(issue, body);
        return { data: issue };
      }
      if (method === 'POST' && parts[2] === 'comments') {
        issue.comments.push(body.body);
        return { data: { id: issue.comments.length } };
      }
      if (method === 'POST' && parts[2] === 'labels') {
        for (const name of body.labels) if (!issue.labels.some((entry) => entry.name === name)) issue.labels.push({ name });
        return { data: issue.labels };
      }
      throw Object.assign(new Error(`unexpected ${method} ${path}`), { status: 404 });
    },
    async paginate(path) {
      return (await api.request('GET', path)).data;
    }
  };
  return api;
}

// Minimal zip (stored, or deflated with `deflate`) for archive tests.
export function zip(entries, { deflate = false } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const raw = Buffer.from(content);
    const data = deflate ? deflateRawSync(raw) : raw;
    const method = deflate ? 8 : 0;
    const fileName = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(fileName.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(fileName.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, fileName, data);
    centrals.push(central, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
