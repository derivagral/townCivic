import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { load } from 'cheerio';
import { openDb, type Db } from '../src/db/index.ts';
import { createApp } from '../src/web/server.ts';
import { createSupabaseAccounts, SESSION_COOKIE } from '../src/accounts/index.ts';
import { fakeSupabase } from './helpers/fake-supabase.ts';

let db: Db;
let app: ReturnType<typeof createApp>;
beforeEach(() => {
  db = openDb(':memory:');
  db.exec(`INSERT INTO sources (id,jurisdiction,label,adapter,url,level,agency,channel,priority,tier,confidence)
    VALUES ('src','milton-ma','Publisher','test','https://example.test','municipal','Town','meetings','high',1,'verified');`);
  app = createApp(db, { jurisdictions: ['milton-ma', 'hull-ma'], accessLog: false });
});
afterEach(() => db.close());
function event(id: string, type: string, town = 'milton-ma', date = '2026-01-01', body = 'Select Board') {
  const text = 'A discussion of the school budget and road safety. <unsafe>';
  const raw =
    type === 'meeting_transcript'
      ? JSON.stringify({
          transcript: {
            version: 1,
            origin: 'publisher-auto',
            videoId: 'dQw4w9WgXcQ',
            meetingDate: date,
            segments: [{ startSeconds: 0, endSeconds: 60, speakerLabel: 'Speaker 1', text }],
          },
        })
      : '{}';
  db.prepare(
    `INSERT INTO events (id,jurisdiction,source_id,level,agency,body,channel,event_type,priority,title,url,occurred_at,first_seen_at,last_seen_at,content_hash,doc_text,raw)
    VALUES (?,?,'src','municipal','Town',?,'schools',?,'high',?,'https://example.test',?,?,?, 'hash',?,?)`,
  ).run(
    id,
    town,
    body,
    type,
    `Record ${id}`,
    `${date}T12:00:00.000Z`,
    `${date}T12:00:00.000Z`,
    `${date}T12:00:00.000Z`,
    text,
    raw,
  );
}

