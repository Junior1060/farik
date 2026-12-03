// Two kinds of schema live here and they are deliberately different:
//
// 1. interpretationSchema: what the language model may return. It describes what the
//    landlord *said* (names, amounts, months, words like "yesterday"); nothing in it is
//    an id, a balance or a resolved date. Grounding checks then drop any value the
//    landlord did not actually say (see grounding.js).
//
// 2. toolSchemas: the typed commands the deterministic layer executes. Every id in
//    them was resolved from the landlord's own records, every amount is integer cents
//    and every date is a concrete calendar day. They are strict: unknown keys fail.
const { z } = require('zod');

const ASSISTANT_METHODS = ['E_TRANSFER', 'CASH', 'CHEQUE', 'BANK_TRANSFER', 'CREDIT_CARD', 'DEBIT_CARD', 'OTHER'];
const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

const INTENTS = [
  'record_payment',
  'find_tenant',
  'get_outstanding_balance',
  'list_overdue_payments',
  'get_payment_summary',
  'correct_payment',
  'reverse_payment',
  'confirm',
  'cancel',
  'select_option',
  'provide_details',
  'help',
  'unsupported',
];

const optionalText = (max) => z.string().trim().max(max).nullable().optional().default(null)
  .transform((v) => (v ? v : null));
const optionalInt = (min, max) => z.number().int().min(min).max(max).nullable().optional().default(null);

const tenantRefSchema = z.object({
  name: optionalText(80),
  unit: optionalText(40),
  refersToPrevious: z.boolean().optional().default(false),
});

const periodRefSchema = z.object({
  kind: z.enum(['current', 'previous', 'next', 'month']),
  month: optionalInt(1, 12),
  year: optionalInt(2000, 2100),
});

const dateRefSchema = z.object({
  kind: z.enum(['today', 'yesterday', 'days_ago', 'weekday', 'date']),
  daysAgo: optionalInt(0, 400),
  weekday: z.enum(WEEKDAY_NAMES).nullable().optional().default(null),
  month: optionalInt(1, 12),
  day: optionalInt(1, 31),
  year: optionalInt(2000, 2100),
});

const amountRefSchema = z.object({
  kind: z.enum(['exact', 'full', 'fraction', 'unspecified']),
  value: z.number().positive().max(1000000).nullable().optional().default(null),
  fraction: z.number().gt(0).max(1).nullable().optional().default(null),
});

const paymentInstructionSchema = z.object({
  tenant: tenantRefSchema,
  amount: amountRefSchema,
  periods: z.array(periodRefSchema).max(12).optional().default([]),
  paidOn: dateRefSchema.nullable().optional().default(null),
  method: z.enum(ASSISTANT_METHODS).nullable().optional().default(null),
  relayedTenantClaim: z.boolean().optional().default(false),
});

const changesSchema = z.object({
  amount: z.number().positive().max(1000000).nullable().optional().default(null),
  method: z.enum(ASSISTANT_METHODS).nullable().optional().default(null),
  paidOn: dateRefSchema.nullable().optional().default(null),
  periods: z.array(periodRefSchema).max(12).optional().default([]),
});

const interpretationSchema = z.object({
  intent: z.enum(INTENTS),
  payments: z.array(paymentInstructionSchema).max(10).optional().default([]),
  tenant: tenantRefSchema.nullable().optional().default(null),
  period: periodRefSchema.nullable().optional().default(null),
  target: z.enum(['last_payment', 'previous_message']).nullable().optional().default(null),
  changes: changesSchema.nullable().optional().default(null),
  optionNumber: optionalInt(1, 20),
});

// ── Typed tool commands ────────────────────────────────────────────────────────
const id = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const period = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const cents = z.number().int().positive().max(100000000);

const oneTarget = (v) => Boolean(v.receiptId) !== Boolean(v.chargeId);

const toolSchemas = {
  find_tenant: z.object({
    name: z.string().trim().max(80).nullable(),
    unit: z.string().trim().max(40).nullable(),
  }).strict().refine((v) => v.name || v.unit, 'A name or a unit is required.'),

  get_outstanding_balance: z.object({ leaseId: id }).strict(),

  list_overdue_payments: z.object({ period }).strict(),

  get_payment_summary: z.object({ period }).strict(),

  record_payment: z.object({
    leaseId: id,
    amountCents: cents,
    receivedDate: isoDate,
    method: z.enum(ASSISTANT_METHODS).nullable(),
    periods: z.array(period).max(24),
    note: z.string().max(500).nullable(),
  }).strict(),

  correct_payment: z.object({
    receiptId: id.nullable(),
    chargeId: id.nullable(),
    newAmountCents: cents.nullable(),
    newMethod: z.enum(ASSISTANT_METHODS).nullable(),
    newReceivedDate: isoDate.nullable(),
  }).strict()
    .refine(oneTarget, 'Exactly one of receiptId or chargeId is required.')
    .refine((v) => v.newAmountCents !== null || v.newMethod !== null || v.newReceivedDate !== null, 'Nothing to change.'),

  reverse_payment: z.object({
    receiptId: id.nullable(),
    chargeId: id.nullable(),
    reason: z.string().trim().min(1).max(300),
  }).strict().refine(oneTarget, 'Exactly one of receiptId or chargeId is required.'),
};

// ── HTTP request bodies ────────────────────────────────────────────────────────
const MAX_MESSAGE_LENGTH = 600;

const sendMessageBodySchema = z.object({
  conversationId: id.nullable().optional(),
  message: z.string().trim().min(1, 'Type a message first.').max(MAX_MESSAGE_LENGTH, `Keep messages under ${MAX_MESSAGE_LENGTH} characters.`),
  clientMessageId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'clientMessageId must be 8-64 letters, digits, - or _.'),
});

const actionBodySchema = z.object({
  conversationId: id.nullable().optional(),
}).strict();

module.exports = {
  ASSISTANT_METHODS,
  INTENTS,
  WEEKDAY_NAMES,
  interpretationSchema,
  paymentInstructionSchema,
  toolSchemas,
  sendMessageBodySchema,
  actionBodySchema,
  MAX_MESSAGE_LENGTH,
};
