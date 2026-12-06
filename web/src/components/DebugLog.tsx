import { logTime, type DebugEntry } from '../lib/pauses';

interface Props {
  /** The events, oldest first; null when ?debug=1 is off. */
  log: DebugEntry[] | null;
}

/**
 * ?debug=1: the recorder's last events with their times, for checking on a
 * phone what a call or a locked screen actually did. Event names and times
 * only.
 */
export default function DebugLog({ log }: Props) {
  if (!log) return null;
  return (
    <section className="debug-log" aria-label="Recorder events">
      <h2>Recorder events (newest first)</h2>
      {log.length === 0 ? (
        <p>None yet.</p>
      ) : (
        <ol>
          {[...log].reverse().map((entry, i) => (
            <li key={`${entry.at}-${i}`}>
              <time>{logTime(entry.at)}</time> {entry.text}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