describe('meeting-first browsing', () => {
  it('defaults to Milton transcripts, searches full text, and keeps the general feed available', async () => {
    event('transcript', 'meeting_transcript');
    event('minutes', 'meeting_minutes');
    event('bid', 'bid_posted');
    event('hull', 'meeting_transcript', 'hull-ma');
    const home = load(await (await app.request('/')).text());
    expect(home('article').text()).toContain('Record transcript');
    expect(home('article').text()).not.toMatch(/Record (minutes|bid|hull)/);
    expect(
      home('nav[aria-label="Explore"] a')
        .map((_, e) => home(e).text())
        .get(),
    ).toEqual(['Meetings', 'Timelines', 'General feed', 'Nearby', 'For me']);
    expect(home('aside')).toHaveLength(0);
    const results = load(await (await app.request('/meetings?q=budget')).text());
    expect(results('mark').text()).toBe('budget');
    expect(results('article script')).toHaveLength(0);
    const all = load(await (await app.request('/meetings?kind=all')).text());
    expect(all('article').text()).toContain('Record minutes');
    expect(all('article').text()).not.toContain('Record bid');
    const feed = load(await (await app.request('/activity')).text());
    expect(feed('article').text()).toContain('Record bid');
    expect(feed('details.filter-details').attr('open')).toBeUndefined();
    expect(feed('aside')).toHaveLength(0);
    expect((await app.request('/?q=budget')).status).toBe(200); // existing links
  });

  it('jumps from an FTS excerpt to the late transcript passage and preserves record links', async () => {
    event('late', 'meeting_transcript');
    event('minutes', 'meeting_minutes');
    event('title-only', 'meeting_transcript');
    const segments = [
      { startSeconds: 0, endSeconds: 60, speakerLabel: 'Speaker 1', text: 'Opening remarks.' },
      {
        startSeconds: 10274,
        endSeconds: 10300,
        speakerLabel: 'Speaker 2',
        text: 'The Flock contract was discussed in the later proceedings.',
      },
    ];
    db.prepare('UPDATE events SET doc_text = ?, raw = ? WHERE id = ?').run(
      segments.map((s) => s.text).join('\n\n'),
      JSON.stringify({
        transcript: {
          version: 1,
          origin: 'publisher-auto',
          videoId: 'dQw4w9WgXcQ',
          meetingDate: '2026-01-01',
          segments,
        },
      }),
      'late',
    );
    db.prepare("UPDATE events SET title = 'Flock agenda' WHERE id = 'title-only'").run();
    db.prepare("UPDATE events SET doc_text = 'Flock minutes' WHERE id = 'minutes'").run();

    const results = load(await (await app.request('/meetings?q=Flock&kind=all')).text());
    const jump = results('.matching-passage-link');
    expect(jump).toHaveLength(1);
    expect(jump.text()).toContain('2:51:14');
    expect(jump.attr('href')).toBe('/event/late#passage-2');
    expect(results('a[href="/event/late"]').text()).toContain('Read transcript');
    expect(results('a[href="/event/minutes"]').text()).toContain('Open record');
    expect(results('a[href="/event/title-only"]').text()).toContain('Read transcript');

    const detail = load(await (await app.request('/event/late')).text());
    const target = detail('#passage-2');
    expect(target).toHaveLength(1);
    expect(target.text()).toContain('The Flock contract');
    expect(target.find('h3 a').attr('href')).toContain('t=10274s');

    const unfiltered = load(await (await app.request('/meetings')).text());
    expect(unfiltered('.matching-passage-link')).toHaveLength(0);
  });

  it('paginates in meeting-date order with the complete board list, and preserves filters', async () => {
    for (let i = 0; i < 63; i++)
      event(
        `t${String(i).padStart(2, '0')}`,
        'meeting_transcript',
        'milton-ma',
        i < 3 ? '2025-01-01' : '2026-01-01',
        `Board ${i}`,
      );
    const page = load(await (await app.request('/meetings?q=budget')).text());
    expect(page('article')).toHaveLength(60);
    expect(page('article').first().text()).toContain('Record t03');
    expect(page('select[name=body] option')).toHaveLength(64);
    const next = page('.pager a').attr('href')!;
    expect(next).toContain('q=budget');
    const last = load(await (await app.request(next)).text());
    expect(last('article')).toHaveLength(3);
    expect(last('.pager').text()).not.toContain('Next');
    const board = load(await (await app.request('/meetings?body=Board+0')).text());
    expect(board('article')).toHaveLength(1);
    expect(board('select[name=body] option')).toHaveLength(64);
  });

  it('handles towns without transcripts and supports upcoming events without labelling minutes as transcripts', async () => {
    event('future', 'meeting_notice', 'hull-ma', '2099-01-01');
    const empty = await (await app.request('/?town=hull-ma')).text();
    expect(empty).toContain('No transcripts have been collected for Hull');
    expect(empty).toContain('Explore Milton transcripts');
    const upcoming = load(await (await app.request('/meetings?town=hull-ma&kind=all&when=upcoming')).text());
    expect(upcoming('article').text()).toContain('Record future');
    expect(upcoming('article').text()).not.toContain('Read transcript');
    expect((await app.request('/start')).headers.get('location')).toContain('/meetings');
    expect(
      (await app.request('/start', { headers: { cookie: 'towncivic_start=activity' } })).headers.get(
        'location',
      ),
    ).toContain('/activity');
  });
});

it('keeps auth focused, carries the signup destination, and prompts after creating a local account', async () => {
  const form = load(await (await app.request('/login?next=%2Fmeetings%3Ftown%3Dhull-ma')).text());
  expect(form('nav[aria-label=Explore]')).toHaveLength(0);
  expect(form('a[href^="/signup"]').attr('href')).toContain('next=');
  const signed = await app.request('/signup', {
    method: 'POST',
    body: new URLSearchParams({
      email: 'new@example.test',
      password: 'long-test-password',
      next: '/meetings?town=hull-ma',
    }),
  });
  expect(signed.headers.get('location')).toBe('/meetings?town=hull-ma');
  const cookie = signed.headers.get('set-cookie')!.split(';')[0]!;
  expect(cookie).toContain(SESSION_COOKIE);
  expect(await (await app.request('/meetings?town=hull-ma', { headers: { cookie } })).text()).toContain(
    'Add your street?',
  );
});

