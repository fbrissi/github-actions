import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  batchWeek,
  escape,
  eventMessage,
  findReviewMarker,
  largeNote,
  link,
  manualMessage,
  reviewMarker,
  reviewMessage,
  runFailureMessage,
  slackFor,
  tokenExpiryMessage,
  tokenNotSavedMessage,
  transitions
} from './slack.mjs';
import { fakeSlack, manifestOf } from './test-helpers.mjs';

const TOKEN = 'xoxb-test-token';

describe('Slack client', () => {
  it('is off without a token or a channel', () => {
    assert.equal(slackFor('', 'C1'), null);
    assert.equal(slackFor(TOKEN, ' '), null);
  });

  it('posts, updates, and uploads a file in a thread with the bot token', async () => {
    const slack = fakeSlack();
    const client = slackFor(TOKEN, 'C1', { fetch: slack.fetch });
    const posted = await client.post('hello');
    assert.deepEqual(posted, { channel: 'C1', ts: '100.1' });
    await client.update('100.1', 'edited', { channel: 'C2' });
    await client.upload({ bytes: Buffer.from('abc'), filename: 'a.jpg', title: 'a', threadTs: '100.1' });
    await client.upload({ bytes: Buffer.from('abcd'), filename: 'b.mp4', share: false });
    await client.update('100.1', 'with files', { fileIds: ['F7'] });
    assert.deepEqual(slack.calls.map((call) => call.method === call.url ? call.url : call.method), ['chat.postMessage', 'chat.update', 'files.getUploadURLExternal', 'https://files.example/a.jpg', 'files.completeUploadExternal', 'files.getUploadURLExternal', 'https://files.example/b.mp4', 'files.completeUploadExternal', 'chat.update']);
    assert.deepEqual(slack.calls[7].body, { files: JSON.stringify([{ id: 'F6', title: 'b.mp4' }]) });
    assert.deepEqual(slack.calls[8].body, { channel: 'C1', ts: '100.1', text: 'with files', file_ids: ['F7'] });
    assert.ok(slack.calls.filter((call) => !call.url.startsWith('https://files.example/')).every((call) => call.authorization === `Bearer ${TOKEN}`));
    assert.equal(slack.calls[3].authorization, undefined);
    assert.deepEqual(slack.calls[1].body, { channel: 'C2', ts: '100.1', text: 'edited' });
    assert.deepEqual(slack.calls[2].body, { filename: 'a.jpg', length: '3' });
    assert.deepEqual(slack.calls[4].body, { files: JSON.stringify([{ id: 'F3', title: 'a' }]), channel_id: 'C1', thread_ts: '100.1' });
  });

  it('reports the Slack error code and never the token', async () => {
    const slack = fakeSlack({ 'chat.postMessage': { ok: false, error: 'not_in_channel' } });
    const client = slackFor(TOKEN, 'C1', { fetch: slack.fetch });
    await assert.rejects(client.post('x'), (error) => /chat\.postMessage failed: not_in_channel/.test(error.message) && !error.message.includes(TOKEN));
  });
});

describe('Slack review message of a partial batch', () => {
  const failures = [{ rule: 'em-dash', reason: '<!here>', excerpt: 'quoted copy' }];
  const text = (failed_items) => reviewMessage({ manifest: manifestOf({ failed_items }), issueUrl: 'https://github.com/octo/app/issues/7', issueNumber: 7 });

  it('counts the items the copy guard left out, with rule ids only', () => {
    assert.match(text([{ id: 'c', failures }]), /\n1 item was left out by the copy guard \(em-dash\); see the issue\.\n/);
    assert.match(text([{ id: 'c' }, { id: 'd' }]), /\n2 items were left out by the copy guard; see the issue\.\n/);
    assert.doesNotMatch(text([{ id: 'c', failures }]), /<!here>|quoted copy/);
  });

  it('is unchanged without failed items', () => {
    for (const value of [undefined, [], 'x']) assert.doesNotMatch(text(value), /left out/);
  });
});

