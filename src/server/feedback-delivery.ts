// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { FeedbackDelivery } from '../ports/feedback.ts';

export function createFeedbackDelivery(
  _env: Record<string, string | undefined> = process.env,
): FeedbackDelivery {
  const refuse = async (): Promise<never> => {
    throw Object.assign(new Error('Upstream feedback is disabled in this local fork.'), {
      statusCode: 403,
    });
  };
  return { configured: false, recipient: null, submit: refuse, status: refuse };
}
