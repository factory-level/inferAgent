// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import { OpenSourceNotices } from '../components/open-source-notices';
export function Privacy() {
  return (
    <main className="privacy-page">
      <a href="/">Back to inferAgent</a>
      <article className="privacy-document">
        <OpenSourceNotices />
      </article>
    </main>
  );
}
