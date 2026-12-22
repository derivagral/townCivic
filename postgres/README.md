# Civic data migration to PostgreSQL 17

Postgres is the sole target for civic records. This directory contains a
one-time importer and the initial schema. The running application still uses
the published SQLite database until cutover. There is no dual-write mode.

## Rehearse on a laptop

Use a verified, closed copy of the published database. Keep the database
and credentials outside this directory. The local Compose password is for
the loopback-only development service.

```sh
cd postgres
npm ci
docker compose up -d --wait
export TOWNCIVIC_MIGRATION_URL=postgresql://postgres:local-only@127.0.0.1:55432/towncivic
npm run import -- /absolute/path/to/towncivic.db
# Commit to this fresh local database after checking the counts.
npm run import -- /absolute/path/to/towncivic.db --apply
```

The default run exercises the complete import and rolls back. It needs schema
creation privileges and enough disk for tables, indexes and WAL. An existing
civic schema stops either run. Use a fresh database for each committed rehearsal.
The separate integration test uses TOWNCIVIC_TEST_URL and leaves a fixture in
its disposable database.

The importer copies civic tables by column name and checks row counts inside
one transaction. The transcript_briefs table may be absent before PR 27.
Account tables, sessions, subscriptions and SQLite search internals are excluded.
Supabase continues to own hosted reader data. R2 keeps the document archive.
Timestamps without offsets are interpreted as UTC. Embedded NULs in extracted
document text become spaces for search. The original bytes are retained in
civic.legacy_document_text. Other invalid input aborts the transaction.
Invalid UTF-8, NULs outside doc_text, invalid JSONB Unicode and missing transcript segments stop the import with source row and column context.

## Inspect timestamped matches

```sql
SELECT e.title, p.segment, p.start_seconds, p.passage
FROM civic.transcript_passages p JOIN civic.events e ON e.id = p.event_id
WHERE e.jurisdiction = 'milton-ma'
  AND to_tsvector('simple', p.passage) @@ plainto_tsquery('simple', 'traffic')
ORDER BY e.occurred_at DESC, e.id, p.segment LIMIT 20;
```

## Cutover gates

- Adapt the reader to parsed JSONB objects. Passing pg results through the existing JSON.parse in transcriptFromRaw silently hides transcripts and briefs. Test both on a migrated event before switching readers.

- Port the web and mobile read models, including search snippets, multi-passage
  matches, prefix queries and non-transcript records. Compare IDs and results.
- Port the writers, including transcript revision handling, passage replacement,
  recovery checkpoints and brief invalidation. Keep the civic schema private and
  use separate runtime reader and writer roles. Test backup restoration.
- Pause publishers, verify the final snapshot, import into a fresh target and
  reconcile counts and sample records before switching the app and workers.
  Before new writes, rollback can use the frozen snapshot. After new writes,
  recover from Postgres backups or reconcile those writes first.
- Retire the SQLite runtime, snapshot deployment and migration tooling after
  validation. Retain the source archive and final snapshot for recovery.
