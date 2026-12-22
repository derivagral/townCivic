import { transcriptVideoUrl, type TranscriptArtifact } from './transcripts.ts';

// Navigation hints only. A keyword match cannot establish a vote or outcome.
const themes = [
  ['Budget and taxes', /\b(?:budgets?|tax(?:es|ation)?|appropriations?|levy|expenditures?)\b/i],
  ['Schools', /\b(?:schools?|students?|teachers?|classrooms?)\b/i],
  ['Housing and zoning', /\b(?:housing|zoning|apartments?|variances?|rezoning)\b/i],
  ['Transportation', /\b(?:traffic|parking|sidewalks?|crosswalks?|transit|bicycle)\b/i],
  ['Public works', /\b(?:sewer|stormwater|paving|water mains?|public works|dpw)\b/i],
  ['Public safety', /\b(?:police|fire department|firefighters?|ambulances?)\b/i],
  ['Parks and recreation', /\b(?:parks?|playgrounds?|recreation|athletic fields?)\b/i],
] as const;

export function transcriptExcerpts(t: TranscriptArtifact) {
  const seen = new Set<string>();
  const excerpts = [];
  for (const segment of t.segments) {
    const text = segment.text.trim();
    if (text.length < 32) continue;
    for (const [topic, pattern] of themes) {
      if (seen.has(topic)) continue;
      const match = pattern.exec(text);
      if (!match) continue;
      const start = Math.max(0, match.index - 90);
      const end = start + 260;
      const quote = (start ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
      const seconds = segment.startSeconds;
      excerpts.push({ topic, quote, seconds, url: transcriptVideoUrl(t.videoId, seconds) });
      seen.add(topic);
      break;
    }
    if (seen.size === themes.length) break;
  }
  return excerpts;
}
