import { it, expect } from 'vitest';
import { openDb } from '../src/db/index.ts';
import { migrate, SCHEMA_VERSION } from '../src/db/migrate.ts';
import { interpretDocuments } from '../src/pipeline/interpret.ts';
import { linkMatters } from '../src/pipeline/link.ts';
import { truncate } from '../src/util/text.ts';

it('restores event text, FTS, rules and bid links after a NUL without refetching', async () => {
  const db = openDb(':memory:');
  try {
    db.exec(`INSERT INTO sources(id,jurisdiction,label,adapter,url,level,agency,channel,priority,tier,confidence)
   VALUES ('s','milton-ma','Board','rss','https://example.org','town','Board','meetings','high',1,'verified');
   INSERT INTO events(id,jurisdiction,source_id,level,agency,channel,event_type,priority,title,url,first_seen_at,last_seen_at,content_hash)
   VALUES ('e','milton-ma','s','town','Board','meetings','meeting_minutes','high','Test','https://example.org','2026-10-01','2026-10-01','h');
   PRAGMA user_version=4;`);
    const doc = 'Call to order.\0The Board approved the plan 4-1. Award of contract, Bid No. SB26-9. Zebra.';
    db.prepare('UPDATE events SET doc_text=?,summary=?').run('Call to order.', 'Oak\0Street');
    await interpretDocuments(db);
    expect(db.prepare('select data from interpretations').get()?.data).toBe('{"empty":true}');
    db.prepare('UPDATE events SET doc_text=?').run(doc);
    migrate(db, '');
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(SCHEMA_VERSION);
    expect(db.prepare('select doc_text,summary from events').get()).toMatchObject({
      doc_text: doc.replace('\0', ' '),
      summary: 'Oak Street',
    });
    expect(db.prepare("select count(*) n from events_fts where events_fts match 'Zebra'").get()?.n).toBe(1);
    db.exec("INSERT INTO events_fts(events_fts,rank) VALUES('integrity-check',1)");
    expect((await interpretDocuments(db))[0]?.found).toBeGreaterThan(0);
    linkMatters(db);
    expect(db.prepare("SELECT count(*) n FROM matters WHERE upper(key) LIKE '%SB26-9%'").get()?.n).toBe(1);
  } finally {
    db.close();
  }
});
it('keeps truncated JSON evidence free of lone surrogates', () => {
  expect(truncate('abc👍def', 5)).toBe('abc…');
});
