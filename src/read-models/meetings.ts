import type { TranscriptStatus } from '../../packages/api-contracts/src/index.ts';
import { transcriptSyncState } from '../pipeline/transcripts.ts';
import type { Db } from '../db/index.ts';
import {
  countEvents,
  facetCounts,
  queryEvents,
  searchEvidenceForEvents,
  type EventQuery,
} from '../db/repo.ts';

export const MEETING_TYPES = [
  'meeting_transcript',
  'meeting_notice',
  'meeting_agenda',
  'meeting_minutes',
  'hearing_scheduled',
];
export interface MeetingFilters {
  q: string;
  body: string;
  kind: 'transcripts' | 'all';
  when: 'all' | 'past' | 'upcoming';
  page: number;
}

function readTranscriptStatus(db: Db, jurisdiction: string): TranscriptStatus | null {
  const { latestMeetingAt } = db
    .prepare(
      `SELECT MAX(occurred_at) AS latestMeetingAt FROM events
       WHERE jurisdiction = ? AND event_type = 'meeting_transcript'`,
    )
    .get(jurisdiction) as { latestMeetingAt: string | null };
  const feeds = db
    .prepare(
      "SELECT id FROM sources WHERE jurisdiction = ? AND enabled = 1 AND adapter = 'wordpress-transcripts'",
    )
    .all(jurisdiction) as { id: string }[];
  if (!feeds.length && !latestMeetingAt) return null;

  // A failed attempt or an unfinished batch must never advance town-wide coverage.
  let syncedThrough: string | null = null;
  for (const feed of feeds) {
    let cutoff: string | null;
    try {
      cutoff = transcriptSyncState(db, feed.id).completedThrough;
    } catch {
      // Unreadable checkpoints should not hide otherwise readable transcripts.
      return { latestMeetingAt, syncedThrough: null };
    }
    if (!cutoff) return { latestMeetingAt, syncedThrough: null };
    if (!syncedThrough || Date.parse(cutoff) < Date.parse(syncedThrough)) syncedThrough = cutoff;
  }
  return { latestMeetingAt, syncedThrough };
}

/** Both HTML and mobile use this query so transcript coverage/search cannot drift. */
export function readMeetings(db: Db, jurisdiction: string, filters: MeetingFilters, pageSize: number) {
  const base: EventQuery = {
    jurisdiction,
    eventTypes: filters.kind === 'transcripts' ? ['meeting_transcript'] : MEETING_TYPES,
    includeAdmin: true,
    when: filters.when,
    ...(filters.q ? { q: filters.q } : {}),
  };
  const query = { ...base, ...(filters.body ? { bodies: [filters.body] } : {}) };
  const rows = queryEvents(db, { ...query, limit: pageSize, offset: (filters.page - 1) * pageSize });
  return {
    rows,
    transcriptStatus: readTranscriptStatus(db, jurisdiction),
    total: countEvents(db, query),
    boards: facetCounts(db, 'body', base),
    evidence: Object.fromEntries(
      searchEvidenceForEvents(
        db,
        rows.map((r) => r.id),
        filters.q,
      ).map((e) => [e.eventId, e]),
    ),
  };
}
