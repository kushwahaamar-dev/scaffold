import type { ScaffoldContract, ScaffoldSettlement } from '../../domain/scaffold';

type ContractBoardProps = {
  contract: ScaffoldContract;
  settlement: ScaffoldSettlement;
  live: boolean;
};

const fmtUsd = (value: number) => `$${value.toLocaleString('en-US')}`;

export function ContractBoard({ contract, settlement, live }: ContractBoardProps) {
  const pct = Math.min(100, Math.max(0, settlement.verifiedWeight));
  const metrics = [
    { label: 'Locked', value: fmtUsd(settlement.lockedAmount) },
    { label: live ? 'Refunded' : 'Refundable', value: fmtUsd(settlement.refundableAmount) },
    { label: 'Verified weight', value: `${settlement.verifiedWeight}%` },
  ];

  return (
    <>
      <section aria-label="Settlement state" className="ledger-card">
        <div className="ledger-header">
          <span>{contract.client}</span>
          <span>{contract.currency} escrow</span>
        </div>
        <div className="amount-row">
          <span className="amount">{fmtUsd(settlement.releasedAmount)} released</span>
          <span className="amount-caption">
            {live ? 'on-chain · per-checkpoint' : 'to worker · checkpoint-weighted'}
          </span>
        </div>
        <div className="ledger-grid">
          {metrics.map((m) => (
            <div key={m.label} className="metric">
              <div className="metric-value">{m.value}</div>
              <div className="metric-label">{m.label}</div>
            </div>
          ))}
        </div>
        <div className="progress-block">
          <div className="progress-labels">
            <span>Checkpoint coverage</span>
            <span>{settlement.verifiedWeight}%</span>
          </div>
          <div className="progress" role="presentation" aria-hidden="true">
            <div className="progress-track">
              <div className="progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        </div>
      </section>

      <section className="board">
        <div className="board-intro">
          <p className="section-label">Live work contract</p>
          <h2 className="section-title">{contract.title}</h2>
          <p className="section-text">
            Worker: <strong className="section-strong">{contract.worker}</strong>.{' '}
            {settlement.failedCheckpoints[0]
              ? 'A failed checkpoint pauses new release while completed work stays paid until repaired and re-verified.'
              : 'Released checkpoints are honored on-chain. Remaining checkpoints continue to stream on verification.'}
          </p>
        </div>

        <div className="checkpoint-grid">
          {contract.checkpoints.map((checkpoint) => (
            <article key={checkpoint.id} className={`checkpoint-card checkpoint-card--${checkpoint.state}`}>
              <div className="checkpoint-topline">
                <span className={`state-pill state-pill--${checkpoint.state}`}>{checkpoint.state}</span>
                <span className="weight">{checkpoint.weight}%</span>
              </div>
              <h3 className="checkpoint-title">{checkpoint.title}</h3>
              <p className="evidence">{checkpoint.evidence}</p>
            </article>
          ))}
        </div>
      </section>
    </>
  );
}
