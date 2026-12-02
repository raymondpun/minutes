import type { FailedStage, SpendStage } from '../types';

const dollars = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** "$0.22", or "under $0.01" for a cost that rounds to nothing but is not nothing. */
export function usd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return dollars.format(0);
  if (amount < 0.01) return 'under $0.01';
  return dollars.format(amount);
}

/** An estimate: "about $0.22", or "under $0.01". */
export function aboutUsd(amount: number): string {
  const text = usd(amount);
  return text.startsWith('under') ? text : `about ${text}`;
}

/**
 * A ceiling, rounded up to the cent so the figure shown is never below the
 * real bound: $0.013 reads as $0.02, not $0.01.
 */
export function ceilingUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return dollars.format(0);
  return dollars.format(Math.ceil(amount * 100 - 1e-9) / 100);
}

export function stageName(stage: SpendStage): string {
  switch (stage) {
    case 'live':
      return 'Live text';
    case 'rollcall':
      return 'Roll call';
    case 'digest':
      return 'Live summary';
    case 'transcribe':
      return 'Transcription';
    case 'identify':
      return 'Matching names';
    case 'minutes':
      return 'Drafting the minutes';
  }
}

/** Where a retry picks up, in the words the failed screen uses. */
export function retryFromText(from: FailedStage): string {
  switch (from) {
    case 'transcribing':
      return 'Starts again from transcription.';
    case 'identifying':
      return 'Carries on from matching names, using the transcript already made.';
    case 'drafting':
      return 'Carries on from drafting the minutes, keeping the transcript and names.';
  }
}
