// Fixtures shared by the social-content tests: review issue markers, a small manifest, and a fake Slack Web API.
import { gzipSync } from 'node:zlib';

export const marker = (manifest) => `<!-- social-content-manifest:v1:${gzipSync(Buffer.from(JSON.stringify(manifest))).toString('base64')} -->`;
export const header = (platform, batch, revision = 1) => `<!-- social-content:batch platform=${platform} batch=${batch} revision=${revision} -->`;
export const manifestOf = (overrides = {}) => ({
  schema_version: 1,
  platform: 'instagram',
  batch_id: '2026-11-30-instagram',
  publication_date: '2026-11-30',
  items: [{ id: 'a', type: 'photo', date: '2026-11-30', publish_at: null }, { id: 'b', type: 'reel', date: '2026-12-02', publish_at: null }],
  approval: { status: 'pending', by: null, at: null, revision: null },
  review: { issue_number: 7, revision: 1 },
  state: {},
  ...overrides
});
export const bodyOf = (manifest, revision = manifest.review?.revision ?? 1) => `${header(manifest.platform, manifest.batch_id, revision)}\n## Batch\n\ntext\n\n${marker(manifest)}\n`;

// A fake fetch for the Slack Web API: records each call (form or JSON body decoded) and answers from `answers`.
export function fakeSlack(answers = {}) {
  const calls = [];
  let ts = 0;
  const fetch = async (url, options = {}) => {
    const method = String(url).replace('https://slack.com/api/', '');
    const type = options.headers?.['content-type'] ?? '';
    const body = type.startsWith('application/json') ? JSON.parse(options.body) : type.startsWith('application/x-www') ? Object.fromEntries(new URLSearchParams(options.body)) : options.body;
    calls.push({ url: String(url), method, body, authorization: options.headers?.authorization });
    if (String(url).startsWith('https://files.example/')) return new Response('OK', { status: 200 });
    if (answers[method]) return new Response(JSON.stringify(answers[method]), { status: 200 });
    if (method === 'chat.postMessage') return new Response(JSON.stringify({ ok: true, channel: body.channel, ts: `100.${++ts}` }), { status: 200 });
    if (method === 'files.getUploadURLExternal') return new Response(JSON.stringify({ ok: true, upload_url: `https://files.example/${body.filename}`, file_id: `F${calls.length}` }), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  return { calls, fetch };
}