describe('Slack messages', () => {
  const manifest = manifestOf({
    platform: 'instagram',
    review: { revision: 2 },
    items: [
      { id: 'a', type: 'photo', date: '2026-11-30', caption: 'Line <one> & more\nsecond line', drive: { folder_url: 'https://drive.google.com/drive/folders/F1' } },
      { id: 'b', type: 'reel', date: '2026-12-02', title: 'Reel title', caption: 'Reel text', drive: { folder_url: 'https://drive.google.com/drive/folders/F2' } }
    ]
  });

  it('escapes mrkdwn and refuses unsafe links', () => {
    assert.equal(escape('a < b & c > d'), 'a &lt; b &amp; c &gt; d');
    assert.equal(link('https://x.test/a', 'A|B'), '<https://x.test/a|A/B>');
    assert.equal(link('javascript:alert(1)', 'bad'), 'bad');
  });

  it('builds the review message with week, links, commands, and captions', () => {
    assert.equal(batchWeek(manifest), '2026-11-30 to 2026-12-02');
    const text = reviewMessage({ manifest, issueUrl: 'https://github.com/o/r/issues/7', issueNumber: 7, commands: { approve: '/ok' } });
    assert.match(text, /^\*Instagram batch ready for review\*: week of 2026-11-30 to 2026-12-02, revision 2, 2 items\./);
    assert.match(text, /<https:\/\/github\.com\/o\/r\/issues\/7\|Review issue #7> \| Drive: <https:\/\/drive\.google\.com\/drive\/folders\/F1\|2026-11-30>, <https:\/\/drive\.google\.com\/drive\/folders\/F2\|2026-12-02>/);
    assert.match(text, /Approve with `\/ok` or ask for changes with `\/adjust <id>: <change>`/);
    assert.match(text, /`a` photo, 2026-11-30\n> Line &lt;one&gt; &amp; more\n> second line/);
    assert.match(text, /\*Reel title\*/);
  });

  it('marks the review message approved', () => {
    const text = reviewMessage({ manifest, issueUrl: 'https://github.com/o/r/issues/7', issueNumber: 7, approval: { by: 'ana', revision: 2 } });
    assert.match(text, /^\*Approved\* by ana \(revision 2\)\./);
    assert.doesNotMatch(text, /Approve with/);
  });

  it('keeps the review message under the Slack text limit', () => {
    const many = manifestOf({ items: Array.from({ length: 40 }, (_, index) => ({ id: `i${index}`, type: 'photo', date: '2026-11-30', caption: 'x'.repeat(400) })) });
    const text = reviewMessage({ manifest: many, issueUrl: 'https://github.com/o/r/issues/7', issueNumber: 7 });
    assert.ok(text.length <= 4000);
    assert.match(text, /more items on the issue\.$/);
  });

  it('records and finds the review message of a revision', () => {
    const comments = [{ body: reviewMarker({ channel: 'C1', ts: '1.1', revision: 1 }) }, { body: `Sent\n\n${reviewMarker({ channel: 'C1', ts: '2.2', revision: 2 })}` }, { body: 'other' }];
    assert.deepEqual(findReviewMarker(comments, 2), { channel: 'C1', ts: '2.2', revision: 2, files: [], large: [] });
    assert.equal(findReviewMarker(comments, 3), null);
    const withMedia = [{ body: reviewMarker({ channel: 'C1', ts: '3.3', revision: 3, files: ['F1', 'F2'], large: ['b.1'] }) }];
    assert.equal(withMedia[0].body, '<!-- social-content:slack-review channel=C1 ts=3.3 revision=3 files=F1,F2 large=b.1 -->');
    assert.deepEqual(findReviewMarker(withMedia, 3), { channel: 'C1', ts: '3.3', revision: 3, files: ['F1', 'F2'], large: ['b.1'] });
  });

  it('turns a repetition the run added to the item history into a repeated event', () => {
    const before = manifestOf({ items: [{ id: 'a' }, { id: 'm' }], state: { a: { status: 'published', url: 'https://x.com/i/1' }, m: { status: 'manual' } } });
    const after = { ...before, state: {
      a: { status: 'published', url: 'https://x.com/i/1', history: [{ url: 'https://x.com/i/2', trigger: 'repeat' }] },
      m: { status: 'manual', history: [{ trigger: 'repeat' }] }
    } };
    const events = transitions(before, after);
    assert.deepEqual(events.map((event) => `${event.kind}:${event.item.id}`), ['repeated:a']);
    assert.equal(events[0].repeat.url, 'https://x.com/i/2');
    const open = { ...before, state: { ...before.state, a: { status: 'published', history: [{ trigger: 'repeat', status: 'pending' }] } } };
    assert.deepEqual(transitions(before, open).map((event) => event.kind), ['repeat-unknown']);
    const failed = { ...before, state: { ...before.state, a: { status: 'published', history: [{ trigger: 'repeat', status: 'failed', error: 'x' }] } } };
    assert.deepEqual(transitions(before, failed).map((event) => event.kind), ['repeat-failed']);
    const settled = { ...before, state: { ...before.state, a: { status: 'published', history: [{ trigger: 'repeat', status: 'published', url: 'https://x.com/i/3' }] } } };
    assert.deepEqual(transitions(open, settled).map((event) => `${event.kind}:${event.repeat.url}`), ['repeated:https://x.com/i/3']);
  });

  it('names items too large for Slack with their Drive link', () => {
    const manifest = manifestOf({ items: [{ id: 'a', media: [{ path: 'a.mp4', drive: { url: 'https://drive.google.com/file/d/A' } }] }, { id: 'b', drive: { folder_url: 'https://drive.google.com/drive/folders/B' } }, { id: 'c' }] });
    assert.equal(largeNote(manifest, ['a', 'b', 'c']), 'Too large for Slack, open on Drive: `a` <https://drive.google.com/file/d/A|Drive>, `b` <https://drive.google.com/drive/folders/B|Drive>, `c`');
    assert.equal(largeNote(manifest, []), '');
  });

  it('turns state changes into published-channel events', () => {
    const before = manifestOf({ items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }, { id: 'f' }], state: { c: { status: 'failed', error: 'x' }, d: { status: 'scheduled' } } });
    const after = { ...before, state: {
      a: { status: 'published', url: 'https://x.com/i/1' },
      b: { status: 'manual', extra: { package: 'manual/b.json' } },
      c: { status: 'failed', error: 'y' },
      d: { status: 'scheduled', extra: { live_alert_at: '2026-12-02T12:00:00Z' } },
      e: { status: 'unknown' },
      f: { status: 'failed', error: 'refused' }
    } };
    assert.deepEqual(transitions(before, after).map((event) => `${event.kind}:${event.item.id}`), ['published:a', 'not-live:d', 'unknown:e', 'failed:f']);
  });

  it('describes each published-channel event', () => {
    const item = { id: 'a', type: 'post', caption: 'First line\nmore', publish_at: '2026-12-02T09:00:00-03:00' };
    const common = { platform: 'x', issueUrl: 'https://github.com/o/r/issues/7', issueNumber: 7, runUrl: 'https://github.com/o/r/actions/runs/1' };
    assert.match(eventMessage({ ...common, event: { kind: 'published', item, entry: { url: 'https://x.com/i/1', at: '2026-12-02T12:00:00Z' } } }), /^\*X: published\* `a` \(post\) at 2026-12-02T12:00:00Z\nFirst line\n<https:\/\/github\.com\/o\/r\/issues\/7\|issue #7> \| <https:\/\/x\.com\/i\/1\|open post>$/);
    assert.match(eventMessage({ ...common, event: { kind: 'failed', item, entry: { error: 'HTTP 403' } } }), /^\*X: publishing failed\* `a` failed\.\n> HTTP 403\n.*\| <https:\/\/github\.com\/o\/r\/actions\/runs\/1\|run>$/);
    assert.match(eventMessage({ ...common, event: { kind: 'unknown', item, entry: {} } }), /may be live/);
    assert.match(eventMessage({ ...common, platform: 'youtube', event: { kind: 'not-live', item, entry: { publish_at: item.publish_at } } }), /^\*YouTube: not live yet\* `a` was scheduled for 2026-12-02T09:00:00-03:00/);
    assert.match(eventMessage({ ...common, event: { kind: 'published', extra: true, item, entry: { at: 'now' } }, large: true }), /^\*X: published now \(extra, outside its date\)\* `a`.*\nToo large for Slack, open on Drive: `a`$/s);
    assert.match(eventMessage({ ...common, event: { kind: 'repeated', item, entry: { url: 'https://x.com/i/1' }, repeat: { url: 'https://x.com/i/2', published_at: 'later' } } }), /^\*X: published again \(repeat\)\* `a` \(post\) at later\n.*\| <https:\/\/x\.com\/i\/2\|open new post> \| <https:\/\/x\.com\/i\/1\|original post>$/s);
    assert.match(eventMessage({ ...common, event: { kind: 'repeated', item, entry: {}, repeat: { url: '1789' } } }), /\| new post `1789`$/);
    assert.match(runFailureMessage({ platform: 'threads', issueUrl: common.issueUrl, issueNumber: 7, runUrl: common.runUrl, detail: 'boom' }), /^\*Threads: publishing run failed\* for <.*\|issue #7>\.\n> boom\n<.*\|Workflow run>$/);
  });

  it('builds the manual message from the ai-skills package, with the X self-reply', () => {
    const pkg = { schema: 'social-manual-package/v1', platform: 'x', item_id: 'a', type: 'post', date: '2026-12-02', publish_at: null, title: 'T', text: 'Paste <me> ```now```', reply: 'More at https://example.com/?utm_source=x', link: 'https://example.com/?utm_source=x', link_placement: 'reply', ai_label: true, review_issue: 'https://github.com/o/r/issues/7' };
    const text = manualMessage({ pkg, issueUrl: 'https://github.com/o/r/issues/9', issueNumber: 7 });
    assert.match(text, /^\*X: time to post\* `a` \(post\), planned for 2026-12-02 \(next run\)\./);
    assert.match(text, /Title: T/);
    assert.match(text, /Text to paste:\n```Paste &lt;me&gt; '''now'''```/);
    assert.match(text, /Then reply to your own post with:\n```More at https:\/\/example\.com\/\?utm_source=x```/);
    assert.match(text, /Link \(in the reply to your own post\): https:\/\/example\.com\/\?utm_source=x/);
    assert.match(text, /AI-generated content label/);
    assert.match(text, /<https:\/\/github\.com\/o\/r\/issues\/7\|Review issue #7>$/);
  });

  it('describes the Threads token notices', () => {
    const common = { platform: 'threads', issueUrl: 'https://github.com/o/r/issues/7', issueNumber: 7 };
    assert.match(tokenNotSavedMessage(common), /^\*Threads: token not saved\* .*keeps working until it expires/);
    assert.match(tokenExpiryMessage({ ...common, days: 5.5 }), /^\*Threads: token expires in about 5 days\*/);
  });
});
