import type { SpendScope } from '../types';

/** The strictest spending limit live text has hit during this recording. */
export interface SpendLimitNotice {
  scope: SpendScope;
  message: string;
}

const LIMIT_TEXT: Record<SpendScope, string> = {
  month: 'The monthly AI spending limit has been reached.',
  day:
    'Today’s AI spending limit has been reached. It resets at midnight UTC, and the ' +
    'transcript and minutes may have to wait until then.',
  meeting: 'This meeting’s AI spending limit has been reached.',
  live:
    'Live text has used its share of this meeting’s AI spending limit. The rest is kept ' +
    'for the transcript and minutes.',
};

interface Props {
  spendLimit: SpendLimitNotice | null;
  /** "Recording continued…" after an automatic pause; null when none. */
  continued: string | null;
  /** Dismisses the "Recording continued" banner. */
  onDismiss: () => void;
}

/**
 * The notices above the recording screen. A spending limit only stops the
 * live text. The chair's first worry is the recording, so the notice says up
 * front that it is still running.
 */
export default function Notices({ spendLimit, continued, onDismiss }: Props) {
  return (
    <div className="notices" role="status" aria-live="polite">
      {continued && (
        <div className="banner warn notice-row">
          <span>{continued}</span>
          <button className="notice-dismiss" onClick={onDismiss} aria-label="Dismiss this notice">
            OK
          </button>
        </div>
      )}
      {spendLimit && (
        <div className="banner warn">
          <strong>Live text has paused. Recording continues.</strong>{' '}
          {LIMIT_TEXT[spendLimit.scope]}
        </div>
      )}
    </div>
  );
}
