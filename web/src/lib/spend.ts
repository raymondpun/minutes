import type { FailedStage, SpendBlock, SpendScope, SpendStage } from '../types';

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
    case 'converting':
      return 'Converts the uploaded file again. Nothing is spent: you will be asked to confirm before anything is processed.';
    case 'transcribing':
      return 'Starts again from transcription.';
    case 'identifying':
      return 'Carries on from matching names, using the transcript already made.';
    case 'drafting':
      return 'Carries on from drafting the minutes, keeping the transcript and names.';
  }
}

/**
 * Why a run is not offered now. Today's limit says when it clears: 00:00 UTC,
 * with the time that is here.
 */
export function blockedText(block: SpendBlock, now = new Date()): string {
  switch (block) {
    case 'day': {
      const reset = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1),
      );
      const local = reset.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return `Today’s AI spending limit has been reached. It resets at 00:00 UTC (${local} your time).`;
    }
    case 'month':
      return 'This month’s AI spending limit has been reached.';
    case 'meeting':
      return 'This meeting’s AI spending limit has been reached.';
  }
}

/** The note under a run's button: why it is not offered, or what it can cost. */
export function runCostText(offer: { maxUsd: number; blockedBy: SpendBlock | null }): string {
  if (offer.blockedBy) return blockedText(offer.blockedBy);
  if (typeof offer.maxUsd !== 'number' || !Number.isFinite(offer.maxUsd)) return '';
  if (offer.maxUsd <= 0) {
    return 'The AI spending limit has been reached, so this would stop again straight away.';
  }
  return `AI cost: at most ${ceilingUsd(offer.maxUsd)} (estimated).`;
}

/** A run is offered only when its first call fits under every limit now. */
export const runBlocked = (offer: { maxUsd: number; blockedBy: SpendBlock | null }): boolean =>
  Boolean(offer.blockedBy) || !(offer.maxUsd > 0);

/** Which limit stopped live text during an uploaded recording, in words. */
export function liveLimitText(scope: SpendScope): string {
  const limit =
    scope === 'live'
      ? 'live text’s share of the meeting'
      : scope === 'meeting'
        ? 'meeting'
        : scope === 'day'
          ? 'daily'
          : 'monthly';
  return `Live text stopped at the ${limit} limit. The transcript and minutes still run.`;
}
