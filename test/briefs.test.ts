import { it, expect, vi, afterEach } from 'vitest';
import { openDb } from '../src/db/index.ts';
import { generateBrief, readBrief } from '../src/briefs.ts';
afterEach(() => {
  vi.unstubAllGlobals();
});
it('previews, checks evidence, caches and hides stale readings', async () => {
  const db = openDb(':memory:');
  db.exec('PRAGMA foreign_keys=OFF');
  const text = 'We discussed the park budget.';
  const raw = JSON.stringify({
    transcript: {
      version: 1,
      origin: 'publisher-auto',
      videoId: 'abcdefghijk',
      meetingDate: null,
      segments: [{ startSeconds: 60, endSeconds: 70, speakerLabel: '1', text }],
    },
  });
  db.exec('CREATE TEMP TABLE events(id TEXT,event_type TEXT,raw TEXT)');
  db.prepare("INSERT INTO events VALUES ('a','meeting_transcript',?)").run(raw);
  const reply = (quote: string) =>
    Response.json({
      stop_reason: 'end_turn',
      content: [
        { type: 'text', text: JSON.stringify([{ topic: 'Park', summary: text, segment: 0, quote }]) },
      ],
    });
  const call = vi.fn().mockResolvedValueOnce(reply('Invented evidence')).mockResolvedValueOnce(reply(text));
  vi.stubGlobal('fetch', call);
  expect((await generateBrief(db, 'a', 'model')).status).toBe('preview');
  expect(call).not.toHaveBeenCalled();
  await expect(generateBrief(db, 'a', 'model', 'test')).rejects.toThrow('Unverified');
  expect(readBrief(db, 'a', raw)).toBeNull();
  await generateBrief(db, 'a', 'model', 'test');
  expect(readBrief(db, 'a', raw)?.topics[0]?.url).toContain('t=60s');
  expect((await generateBrief(db, 'a', 'model', 'test')).status).toBe('cached');
  expect(call).toHaveBeenCalledTimes(2);
  expect(readBrief(db, 'a', raw.replace('park', 'school'))).toBeNull();
  db.close();
});

it('provides timestamped keyword excerpts without a model, API request or stored AI result', async () => {
  const db = openDb(':memory:');
  const text = 'We discussed the budget for next year at this meeting.';
  const raw = JSON.stringify({
    transcript: {
      version: 1,
      origin: 'publisher-auto',
      videoId: 'abcdefghijk',
      meetingDate: null,
      segments: [text, text, 'Thanks everyone.'].map((text, i) => ({
        startSeconds: i * 10,
        endSeconds: i * 10 + 9,
        speakerLabel: '1',
        text,
      })),
    },
  });
  db.exec('CREATE TEMP TABLE events(id TEXT,event_type TEXT,raw TEXT)');
  db.prepare("INSERT INTO events VALUES ('a','meeting_transcript',?)").run(raw);
  const call = vi.fn();
  vi.stubGlobal('fetch', call);
  expect(await generateBrief(db, 'a')).toMatchObject({
    status: 'excerpts',
    excerpts: [{ topic: 'Budget and taxes', quote: text, seconds: 0, url: expect.stringContaining('t=0s') }],
  });
  expect(readBrief(db, 'a', raw)).toBeNull();
  expect(call).not.toHaveBeenCalled();
  db.close();
});
