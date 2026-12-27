import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { annexId, canonicalPdf, canonicalXlsx, canonicalXsd, digests, documentStem, itemId, noteNumber, regulationId, unzip } from './items.mjs';
import { SITE } from './sources.mjs';
import { PAGES, zip } from './test-helpers.mjs';

const file = (path, kind, extra = {}) => ({ key: `file:${SITE}pt-br/${path}`, kind, url: `${SITE}pt-br/${path}`, page: `${SITE}pt-br/${path.split('/').slice(0, -1).join('/')}`, ...extra });

describe('itemId', () => {
  it('names a technical note by its number, whatever its version, URL, or page', () => {
    const rtc = itemId(file('biblioteca/documentacao-tecnica/rtc/nt-006-se-cgnfse-leiaute-nfse-via.pdf', 'technical-note', { note: 6 }));
    const via = itemId(file('nfs-e-via/documentacao-tecnica/notas-tecnicas/nt-006-se-cgnfse-leiaute-nfse-via-v-1.00.pdf', 'technical-note', { note: 6, version: '1.00' }));
    assert.equal(rtc, 'nt:006');
    assert.equal(via, rtc);
  });

  it('puts annexes, XSD packages, documents, and table rows that name a note in the note item', () => {
    assert.equal(itemId(file('biblioteca/documentacao-tecnica/rtc/anexovii-indop_ibscbs_v1-03-00-nt009.xlsx', 'annex', { note: 9 })), 'nt:009');
    assert.equal(itemId({ key: `row:${PAGES.rtc}#t:Nota Técnica 011 v1.00`, kind: 'table-row', page: PAGES.rtc, url: PAGES.rtc, table: 't', row: 'Nota Técnica 011 v1.00 11/12/2026' }), 'nt:011');
  });

  it('names XSD packages per environment and annexes by number across environments', () => {
    assert.equal(itemId(file('biblioteca/documentacao-tecnica/documentacao-atual/esquemas-xsd-v1.02-20261208.zip', 'xsd')), 'xsd:production');
    assert.equal(itemId(file('biblioteca/documentacao-tecnica/producao-restrita/esquemas-xsd-producao-restrita-20261208.zip', 'xsd')), 'xsd:restricted');
    assert.equal(itemId(file('nfs-e-via/documentacao-tecnica/arquivos-dos-esquemas-xsd/schemas_v1-01_atualizado.zip', 'xsd')), 'xsd:nfse-via');
    const current = itemId(file('biblioteca/documentacao-tecnica/documentacao-atual/anexo-i-sefin-adn-dps-nfse-snnfse-v1.02-20261208.xlsx', 'annex'));
    const restricted = itemId(file('biblioteca/documentacao-tecnica/producao-restrita/anexo_i-sefin_adn-dps_nfse-snnfse_prodrest-v1-02-20261210.xlsx', 'annex'));
    assert.equal(current, 'annex:i');
    assert.equal(restricted, current);
    assert.equal(annexId(`${SITE}pt-br/x/anexovii-indop.xlsx`), 'vii');
  });

  it('names a document by its stem without versions, dates, and environment prefixes', () => {
    assert.equal(documentStem(`${SITE}pt-br/x/prod-res-manual-municipios-emissor-publico-api-snnfse-v1-2-20261123.pdf`), 'manual-municipios-emissor-publico-api-snnfse');
    assert.equal(itemId(file('biblioteca/documentacao-tecnica/documentacao-atual/manual-municipios-emissor-publico-api-snnfse-v1.0-20250317.pdf', 'document')), 'doc:manual-municipios-emissor-publico-api-snnfse');
  });

  it('names a schedule row by its note and release, a deployment row by its date', () => {
    const release = { key: `row:${PAGES.nt009Schedule}#c:Release 4`, kind: 'schedule', page: PAGES.nt009Schedule, url: PAGES.nt009Schedule, table: 'Cronograma de implantações dos releases da Nota Técnica 009', row: 'Release 4', dates: { columns: {} } };
    assert.equal(itemId(release), 'schedule:nt-009:release-4');
    assert.equal(itemId({ ...release, table: 'Cronograma', title: 'x', page: `${PAGES.updates}/cronograma-geral`, row: 'Release 1' }), 'schedule:cronograma-geral:release-1');
    assert.equal(itemId({ ...release, row: '27/11/2026', dates: { date: '2026-11-27', columns: {} } }), 'deployment:2026-11-27');
  });

  it('names a regulation the same by its file and its table row', () => {
    assert.equal(regulationId('resolucaocgnfsen930122025.pdf'), 'resolucao-9-2025');
    assert.equal(regulationId('Resolução CGNFS-e nº 9, de 30/12/2025 Dispõe sobre'), 'resolucao-9-2025');
    assert.equal(itemId({ key: 'row:x', kind: 'regulation', page: 'p', url: 'p', row: 'Portaria SE/CGNFS-e nº 1, de 02/01/2025' }), 'regulation:portaria-1-2025');
  });

  it('names API rows, pages, and news', () => {
    assert.equal(itemId({ key: `row:${PAGES.api}#t:SEFIN NACIONAL (2)`, kind: 'api', page: PAGES.api, url: PAGES.api, row: 'SEFIN NACIONAL (2)' }), 'api:sefin-nacional-2');
    assert.equal(itemId({ key: `page:${PAGES.api}`, kind: 'api', page: PAGES.api, url: PAGES.api }), 'api:biblioteca/documentacao-tecnica/apis-prod-restrita-e-producao');
    assert.equal(itemId({ key: `page:${PAGES.rtc}`, kind: 'page', page: PAGES.rtc, url: PAGES.rtc }), 'page:biblioteca/documentacao-tecnica/rtc');
    assert.equal(itemId({ key: 'news:u', kind: 'news', url: `${PAGES.news}/nova-nt` }), 'news:noticias/nova-nt');
    assert.equal(noteNumber('Nota Técnica SE/CGNFS-e nº 015'), 15);
  });
});

