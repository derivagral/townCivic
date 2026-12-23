import type { TranscriptArtifact } from './transcripts.ts';

const collapse = (text: string) => text.replace(/\s+/g, ' ');

/**
 * Locate the first highlighted term in the actual displayed FTS snippet.
 * The index uses the same one-based passage IDs as the transcript detail.
 * Never guess from the query alone: a title/metadata hit, ambiguous excerpt
 * or out-of-date text must keep the ordinary record link.
 */
export function matchingTranscriptPassage(transcript: TranscriptArtifact, marked: string) {
  // SQLite's snippet() uses this exact ellipsis separator at cropped ends.
  const snippet = marked.replace(/^ … | … $/g, '').trim();
  const first = /\[\[([^\[\]]+)\]\]/.exec(snippet);
  if (!first) return null;

  const plain = collapse(snippet.replace(/\[\[([^\[\]]+)\]\]/g, '$1')).trim();
  if (!plain || plain.includes('[[') || plain.includes(']]')) return null;
  const offset = collapse(snippet.slice(0, first.index)).trimStart().length;

  // Match the full snippet, including context crossing a speaker boundary.
  const segments = transcript.segments.map((segment) => collapse(segment.text).trim());
  const whole = segments.join(' ');
  const start = whole.indexOf(plain);
  if (start < 0 || whole.indexOf(plain, start + 1) !== -1) return null;
  const matchAt = start + offset;
  let cursor = 0;
  for (const [index, text] of segments.entries()) {
    if (matchAt >= cursor && matchAt < cursor + text.length) {
      return { passage: index + 1, seconds: transcript.segments[index]!.startSeconds };
    }
    cursor += text.length + 1;
  }
  return null;
}
