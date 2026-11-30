// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { StepProps } from '..';
import { Button } from '../../../components/ui';
export function Privacy({ onNext }: StepProps) {
  return (
    <section className="ob-step">
      <h1>Local-development data use</h1>
      <p>Upstream usage and conversation reporting are disabled.</p>
      <a href="/privacy">Open-source licenses and local-development notice</a>
      <Button onClick={onNext}>Continue</Button>
    </section>
  );
}
