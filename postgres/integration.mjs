import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import pg from 'pg';
import { importCivic } from './import.mjs';

test('transactional import into a disposable PostgreSQL database', async () => {
  const connectionString = process.env.TOWNCIVIC_TEST_URL;
  assert.ok(connectionString, 'Set TOWNCIVIC_TEST_URL to a disposable PostgreSQL database');
  const client = new pg.Client({ connectionString });
  const dir = mkdtempSync(join(tmpdir(), 'civic-'));
  const file = join(dir, 'fixture.db');
  const db = new DatabaseSync(file);
  try {
    await client.connect();
    db.exec(readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));
    db.exec(`INSERT INTO sources(id,jurisdiction,label,adapter,url,level,agency,channel,priority,tier,confidence)
   VALUES ('s','milton-ma','Board','rss','https://example.org','town','Board','meetings','high',1,'verified');
   INSERT INTO events(id,jurisdiction,source_id,level,agency,channel,event_type,priority,title,url,first_seen_at,last_seen_at,content_hash,doc_text)
   VALUES ('e','milton-ma','s','town','Board','meetings','meeting_transcript','high','Test','https://example.org','2026-10-01','2026-10-01','h','left'||char(0)||'right');
   INSERT INTO transcript_briefs(event_id,source_hash,prompt_version,model,topics) VALUES ('e','h','1','test','[]');`);
    await assert.rejects(
      importCivic(file, client, true),
      /Missing transcript segments in events.raw at row e/,
    );
    db.prepare('UPDATE events SET raw=?').run(
      JSON.stringify({
        transcript: {
          segments: [{ startSeconds: 20, endSeconds: 24, speakerLabel: '1', text: 'Budget hearing' }],
        },
      }),
    );
    db.prepare('UPDATE events SET summary=?').run('Oak\0 Street variance');
    await assert.rejects(importCivic(file, client, true), /events\.summary at row e/);
    db.exec('UPDATE events SET summary=NULL');
    db.prepare(
      "INSERT INTO attachments(id,event_id,url,bytes,fields,extracted_at) VALUES ('a1','e','https://example.org',1,?,'2026-10-01')",
    ).run(JSON.stringify({ agenda: ['hearing\0 on zoning'] }));
    await assert.rejects(importCivic(file, client, true), /attachments\.fields at row a1/);
    db.exec('DELETE FROM attachments');
    db.prepare(
      "INSERT INTO interpretations(id,event_id,kind,provider,prompt_version,doc_hash,text,data,created_at) VALUES ('r1','e','votes','rules','v1','h','text',?,'2026-10-01')",
    ).run(JSON.stringify({ sentence: 'Approved \ud83d…' }));
    await assert.rejects(importCivic(file, client, true), /interpretations\.data at row r1/);
    db.prepare('UPDATE interpretations SET data=?').run(
      JSON.stringify({ sentence: 'Approved 👍', literal: '\\u0000' }),
    );
    const preview = await importCivic(file, client);
    assert.equal(preview.counts.transcript_passages, 1);
    assert.equal(preview.counts.transcript_briefs, 1);
    assert.equal((await client.query("SELECT to_regnamespace('civic') AS n")).rows[0].n, null);
    await importCivic(file, client, true);
    const {
      rows: [event],
    } = await client.query('SELECT raw FROM civic.events');
    assert.equal(event.raw.transcript.segments[0].text, 'Budget hearing');
    const result = await client.query(
      `SELECT doc_text,original,start_seconds FROM civic.events e JOIN civic.legacy_document_text l ON l.event_id=e.id JOIN civic.transcript_passages p ON p.event_id=e.id WHERE to_tsvector('simple',passage) @@ plainto_tsquery('simple','budget')`,
    );
    assert.deepEqual(result.rows, [
      { doc_text: 'left right', original: Buffer.from('left\0right'), start_seconds: 20 },
    ]);
    assert.equal((await client.query("SELECT to_regclass('civic.users') AS n")).rows[0].n, null);
    await assert.rejects(importCivic(file, client, true), /already exists/);
  } finally {
    db.close();
    await client.end();
    rmSync(dir, { recursive: true, force: true });
  }
});
