// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import capnweb from '../notices/CapnWeb-LICENSE.txt?raw';
import license from '../notices/Apache-2.0.txt?raw';
import notice from '../notices/Upstream-NOTICE.txt?raw';
import speech from '../notices/Speech.md?raw';
import fonts from '../notices/Geist-OFL.txt?raw';
import models from '../notices/model-logos-NOTICE.txt?raw';
import lobehub from '../notices/LICENSE-LOBEHUB.txt?raw';
import opencode from '../notices/LICENSE-OPENCODE.txt?raw';

export function OpenSourceNotices() {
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
      {Object.entries({
        'Apache 2.0 license': license,
        'Upstream NOTICE': notice,
        'Speech components': speech,
        'Cap’n Web MIT license': capnweb,
        'Geist font license': fonts,
        'Model logo attribution': models,
        'LobeHub license': lobehub,
        'OpenCode license': opencode,
      }).map(([title, text]) => (
        <details key={title}>
          <summary>{title}</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{text}</pre>
        </details>
      ))}
    </div>
  );
}
