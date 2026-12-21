import { z } from 'zod';

export const discoveryReferenceSchema = z.strictObject({
  type: z.enum(['discovery_entry', 'document', 'widget', 'widget_definition']),
  id: z.string().min(1).max(300),
});

export type DiscoveryReference = z.infer<typeof discoveryReferenceSchema>;

export const discoveryTemplateSchema = z.strictObject({
  kind: z.literal('template'),
  source: z.enum(['builtin', 'inferwork.widget']),
  widget: z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/),
  title: z.string().min(1).max(120),
  purpose: z.string().max(2000),
  version: z.number().int().nonnegative().nullable(),
});
export type DiscoveryTemplate = z.infer<typeof discoveryTemplateSchema>;

export const discoveryOpeningSchema = z.discriminatedUnion('kind', [
  discoveryTemplateSchema,
  z.strictObject({
    kind: z.literal('link'),
    href: z
      .url()
      .max(2048)
      .refine((value) => {
        try {
          const url = new URL(value);
          return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
        } catch {
          return false;
        }
      }),
  }),
  z.strictObject({ kind: z.literal('widget') }),
]);

export const discoveryPreviewSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('html'),
    html: z.string().min(1).max(524288),
    label: z.literal('Template preview · example data'),
  }),
  z.strictObject({
    kind: z.literal('image'),
    mimeType: z.enum(['image/png', 'image/jpeg']),
    base64: z
      .string()
      .min(4)
      .max(1398104)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
    label: z.literal('Published template preview'),
  }),
  z.strictObject({
    kind: z.literal('unavailable'),
    reason: z.enum(['not_supported', 'not_published', 'source_unavailable']),
    summary: z
      .strictObject({
        purpose: z.string().max(2000),
        inputs: z.array(z.string().min(1).max(80)).max(16),
        capabilities: z.array(z.string().min(1).max(120)).max(12),
      })
      .optional(),
  }),
]);

export type DiscoveryPreview = z.infer<typeof discoveryPreviewSchema>;

export const nativeApprovalReferenceSchema = z.strictObject({
  connectionId: z.enum(['inferos:inferlab', 'inferos:infercrm']),
  actionId: z.number().int().positive().safe(),
});
export type NativeApprovalReference = z.infer<typeof nativeApprovalReferenceSchema>;
