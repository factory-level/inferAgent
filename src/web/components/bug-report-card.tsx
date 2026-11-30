// Modified by InferLab for the inferAgent local fork, 2026-11-29.
export function BugReportCard({
  title,
  summary,
}: {
  draftId: string;
  title: string;
  summary: string;
}) {
  return (
    <article className="bug-report-card">
      <h3>{title}</h3>
      <p>{summary}</p>
      <p>
        Upstream feedback delivery is disabled in this local fork. This saved report remains in your
        conversation.
      </p>
    </article>
  );
}
