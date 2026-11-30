// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { Configuration } from '../../shared/contracts';
import './connections.css';

export function Apps(props: { configuration?: Configuration; onAsk(text: string): void }) {
  return (
    <div className="content-page secondary-page connections-page">
      <header className="page-heading secondary-heading">
        <h1>Connections</h1>
      </header>
      <p>Connections are managed centrally through inferOS Gatekeepers.</p>
      <ul className="managed-connections" aria-label="Base Gatekeepers">
        <li>
          <img src="/inferlab-mark.svg" alt="" width="28" height="28" />
          <span>
            <strong>inferlab</strong>
            <br />
            Projects and operational tools
          </span>
        </li>
        <li>
          <img src="/inferlab-mark.svg" alt="" width="28" height="28" />
          <span>
            <strong>inferCRM</strong>
            <br />
            Companies, contacts and deals
          </span>
        </li>
      </ul>
      <p>Access, tool grants and write approvals are managed in inferOS.</p>
      {props.configuration?.gatekeeperUrl ? (
        <a href={props.configuration.gatekeeperUrl} target="_blank" rel="noopener noreferrer">
          Manage connections in inferOS
        </a>
      ) : (
        <p>The inferOS connection has not been configured for this local runtime.</p>
      )}
    </div>
  );
}
