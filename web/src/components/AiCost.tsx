import { aboutUsd, usd, stageName } from '../lib/spend';
import type { MeetingUsage } from '../types';

interface Props {
  usage: MeetingUsage | null | undefined;
}

/**
 * The meeting's estimated AI cost: one quiet line, with the per-stage
 * breakdown behind it for anyone who wants to check where it went.
 */
export default function AiCost({ usage }: Props) {
  // A meeting from before costs were recorded, or one nothing has run on yet.
  // "$0.00" there would be wrong, not reassuring.
  if (!usage || usage.calls === 0) return null;

  return (
    <details className="ai-cost">
      <summary>AI cost: {aboutUsd(usage.usd)} (estimated)</summary>
      <table className="ai-cost-table">
        <caption className="visually-hidden">AI cost by stage</caption>
        <thead>
          <tr>
            <th scope="col">Stage</th>
            <th scope="col">Calls</th>
            <th scope="col">Cost</th>
          </tr>
        </thead>
        <tbody>
          {usage.byStage.map((row) => (
            <tr key={row.stage}>
              <th scope="row">{stageName(row.stage)}</th>
              <td>{row.calls}</td>
              <td>{usd(row.usd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">
        {usage.assumed &&
          'Part of this is a cautious guess — the most a call could have cost, where the exact cost was not reported — so the real figure may be lower. '}
        Estimated at Google’s list prices. The limit for one meeting is{' '}
        {usd(usage.limitUsd)}.
      </p>
    </details>
  );
}
