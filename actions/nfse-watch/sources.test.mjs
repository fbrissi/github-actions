import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { apiUrl, canonicalUrl, classifyFile, crawl, diff, isoDates, pageEntities, parseHtmlTables, rowDates, SITE, tableRows } from './sources.mjs';
import { PAGES, fixture, fixtureFetcher } from './test-helpers.mjs';

const byKey = (entities) => new Map(entities.map((entity) => [entity.key, entity]));

describe('urls', () => {
  it('reads pages through the ++api++ JSON of the NFS-e site only', () => {
    assert.equal(apiUrl(`${PAGES.rtc}/`), `${SITE}++api++/pt-br/biblioteca/documentacao-tecnica/rtc?metadata_fields=modified&metadata_fields=getObjSize&metadata_fields=effective&b_size=500`);
    assert.throws(() => apiUrl('https://example.com/nfse'), /only https:\/\/www.gov.br\/nfse\//);
  });

  it('canonicalizes file links without the Plone view suffixes', () => {
    assert.equal(canonicalUrl('/nfse/pt-br/x/nt-011.pdf/@@display-file/file?a=1#b'), `${SITE}pt-br/x/nt-011.pdf`);
    assert.equal(canonicalUrl('https://www.gov.br/nfse/pt-br/x/anexo.xlsx/@@download/file'), `${SITE}pt-br/x/anexo.xlsx`);
    assert.equal(canonicalUrl('https://www.gov.br/nfse/pt-br/x/page/view'), `${SITE}pt-br/x/page`);
    assert.equal(canonicalUrl('http://[bad'), '');
  });
});

describe('classifyFile', () => {
  const cases = [
    ['rtc/nt-011-se-cgnfse-v1-0.pdf', 'NT 011- SE-CGNFSe - V1.0.pdf', { kind: 'technical-note', note: 11, version: '1.0' }],
    ['rtc/nt-008-se-cgnfse-danfse-20261215-v-1-03-01.pdf', '', { kind: 'technical-note', note: 8, version: '1.03.01' }],
    ['rtc/nota-tecnica-009-se-cgnfs-e-v-1-01.pdf', '', { kind: 'technical-note', note: 9, version: '1.01' }],
    ['rtc/nota-tecnica-se-cgnfs-e-no-002-de-28-de-fevereiro-de-2025', 'Nota Técnica SE/CGNFS-e nº 002', { kind: 'technical-note', note: 2, version: undefined }],
    ['producao-restrita/nt-004-se-cgnfse-novo-layout-rtc-v2-00-20251210.pdf', '', { kind: 'technical-note', note: 4, version: '2.00' }],
    ['nt-015-se-cgnfse-v1-00.pdf', '', { kind: 'technical-note', note: 15, version: '1.00' }],
    ['rtc/anexovii-indop_ibscbs_v1-03-00-nt009.xlsx', '', { kind: 'annex', note: 9, version: '1.03.00' }],
    ['documentacao-atual/esquemas-xsd-v1.02-20261208.zip', '', { kind: 'xsd', note: undefined, version: '1.02' }],
    ['rtc/pl_nfse_nt04_rtcv101-esquemas.zip', '', { kind: 'xsd', note: 4, version: undefined }],
    ['documentacao-atual/manual-municipios-api-adn-snnfse-v2.0-20251125.pdf', '', { kind: 'document', note: undefined, version: '2.0' }]
  ];
  for (const [path, title, expected] of cases) {
    it(`classifies ${path}`, () => {
      const info = classifyFile(`${SITE}pt-br/biblioteca/documentacao-tecnica/${path}`, title);
      assert.deepEqual({ kind: info.kind, note: info.note, version: info.version }, expected);
    });
  }
});

describe('tables', () => {
  it('keys rows by section and row header, carrying a rowspan header down', () => {
    const block = Object.values(fixture(PAGES.api).blocks).find((entry) => entry['@type'] === 'html');
    const table = parseHtmlTables(block.html)[0];
    assert.deepEqual(table.headers, ['SISTEMA', 'PRODUÇÃO RESTRITA (Homologação/Testes)', 'PRODUÇÃO']);
    const rows = tableRows(table);
    assert.deepEqual(rows.slice(0, 3).map((row) => row.key), ['SEFIN NACIONAL', 'SEFIN NACIONAL (2)', 'ADN']);
    assert.match(rows[1].values[1].text, /Ambiente 2 · v1.02/);
    assert.ok(rows[1].values[1].links.includes('https://sefin.nfse.gov.br/v2/docs/index'));
  });

  it('names rows under a colgroup header with the section', () => {
    const { entities } = pageEntities(PAGES.current, fixture(PAGES.current));
    const keys = entities.filter((entity) => entity.key.startsWith('row:')).map((entity) => entity.row);
    assert.ok(keys.includes('DOCUMENTOS / Esquemas XSD'));
    assert.ok(keys.includes('ENDPOINTS / Sefin Nacional'));
  });

  it('dates schedule columns by restricted production and production, and a deployment row by its date', () => {
    assert.deepEqual(isoDates('20/10/2026 e 31/02/2026 e 08/12/2026'), ['2026-10-20', '2026-12-08']);
    const release = rowDates({ header: 'RELEASE', name: 'Release 4', values: [{ header: 'ENTRADA EM PRODUÇÃO RESTRITA', text: '24/12/2026' }, { header: 'ENTRADA EM PRODUÇÃO', text: '24/12/2026 Previsto' }] });
    assert.deepEqual([release.restrictedProduction, release.production], ['2026-12-24', '2026-12-24']);
    const deployment = rowDates({ header: 'DATA DE IMPLANTAÇÃO', name: '27/11/2026', values: [{ header: 'AMBIENTE DE PRODUÇÃO', text: '—' }, { header: 'AMBIENTE DE PRODUÇÃO RESTRITA', text: 'vigência iniciando em 01/11/2026' }] });
    assert.deepEqual([deployment.date, deployment.restrictedProduction, deployment.production], ['2026-11-27', '2026-11-27', undefined]);
  });

  it('reads slate tables', () => {
    const { entities } = pageEntities(PAGES.restricted, fixture(PAGES.restricted));
    const row = entities.find((entity) => entity.row === 'Guias e Manuais');
    assert.equal(row.kind, 'table-row');
    assert.match(row.cells[1].text, /Guia para Utilização do Módulo de Apuração Nacional/);
  });

  it('rejects a page that is not a page document', () => {
    assert.throws(() => pageEntities(PAGES.rtc, { message: 'Not found' }), /not a page document/);
    assert.throws(() => pageEntities(PAGES.rtc, { '@type': 'Document' }), /neither blocks nor items/);
  });
});

describe('crawl', () => {
  it('discovers every page, file, row, and news item of the official site', async () => {
    const result = await crawl({ fetchJson: fixtureFetcher() });
    assert.deepEqual(result.failures, []);
    assert.equal(result.pages.length, 18);
    assert.ok(result.pages.includes(PAGES.nt009Schedule), 'finds the cronograma page under Atualizações e implantações');
    const notes = result.entities.filter((entity) => entity.kind === 'technical-note').map((entity) => `${entity.note} ${entity.version}`);
    assert.ok(notes.includes('11 1.0'), 'NT 011 v1.0');
    assert.ok(notes.includes('8 1.03.01'), 'NT 008 v1.03.01');
    assert.ok(notes.includes('10 1.00'), 'NT 010 of NFS-e Via');
    assert.equal(byKey(result.entities).get(`file:${PAGES.rtc}/nt-011-se-cgnfse-v1-0.pdf`).fp, '2026-12-19T01:27:27+00:00|460.0 KB');
    const release4 = result.entities.find((entity) => entity.page === PAGES.nt009Schedule && entity.row === 'Release 4');
    assert.equal(release4.kind, 'schedule');
    assert.deepEqual([release4.dates.restrictedProduction, release4.dates.production], ['2026-12-24', '2026-12-24']);
    assert.ok(result.entities.some((entity) => entity.kind === 'api' && entity.key.startsWith(`row:${PAGES.api}`)));
    assert.ok(result.entities.some((entity) => entity.kind === 'regulation'));
    assert.ok(result.entities.filter((entity) => entity.kind === 'news').length >= 50);
    assert.ok(result.entities.filter((entity) => entity.kind === 'xsd').length >= 5);
  });

  it('keeps crawling the other pages when one fails, and stops at the page limit', async () => {
    const result = await crawl({ fetchJson: fixtureFetcher({ fail: [PAGES.rtc] }) });
    assert.deepEqual(result.failures, [{ page: PAGES.rtc, error: `GET ${apiUrl(PAGES.rtc)} failed with HTTP 503` }]);
    assert.ok(result.entities.some((entity) => entity.page === PAGES.nt009Schedule));
    const limited = await crawl({ fetchJson: fixtureFetcher(), maxPages: 4 });
    assert.equal(limited.pages.length, 4);
    assert.match(limited.failures[0].error, /page limit \(4\)/);
  });
});

describe('diff', () => {
  const baseline = async () => diff({}, (await crawl({ fetchJson: fixtureFetcher() })).entities).state;
  const changesWith = async (state, options) => diff(state, (await crawl({ fetchJson: fixtureFetcher(options) })).entities).changes;

  it('reports nothing when the official pages did not change', async () => {
    assert.deepEqual(await changesWith(await baseline()), []);
  });

  it('reports a new technical note of any number, without a duplicate page change', async () => {
    const edit = (page, data) => {
      if (page !== PAGES.rtc) return;
      data.items.unshift({ '@id': `${PAGES.rtc}/nt-015-se-cgnfse-v1-00.pdf`, '@type': 'File', title: 'NT 015 - SE-CGNFSe - v1.00.pdf', modified: '2027-01-08T10:00:00+00:00', getObjSize: '512.0 KB' });
      const html = Object.values(data.blocks).find((block) => block['@type'] === 'html');
      html.html = html.html.replace('<tbody>', `<tbody><tr><th scope="row">Nota Técnica 015 v1.00 08/01/2027</th><td><p><a href="${PAGES.rtc}/nt-015-se-cgnfse-v1-00.pdf">NT 015</a></p></td></tr>`);
    };
    const changes = await changesWith(await baseline(), { edit });
    const note = changes.find((change) => change.kind === 'technical-note');
    assert.deepEqual([note.change, note.note, note.version], ['added', 15, '1.00']);
    assert.equal(note.title, 'NFS-e: new technical note NT 015 v1.00 - NT 015 - SE-CGNFSe - v1.00.pdf');
    assert.match(note.id, /^[a-f0-9]{12}$/);
    assert.ok(changes.some((change) => change.kind === 'table-row' && change.change === 'added'));
    assert.ok(!changes.some((change) => change.kind === 'page'), 'the page text change is covered by the file and row changes');
  });

  it('reports a new cronograma page of another note with dated rows', async () => {
    const NT015 = `${PAGES.updates}/cronograma-das-releases-da-nota-tecnica-015`;
    const schedule = fixture(PAGES.nt009Schedule);
    schedule.title = 'Cronograma das releases da Nota Técnica 015';
    const edit = (page, data) => {
      if (page === PAGES.updates) data.items.push({ '@id': NT015, '@type': 'Document', title: schedule.title });
    };
    const changes = await changesWith(await baseline(), { edit, pages: { [NT015]: schedule } });
    assert.ok(changes.some((change) => change.kind === 'page' && change.change === 'added' && change.url === NT015));
    const rows = changes.filter((change) => change.kind === 'schedule' && change.page === NT015);
    assert.equal(rows.length, 4);
    assert.equal(rows.find((row) => row.row === 'Release 1').dates.production, '2026-12-08');
  });

  it('reports a changed date of a schedule row with its previous and current cells', async () => {
    const edit = (page, data) => {
      if (page !== PAGES.nt009Schedule) return;
      for (const block of Object.values(data.blocks)) if (block['@type'] === 'html') block.html = block.html.replace(/(Release 4[\s\S]*?)24\/12\/2026([\s\S]*?)24\/12\/2026/, '$115/01/2027$215/01/2027');
    };
    const changes = await changesWith(await baseline(), { edit });
    assert.equal(changes.length, 1);
    const [change] = changes;
    assert.deepEqual([change.kind, change.change], ['schedule', 'changed']);
    assert.deepEqual([change.dates.restrictedProduction, change.dates.production], ['2027-01-15', '2027-01-15']);
    assert.match(change.before.cells[1].text, /24\/12\/2026/);
    assert.match(change.after.cells[1].text, /15\/01\/2027/);
  });

  it('reports an XSD package replaced at the same URL and an API table change', async () => {
    const edit = (page, data) => {
      if (page === PAGES.current) Object.assign(data.items.find((entry) => entry['@id'].endsWith('esquemas-xsd-v1.02-20261208.zip')), { modified: '2027-01-10T12:00:00+00:00', getObjSize: '40.0 KB' });
      if (page === PAGES.api) {
        const block = Object.values(data.blocks).find((entry) => entry['@type'] === 'html');
        block.html = block.html.replace('Ambiente 2 · v1.02 (Releases 1, 2 e 3)', 'Ambiente 2 · v1.03 (Release 4)');
      }
    };
    const changes = await changesWith(await baseline(), { edit });
    const xsd = changes.find((change) => change.kind === 'xsd');
    assert.equal(xsd.change, 'changed');
    assert.deepEqual([xsd.before.size, xsd.after.size], ['39.2 KB', '40.0 KB']);
    assert.ok(changes.some((change) => change.kind === 'api' && change.change === 'changed'));
  });

  it('reports a page whose text alone changed, a removed file, and new news', async () => {
    const edit = (page, data) => {
      if (page === PAGES.viaNotes) Object.values(data.blocks).find((block) => block['@type'] === 'slate').value = [{ type: 'p', children: [{ text: 'Texto novo publicado pelo CGNFS-e.' }] }];
      if (page === PAGES.old) data.items = data.items.filter((item) => !item['@id'].endsWith('manual-portal-municipal-nfs-e-v11.pdf'));
      if (page === PAGES.news) data.items.unshift({ '@id': `${PAGES.news}/publicada-a-nota-tecnica-015`, '@type': 'News Item', title: 'Publicada a Nota Técnica 015', effective: '2027-01-08T10:00:00+00:00' });
    };
    const changes = await changesWith(await baseline(), { edit });
    assert.ok(changes.some((change) => change.kind === 'page' && change.change === 'changed' && change.url === PAGES.viaNotes));
    const removed = changes.find((change) => change.change === 'removed');
    assert.deepEqual([removed.kind, removed.after, removed.url], ['document', null, `${PAGES.old}/manual-portal-municipal-nfs-e-v11.pdf`]);
    const news = changes.find((change) => change.kind === 'news');
    assert.deepEqual([news.change, news.date], ['added', '2027-01-08']);
  });

  it('keeps the state of a failed page and never reports its items as removed', async () => {
    const state = await baseline();
    const result = await crawl({ fetchJson: fixtureFetcher({ fail: [PAGES.rtc] }) });
    const { changes, state: next } = diff(state, result.entities, result.failures);
    assert.deepEqual(changes, []);
    assert.ok(next[`file:${PAGES.rtc}/nt-011-se-cgnfse-v1-0.pdf`]);
  });

  it('keeps news that left the listing so a reappearance is not new', () => {
    const news = { kind: 'news', fp: 'x', page: 'p', url: 'u', title: 't' };
    const { changes, state } = diff({ 'news:u': news }, []);
    assert.deepEqual(changes, []);
    assert.deepEqual(state['news:u'], news);
  });

  it('ignores a file seen only as a link when it gains metadata, and keeps its content digests', () => {
    const before = { 'file:u': { kind: 'document', fp: '', page: 'p', url: 'u', title: 't', sha256: 'abc' } };
    const { changes, state } = diff(before, [{ key: 'file:u', kind: 'document', fp: '2027|1 KB', page: 'p', url: 'u', title: 't' }]);
    assert.deepEqual(changes, []);
    assert.equal(state['file:u'].sha256, 'abc');
  });
});
