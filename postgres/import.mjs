import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const tables = [
  'jurisdictions',
  'sources',
  'documents',
  'fetches',
  'transcript_imports',
  'events',
  'matters',
  'matter_events',
  'interpretations',
  'geocodes',
  'places',
  'attachments',
  'transcript_sync',
  'transcript_briefs',
];

async function copyTable(source, target, table) {
  const columns = (await target.query('SELECT * FROM civic.' + table + ' LIMIT 0')).fields.map((f) => f.name);
  const original = source
    .prepare('PRAGMA table_info(' + table + ')')
    .all()
    .map((c) => c.name);
  if (!original.length && table === 'transcript_briefs') return 0;
  if (
    !original.length ||
    original.some((c) => !columns.includes(c)) ||
    columns.some((c) => !original.includes(c))
  )
    throw new Error('Unexpected source columns in ' + table);
  const count = source.prepare('SELECT count(*) AS n FROM ' + table).get().n;
  let batch = [];
  async function flush() {
    let index = 0;
    const params = batch.map((row) => '(' + row.map(() => '$' + ++index).join(',') + ')');
    await target.query(
      'INSERT INTO civic.' + table + ' (' + columns.join(',') + ') VALUES ' + params.join(','),
      batch.flat(),
    );
    batch = [];
  }
  // Read as a blob so no driver can truncate at the first embedded NUL.
  const projection = table === 'events' ? '*, CAST(doc_text AS BLOB) AS original_text' : '*';
  for (const row of source.prepare('SELECT ' + projection + ' FROM ' + table).iterate()) {
    if (row.original_text?.includes(0)) {
      row.doc_text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(row.original_text)
        .replaceAll('\0', ' ');
    }
    batch.push(columns.map((c) => row[c]));
    if (batch.length === 100) await flush();
  }
  if (batch.length) await flush();
  const result = await target.query('SELECT count(*) AS n FROM civic.' + table);
  if (Number(result.rows[0].n) !== count) throw new Error('Row count mismatch in ' + table);
  return count;
}

export async function importCivic(path, target, apply = false) {
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.exec('BEGIN');
    if (source.prepare('PRAGMA quick_check').get().quick_check !== 'ok')
      throw new Error('Damaged source database');
    await target.query('BEGIN');
    await target.query("SET LOCAL TIME ZONE 'UTC'");
    await target.query(readFileSync(new URL('./001-civic.sql', import.meta.url), 'utf8'));
    const counts = {};
    for (const table of tables) counts[table] = await copyTable(source, target, table);
    counts.legacy_document_text = 0;
    for (const row of source
      .prepare('SELECT id,CAST(doc_text AS BLOB) AS original FROM events WHERE instr(doc_text,char(0))>0')
      .iterate()) {
      await target.query('INSERT INTO civic.legacy_document_text VALUES ($1,$2)', [row.id, row.original]);
      counts.legacy_document_text++;
    }
    await target.query(
      "SELECT setval(pg_get_serial_sequence('civic.fetches','id'), coalesce(max(id),1),count(*)>0) FROM civic.fetches",
    );
    const expected = source
      .prepare(
        "SELECT coalesce(sum(json_array_length(raw,'$.transcript.segments')),0) AS n FROM events WHERE event_type='meeting_transcript'",
      )
      .get().n;
    const inserted = await target.query(`
      INSERT INTO civic.transcript_passages
      SELECT e.id, (s.ord-1)::integer, (s.val->>'startSeconds')::integer,
        (s.val->>'endSeconds')::integer, s.val->>'speakerLabel', s.val->>'text'
      FROM civic.events e
      LEFT JOIN LATERAL jsonb_array_elements(e.raw #> '{transcript,segments}') WITH ORDINALITY s(val,ord) ON true
      WHERE e.event_type='meeting_transcript'`);
    if (inserted.rowCount !== expected) throw new Error('Passage count mismatch');
    counts.transcript_passages = expected;
    const size = await target.query(
      "SELECT sum(pg_total_relation_size(oid)) AS bytes FROM pg_class WHERE relnamespace='civic'::regnamespace AND relkind='r'",
    );
    await target.query(apply ? 'COMMIT' : 'ROLLBACK');
    return { applied: apply, counts, bytes: Number(size.rows[0].bytes) };
  } catch (error) {
    await target.query('ROLLBACK');
    throw error;
  } finally {
    source.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [path, flag, ...extra] = process.argv.slice(2);
  const connectionString = process.env.TOWNCIVIC_MIGRATION_URL;
  if (!path || !connectionString || extra.length || (flag !== undefined && flag !== '--apply'))
    throw new Error('Set TOWNCIVIC_MIGRATION_URL and pass a snapshot path with optional --apply');
  const client = new pg.Client({ connectionString });
  try {
    await client.connect();
    console.log(JSON.stringify(await importCivic(path, client, flag === '--apply'), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
