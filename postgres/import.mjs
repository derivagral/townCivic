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

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// JSON escapes survive SQLite's byte read, then become characters during
// JSONB conversion. Check both object keys and nested values before batching.
function checkJson(value) {
  if (typeof value === 'string' && (value.includes('\0') || !value.isWellFormed()))
    throw new Error('invalid Unicode');
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      checkJson(key);
      checkJson(child);
    }
  }
}

async function copyTable(source, target, table) {
  const fields = (await target.query('SELECT * FROM civic.' + table + ' LIMIT 0')).fields;
  const columns = fields.map((f) => f.name);
  const jsonColumns = new Set(
    fields.filter((f) => f.dataTypeID === pg.types.builtins.JSONB).map((f) => f.name),
  );
  const info = source.prepare('PRAGMA table_info(' + table + ')').all();
  const original = info.map((c) => c.name);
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
  // Node 22 can stop at the first NUL when reading a SQLite TEXT value.
  const textColumns = info.filter((c) => c.type.toUpperCase() === 'TEXT').map((c) => c.name);
  const projection = columns
    .map((c) => (textColumns.includes(c) ? `CAST("${c}" AS BLOB) AS "${c}"` : `"${c}"`))
    .join(',');
  for (const row of source.prepare('SELECT rowid AS source_row,' + projection + ' FROM ' + table).iterate()) {
    for (const c of textColumns) {
      if (row[c] === null) continue;
      try {
        const value = decoder.decode(row[c]);
        if (value.includes('\0') && !(table === 'events' && c === 'doc_text'))
          throw new Error('embedded NUL');
        row[c] = value.replaceAll('\0', ' ');
      } catch {
        throw new Error(
          `Invalid UTF-8 or NUL in ${table}.${c} at row ${row.id instanceof Uint8Array ? 'rowid=' + row.source_row : (row.id ?? row.source_row)}`,
        );
      }
    }
    const id = row.id ?? row.event_id ?? row.source_id ?? row.source_row;
    for (const c of jsonColumns) {
      if (row[c] === null) continue;
      let parsed;
      try {
        parsed = JSON.parse(row[c]);
        checkJson(parsed);
      } catch {
        throw new Error(`Invalid JSON or Unicode in ${table}.${c} at row ${id}`);
      }
      if (table === 'events' && c === 'raw' && row.event_type === 'meeting_transcript') {
        const segments = parsed?.transcript?.segments;
        if (!Array.isArray(segments) || !segments.length)
          throw new Error(`Missing transcript segments in events.raw at row ${id}`);
      }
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
