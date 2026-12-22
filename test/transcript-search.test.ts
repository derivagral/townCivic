import { describe, expect, it } from 'vitest';
import { matchingTranscriptPassage } from '../src/transcript-search.ts';
import type { TranscriptArtifact } from '../src/transcripts.ts';

const artifact = (...texts: string[]): TranscriptArtifact => ({
  version: 1,
  origin: 'publisher-auto',
  videoId: 'dQw4w9WgXcQ',
  meetingDate: null,
  segments: texts.map((text, i) => ({
    startSeconds: i * 100,
    endSeconds: i * 100 + 90,
    speakerLabel: 'Speaker 1',
    text,
  })),
});

describe('matching transcript passage', () => {
  it('uses the displayed context rather than the first occurrence of a keyword', () => {
    const transcript = artifact('Flock was mentioned.', 'Later we discussed the Flock contract.');
    expect(matchingTranscriptPassage(transcript, ' … discussed the [[Flock]] contract.')).toEqual({
      passage: 2,
      seconds: 100,
    });
  });

  it('can resolve an excerpt spanning speakers to the first marked term', () => {
    const transcript = artifact('The next item is', 'the\n\nFlock contract and camera removal.');
    expect(matchingTranscriptPassage(transcript, 'next item is\n\nthe [[Flock]] contract … ')).toEqual({
      passage: 2,
      seconds: 100,
    });
  });

  it('does not guess when text is missing, unmarked, or ambiguous', () => {
    const transcript = artifact('The contract is active.', 'The contract is active.');
    expect(matchingTranscriptPassage(transcript, 'The [[contract]] is active.')).toBeNull();
    expect(matchingTranscriptPassage(transcript, '[[unrelated]] title')).toBeNull();
    expect(matchingTranscriptPassage(transcript, 'The contract is active.')).toBeNull();
  });
});
