import { z } from 'zod';

export const addressRead = z.enum([
  'catalog.search',
  'location.resolve',
  'visit.read',
  'roads.read',
  'route.compute',
  'crm.company.read',
  'crm.contact.read',
  'knowledge.search',
  'knowledge.read',
  'workshop.read',
]);

const id = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => value.trim() === value);
const generation = z.int().nonnegative();
const object = z.record(z.string(), z.unknown());
const revision = z.union([id, generation]);

export const addressBinding = z.strictObject({
  companyId: id,
  spaceId: id,
  environment: z.literal('local'),
  principalId: id,
  connectionId: id,
  generation,
  bindingId: z.uuid(),
  bindingGeneration: z.int().positive(),
});

export const addressTask = addressBinding.extend({
  sessionId: id,
  turnId: id,
  taskId: id,
  runId: z.uuid(),
  parentRunId: id,
  parentCallId: id,
  expiresAt: z.iso.datetime(),
  question: z.string().trim().min(1).max(8192),
  reads: z
    .array(addressRead)
    .min(1)
    .max(10)
    .refine((reads) => new Set(reads).size === reads.length),
  input: object,
});

export const addressCall = z.strictObject({
  operation: addressRead,
  runId: z.uuid(),
  callId: z.uuid(),
  taskId: id,
  input: object,
});

const decision = addressCall.omit({ input: true }).extend({ decisionId: id });
const unavailable = decision.extend({
  operation: addressRead.extract([
    'roads.read',
    'route.compute',
    'crm.contact.read',
    'knowledge.read',
  ]),
  unavailable: z.literal(true),
  reason: z.literal('source_error'),
  readAt: z.iso.datetime(),
});

export const addressDecision = z.union([
  decision.extend({ denied: z.literal(true) }),
  unavailable,
  decision.extend({ revision, readAt: z.iso.datetime(), value: z.json().nonoptional() }),
]);

export const addressChild = z.union([
  decision.extend({ denied: z.literal(true) }),
  unavailable,
  decision.extend({ revision, readAt: z.iso.datetime() }),
]);

export const addressResult = z.strictObject({
  taskId: id,
  turnId: id,
  runId: z.uuid(),
  resultId: z.uuid(),
  children: z.array(addressChild).min(1).max(10),
  values: z.partialRecord(addressRead, z.json()),
});

export type AddressRead = z.infer<typeof addressRead>;
export type AddressBinding = z.infer<typeof addressBinding>;
export type AddressTask = z.infer<typeof addressTask>;
export type AddressCall = z.infer<typeof addressCall>;
export type AddressDecision = z.infer<typeof addressDecision>;
export type AddressChild = z.infer<typeof addressChild>;
export type AddressResult = z.infer<typeof addressResult>;

export class AddressEvidenceError extends Error {
  readonly code = 'invalid_result';

  constructor() {
    super('The personal investigation returned incomplete or unrelated evidence.');
  }
}

export interface AddressSession {
  signal: AbortSignal;
  authorize(): Promise<void>;
  read(call: AddressCall): Promise<unknown>;
}