it('reports confirmation success as 200 and does not show the local recovery warning on hosted accounts', async () => {
  const accounts = createSupabaseAccounts({
    url: 'https://project.supabase.test',
    anonKey: 'test',
    sessionSecret: 'test',
    fetchImpl: fakeSupabase({ confirmEmail: true }).fetch,
  });
  app = createApp(db, { accounts, accessLog: false });
  const response = await app.request('/signup', {
    method: 'POST',
    body: new URLSearchParams({
      email: 'new@example.test',
      password: 'long-test-password',
      next: '/meetings?q=budget',
    }),
  });
  expect(response.status).toBe(200);
  const html = await response.text();
  expect(html).toContain('Check your email');
  expect(html).not.toContain('Local accounts do not support password recovery');
  expect(load(html)('input[name=next]').val()).toBe('/meetings?q=budget');
});

describe('town transcript dates', () => {
  function checkpoint(source: string, completedThrough: string) {
    const through = '2026-12-27T14:00:00.000Z';
    const state = { version: 1, completedThrough, pending: { through, ids: [42], next: 0 } };
    db.prepare('INSERT INTO transcript_sync(source_id,state,updated_at) VALUES (?,?,?)').run(
      source,
      JSON.stringify(state),
      through,
    );
  }

  it('shows town-wide dates even for empty searches and ignores later failed or partial checks', async () => {
    event('old', 'meeting_transcript', 'milton-ma', '2026-12-01');
    event('latest', 'meeting_transcript', 'milton-ma', '2026-12-08');
    event('minutes', 'meeting_minutes', 'milton-ma', '2026-12-23');
    event('other', 'meeting_transcript', 'hull-ma', '2026-12-24');
    db.exec(`UPDATE sources SET adapter='wordpress-transcripts', last_error='Blocked',
      last_fetch_at='2026-12-27T15:00:00.000Z' WHERE id='src'`);
    const syncedThrough = '2026-12-21T02:00:00.000Z';
    checkpoint('src', syncedThrough);
    const query = '?town=milton-ma&q=nonexistent';
    const page = load(await (await app.request('/meetings' + query)).text());
    expect(page('.transcript-status').text()).toBe(
      'Latest meeting transcript · Dec 8, 2026 · Synced through Dec 20, 2026',
    );
    expect(await (await app.request('/api/v1/events' + query)).json()).toMatchObject({
      total: 0,
      transcriptStatus: { latestMeetingAt: '2026-12-08T12:00:00.000Z', syncedThrough },
    });
    expect(await (await app.request('/api/v1/events?town=hull-ma')).json()).toMatchObject({
      transcriptStatus: { latestMeetingAt: '2026-12-24T12:00:00.000Z', syncedThrough: null },
    });
  });

  it('reports the common cutoff even before any transcripts arrive and hides unsupported towns', async () => {
    db.exec(`UPDATE sources SET adapter='wordpress-transcripts';
      INSERT INTO sources (id,jurisdiction,label,adapter,url,level,agency,channel,priority,tier,confidence)
      SELECT 'second',jurisdiction,label,adapter,url,level,agency,channel,priority,tier,confidence FROM sources`);
    checkpoint('src', '2026-12-25T12:00:00.000Z');
    const status = async () => load(await (await app.request('/')).text())('.transcript-status').text();
    expect(await status()).toContain('Sync date unavailable');
    checkpoint('second', '2026-12-22T12:00:00.000Z');
    expect(await status()).toBe('Latest meeting transcript · None yet · Synced through Dec 22, 2026');
    db.exec("UPDATE sources SET enabled=0 WHERE id='second'");
    expect(await status()).toContain('Synced through Dec 25, 2026');
    expect(await (await app.request('/api/v1/events?town=hull-ma')).json()).toMatchObject({
      transcriptStatus: null,
    });
  });
});
