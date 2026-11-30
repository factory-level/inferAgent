// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { StepProps } from '..';
import { Button } from '../../../components/ui';

export function Email({ onSkip, onNext }: StepProps) {
  return (
    <section className="ob-step">
      <h1>Connections are managed in inferOS</h1>
      <p>
        Your administrator manages access through Gatekeepers. There is no separate app signup here.
      </p>
      <Button
        onClick={() => {
          onSkip?.();
          onNext();
        }}
      >
        Continue
      </Button>
    </section>
  );
}
