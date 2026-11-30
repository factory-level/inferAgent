// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogTrigger } from './ui';
export function DataSharing({
  className,
}: {
  usage?: boolean;
  traces?: boolean;
  className?: string;
}) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <button type="button" className={className}>
          How inferAgent uses your data
        </button>
      </DialogTrigger>
      <DialogContent>
        <DialogTitle>Local-development data use</DialogTitle>
        <DialogDescription>
          Upstream feedback, usage reporting, marketing, surveys and conversation trace delivery are
          disabled. Configured model providers and connected services receive data needed to carry
          out your requests. Existing conversations remain in the local application database.
        </DialogDescription>
        <a href="/privacy">Open-source licenses and local-development notice</a>
      </DialogContent>
    </Dialog>
  );
}
