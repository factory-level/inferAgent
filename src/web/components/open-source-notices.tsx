// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import { useEffect, useState } from 'react';

export function OpenSourceNotices() {
  const [texts, setTexts] = useState<Record<string, string>>({});
  useEffect(() => {
    let current = true;
    import('./open-source-notice-texts')
      .then((loaded) => {
        if (current) setTexts(loaded.noticeTexts);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, []);
  return (
    <div>
      <h3>About / Open-source licenses</h3>
      <p>inferAgent is an InferLab fork of Nod, originally developed by n8n GmbH.</p>
      <p>
        <a href="https://github.com/factory-level/inferAgent" target="_blank" rel="noreferrer">
          inferAgent source
        </a>
        {' · '}
        <a href="https://github.com/n8n-io/nod" target="_blank" rel="noreferrer">
          Upstream Nod source
        </a>
      </p>
      <p>
        Local development only. Upstream feedback, marketing, surveys, usage telemetry and
        conversation trace delivery are disabled. Configured AI providers and connected services
        still receive the data needed for your requests. Conversation data stays in the existing
        local application database. This notice is not a terms-of-service agreement or an InferLab
        privacy policy.
      </p>
      <p>
        Customer release requires approved terms/privacy handling and verification of licenses for
        the components distributed, including separately licensed speech components.
      </p>
      {Object.entries(texts).map(([title, text]) => (
        <details key={title}>
          <summary>{title}</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>
        </details>
      ))}
    </div>
  );
}
