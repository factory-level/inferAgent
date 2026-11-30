// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { StepProps } from '..';
import { Button } from '../../../components/ui';

export function Join({ onNext }: StepProps) {
  return (
    <section className="ob-step">
      <h1>Ready to get started</h1>
      <p>
        inferAgent is a local development fork. Upstream marketing, surveys and usage reporting are
        disabled.
      </p>
      <Button onClick={onNext}>Continue</Button>
    </section>
  );
}
