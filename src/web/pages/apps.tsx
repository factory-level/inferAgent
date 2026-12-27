// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { Configuration } from '../../shared/contracts';

export function Apps(props: { configuration?: Configuration; onAsk(text: string): void }) {
  return (
    <div className="content-page secondary-page connections-page">
      <header className="page-heading secondary-heading">
        <h1>Connections</h1>
      </header>
      <div className="connection-intro">
        <img src="/bridge.svg" alt="" />
        <p>Review what inferAgent can use and manage access in inferOS.</p>
      </div>
      <ul className="managed-connections" aria-label="Base Gatekeepers">
        <li>
          <img src="/inferlab-mark.svg" alt="" width="32" height="32" />
          <span>
            <strong>inferlab</strong>
            <br />
            Projects and operational tools
          </span>
        </li>
        <li>
          <img src="/infercrm.svg" alt="" width="32" height="32" />
          <span>
            <strong>inferCRM</strong>
            <br />
            Companies, contacts and deals
          </span>
        </li>
      </ul>
      {props.configuration?.gatekeeperUrl ? (
        <a href={props.configuration.gatekeeperUrl} target="_blank" rel="noopener noreferrer">
          Manage connections in inferOS <span aria-hidden="true">↗</span>
        </a>
      ) : (
        <p>The inferOS connection has not been configured for this local runtime.</p>
      )}
    </div>
  );
}