describe('content digests', () => {
  const schema = (spacing) => `<?xml version="1.0"?>${spacing}<!-- generated ${spacing.length} -->${spacing}<xs:schema>${spacing}<xs:element name="DPS"/>${spacing}</xs:schema>`;

  it('reads stored and deflated zip entries', () => {
    assert.equal(unzip(zip({ 'a.txt': 'hello', 'dir/': '' })).get('a.txt').toString(), 'hello');
    assert.equal(unzip(zip({ 'b.xsd': '<xs:schema/>' }, { deflate: true })).get('b.xsd').toString(), '<xs:schema/>');
    assert.throws(() => unzip(Buffer.from('not a zip')), /not a zip/);
  });

  it('treats a repacked XSD package with the same schemas as the same canonical content', () => {
    const original = zip({ 'xsd/DPS_v1.02.xsd': schema('\n  '), 'xsd/tipos.xsd': '<xs:schema/>' });
    const repacked = zip({ 'DPS_v1.02.xsd': schema('\r\n\t'), 'tipos.xsd': '<xs:schema/>\n' });
    const changed = zip({ 'DPS_v1.02.xsd': schema('\n').replace('DPS', 'DPS2'), 'tipos.xsd': '<xs:schema/>' });
    const url = `${SITE}pt-br/x/esquemas-xsd.zip`;
    const [a, b, c] = [original, repacked, changed].map((buffer) => digests(url, buffer));
    assert.notEqual(a.sha256, b.sha256);
    assert.equal(a.canonical, b.canonical);
    assert.notEqual(a.canonical, c.canonical);
    assert.equal(canonicalXsd(unzip(zip({ 'readme.txt': 'x' }))), undefined);
  });

  it('compares spreadsheets by cell values only', () => {
    const sheet = (style) => `<worksheet><sheetData><row><c r="A1" t="s"${style}><v>0</v></c><c r="B1"><v>42</v></c></row></sheetData></worksheet>`;
    const workbook = (style, value = 'tpMoeda') => zip({ 'xl/sharedStrings.xml': `<sst><si><t>${value}</t></si></sst>`, 'xl/worksheets/sheet1.xml': sheet(style), 'docProps/core.xml': `<modified>${style}</modified>` });
    const a = canonicalXlsx(unzip(workbook('')));
    assert.equal(a, canonicalXlsx(unzip(workbook(' s="3"'))));
    assert.notEqual(a, canonicalXlsx(unzip(workbook('', 'cMoeda'))));
  });

  it('compares PDFs by their text when pdftotext runs, and by bytes otherwise', () => {
    assert.equal(canonicalPdf(Buffer.from('%PDF'), () => 'Nota  Técnica\n015 '), canonicalPdf(Buffer.from('%PDF-2'), () => 'Nota Técnica 015'));
    assert.equal(canonicalPdf(Buffer.from('%PDF'), () => {
      throw new Error('pdftotext: not found');
    }), undefined);
    const result = digests(`${SITE}pt-br/x/nt.pdf`, Buffer.from('%PDF-1.7'), { pdf: () => undefined });
    assert.deepEqual(Object.keys(result), ['sha256']);
    assert.deepEqual(Object.keys(digests(`${SITE}pt-br/x/bad.zip`, Buffer.from('broken'))), ['sha256']);
  });
});
