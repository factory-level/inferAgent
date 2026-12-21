import { z } from 'zod';
import {
  discoveryOpeningSchema,
  discoveryPreviewSchema,
  discoveryTemplateSchema,
  type DiscoveryReference,
} from '../shared/discovery.ts';

const addressSchema = z.strictObject({
  kind: z.literal('address'),
  address: z.string().startsWith('inferops://').max(400),
  destination: z.enum(['page', 'gadget', 'blueprint']),
  revision: z.number().int().nonnegative().nullable(),
});
const widgetSchema = z.strictObject({
  kind: z.literal('widget'),
  widget: z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/),
});
const resolutionSchema = z.object({
  v: z.literal(1),
  descriptor: z.record(z.string(), z.unknown()),
  destination: z.enum(['page', 'gadget', 'blueprint']),
  href: z.string(),
});
const fail = (message: string, statusCode: number): never => {
  throw Object.assign(new Error(message), { statusCode });
};
async function json(response: Response, max = 64 * 1024): Promise<unknown> {
  if (!response.body) fail('Discovery returned an empty response.', 502);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > max) fail('Discovery returned an oversized response.', 502);
      text += decoder.decode(chunk.value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    if (!response.ok) {
      const detail = z
        .object({ error: z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{0,79}$/) }) })
        .safeParse(body);
      fail(
        `Discovery reference request failed (${response.status})${detail.success ? `: ${detail.data.error.code}` : ''}.`,
        response.status >= 400 && response.status < 500 ? response.status : 502,
      );
    }
    return body;
  } catch (error) {
    if (error instanceof SyntaxError) {
      if (!response.ok)
        fail(
          `Discovery reference request failed (${response.status}).`,
          response.status >= 400 && response.status < 500 ? response.status : 502,
        );
      fail('Discovery returned invalid JSON.', 502);
    }
    throw error;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function resolveDiscoveryReference(
  read: (path: string) => Promise<Response>,
  target: DiscoveryReference,
) {
  const opened = await json(await read(`/knowledge/discovery-open?${new URLSearchParams(target)}`));
  const template = discoveryTemplateSchema
    .extend({ page: z.string().max(2048).optional() })
    .safeParse(opened);
  if (template.success) {
    const { page, ...details } = template.data;
    if (!page) return details;
    const link = discoveryOpeningSchema.safeParse({ kind: 'link', href: page });
    if (!link.success) fail('Discovery returned an invalid template page.', 502);
    const url = new URL(page);
    const query = z
      .strictObject({
        type: z.enum(['widget', 'widget_definition']),
        id: z.string().min(1).max(300),
        spaceId: z.uuid(),
      })
      .safeParse(Object.fromEntries(url.searchParams));
    if (
      url.pathname !== '/mind/widgets/template' ||
      url.hash ||
      url.searchParams.size !== 3 ||
      !query.success ||
      query.data.type !== target.type ||
      query.data.id !== target.id
    )
      fail('Discovery returned an invalid template page.', 502);
    return link.data!;
  }
  if (widgetSchema.safeParse(opened).success) return { kind: 'widget' as const };
  const address = addressSchema.safeParse(opened);
  if (!address.success) fail('Discovery returned an invalid opening reference.', 502);
  const { address: ref, destination } = address.data!;
  const raw = await json(
    await read(`/resources/resolve?${new URLSearchParams({ address: ref, destination })}`),
  );
  const resolved = resolutionSchema.safeParse(raw);
  if (!resolved.success || resolved.data.destination !== destination)
    fail('The resource resolver returned an invalid destination.', 502);
  const result = discoveryOpeningSchema.safeParse({ kind: 'link', href: resolved.data!.href });
  if (!result.success) fail('The resource resolver returned an invalid opening link.', 502);
  return result.data!;
}

export async function readDiscoveryPreview(
  read: (path: string) => Promise<Response>,
  target: DiscoveryReference,
) {
  const raw = await json(
    await read(`/knowledge/discovery-preview?${new URLSearchParams(target)}`),
    2 * 1024 * 1024,
  );
  const result = discoveryPreviewSchema.safeParse(raw);
  if (!result.success) fail('Discovery returned an invalid preview.', 502);
  return result.data!;
}
