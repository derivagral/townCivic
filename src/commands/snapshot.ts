import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { createDocuments } from '../documents/index.ts';
import type { DocumentStore } from '../documents/store.ts';

import { z } from 'zod';

// Writers serialize through database-publish. Rotate three slots so a failed
// upload cannot overwrite either of the two most recent published versions.
// Readers resolve one manifest and verify the exact generation they read.
const pointerKey = 'db/current.json';
const entry = z.object({ slot: z.number().int().min(0).max(2), sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const manifest = z.object({ current: entry, previous: entry.nullable() });
const slotKey = (slot: number) => `db/snapshots/${slot}.db`;

async function readPointer(store: DocumentStore) {
  const bytes = await store.get(pointerKey, { strict: true });
  return bytes ? manifest.parse(JSON.parse(new TextDecoder().decode(bytes))) : null;
}

// Bootstrap from the existing deployment until the first versioned push.
export const SNAPSHOT_KEY = 'db/towncivic.db';
export const SNAPSHOT_DIGEST_KEY = 'db/towncivic.db.sha256';

export interface SnapshotReport {
  action: 'push' | 'pull';
  key: string;
  bytes: number;
  sha256: string;
  /** True when the store already held these exact bytes. */
  unchanged: boolean;
  store: string;
}

const digest = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');

/** Upload the local database to the configured store. */
export async function pushSnapshot(store: DocumentStore = createDocuments()): Promise<SnapshotReport> {
  const file = config.dbPath;
  if (!fs.existsSync(file)) {
    throw new Error(`No database at ${file}. Run the pipeline before publishing a snapshot.`);
  }

  const body = new Uint8Array(fs.readFileSync(file));
  const sha256 = digest(body);

  const prior = (await readPointer(store))?.current;
  const unchanged = prior?.sha256 === sha256;
  const slot = unchanged ? prior.slot : ((prior?.slot ?? -1) + 1) % 3;
  const key = slotKey(slot);
  if (!unchanged) {
    const replace = { overwrite: true };
    await store.put(key, body, 'application/vnd.sqlite3', replace);
    const next = { current: { slot, sha256 }, previous: prior ?? null };
    await store.put(pointerKey, new TextEncoder().encode(JSON.stringify(next)), 'application/json', replace);
  }
  return { action: 'push', key, bytes: body.byteLength, sha256, unchanged, store: store.kind };
}

/**
 * Download the published database over the local one.
 *
 * Verifies the checksum before replacing anything, and writes through a
 * temporary file so an interrupted transfer cannot leave a half-written
 * database where the server expects a whole one.
 */
export async function pullSnapshot(store: DocumentStore = createDocuments()): Promise<SnapshotReport> {
  const current = (await readPointer(store))?.current;
  const key = current ? slotKey(current.slot) : SNAPSHOT_KEY;
  const body = await store.get(key, { strict: true });
  if (!body) {
    throw new Error(
      `No snapshot at ${key} in the ${store.kind} store. Run \`snapshot\` after a pipeline run to publish one.`,
    );
  }

  const sha256 = digest(body);
  const want =
    current?.sha256 ??
    new TextDecoder()
      .decode((await store.get(SNAPSHOT_DIGEST_KEY, { strict: true })) ?? new Uint8Array())
      .trim();
  if (want !== sha256)
    throw new Error(`Snapshot is corrupt: expected sha256 ${want}, got ${sha256}. Refusing to install it.`);

  installDatabase(body);
  return {
    action: 'pull',
    key,
    bytes: body.byteLength,
    sha256,
    unchanged: false,
    store: store.kind,
  };
}

export function formatSnapshot(report: SnapshotReport, dim: (s: string) => string): string {
  const megabytes = (report.bytes / 1024 / 1024).toFixed(1);
  const verb =
    report.action === 'push' ? (report.unchanged ? 'already published' : 'published') : 'installed';
  return [
    `  ${verb} ${megabytes} MB  ${dim(`${report.store}:${report.key}`)}`,
    `  ${dim(`sha256 ${report.sha256.slice(0, 16)}…`)}`,
    ...(report.unchanged ? [dim('  Byte-identical to what was already there; nothing uploaded.')] : []),
  ].join('\n');
}

function installDatabase(body: Uint8Array) {
  const file = config.dbPath;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.incoming`;
  fs.writeFileSync(temporary, body);
  fs.renameSync(temporary, file);

  // A WAL and shared-memory file beside a database that was just replaced
  // wholesale describe transactions that no longer exist. SQLite would either
  // refuse the file or apply them over the top of the new one.
  for (const suffix of ['-wal', '-shm']) {
    fs.rmSync(`${file}${suffix}`, { force: true });
  }
}

// Only Refresh uses these objects. Stage in the other slot before replacing
// the metadata so an interrupted save leaves the prior checkpoint readable.
const progressKey = 'db/refresh/progress.json';
const progress = z.object({
  base: entry.shape.sha256,
  sha256: entry.shape.sha256,
  slot: z.union([z.literal(0), z.literal(1)]),
});
const progressSlot = (slot: number) => `db/refresh/${slot}.db`;
async function readProgress(store: DocumentStore) {
  const bytes = await store.get(progressKey, { strict: true });
  return bytes ? progress.parse(JSON.parse(new TextDecoder().decode(bytes))) : null;
}

export async function resumeRefresh(base: string, store: DocumentStore = createDocuments()) {
  const saved = await readProgress(store);
  if (!saved || saved.base !== base) return false;
  const body = await store.get(progressSlot(saved.slot), { strict: true });
  if (!body || digest(body) !== saved.sha256) throw new Error('Missing or corrupt Refresh checkpoint');
  installDatabase(body);
  return true;
}

export async function checkpointRefresh(base: string, store: DocumentStore = createDocuments()) {
  entry.shape.sha256.parse(base);
  const prior = await readProgress(store);
  const slot = prior?.slot === 0 ? 1 : 0;
  const body = fs.readFileSync(config.dbPath);
  const sha256 = digest(body);
  if (prior?.base === base && prior.sha256 === sha256) return;
  await store.put(progressSlot(slot), body, 'application/vnd.sqlite3', { overwrite: true });
  await store.put(
    progressKey,
    new TextEncoder().encode(JSON.stringify({ slot, base, sha256 })),
    'application/json',
    { overwrite: true },
  );
}
