// Typed commands: the only way the assistant reaches tenant data or the ledger.
// Each tool validates its arguments against a strict schema (schemas.js toolSchemas)
// and runs with the authenticated landlord's id taken from the session, never from
// arguments, so no command can reach another landlord's records. Write tools refuse to
// run outside a database transaction.
const prisma = require('../../lib/prisma');
const { toolSchemas } = require('./schemas');
const { resolveTenant } = require('./tenantResolver');
const ledger = require('../payments/ledgerService');

const tools = {
  find_tenant: {
    kind: 'read',
    run: (ctx, args) => resolveTenant({ landlordId: ctx.landlordId, name: args.name, unit: args.unit }, { db: ctx.db }),
  },
  get_outstanding_balance: {
    kind: 'read',
    run: (ctx, args) => ledger.getBalance(ctx.db, ctx.landlordId, args.leaseId, { today: ctx.today }),
  },
  list_overdue_payments: {
    kind: 'read',
    run: (ctx, args) => ledger.listUnpaid(ctx.db, ctx.landlordId, { period: args.period, today: ctx.today }),
  },
  get_payment_summary: {
    kind: 'read',
    run: (ctx, args) => ledger.paymentSummary(ctx.db, ctx.landlordId, { period: args.period, today: ctx.today }),
  },
  record_payment: {
    kind: 'write',
    run: (ctx, args) => ledger.recordReceiptTx(ctx.tx, {
      landlordId: ctx.landlordId,
      userId: ctx.userId,
      today: ctx.today,
      idempotencyKey: ctx.idempotencyKey,
      audit: ctx.audit,
      leaseId: args.leaseId,
      amountCents: args.amountCents,
      receivedDate: args.receivedDate,
      method: args.method,
      targetPeriods: args.periods,
      note: args.note,
      source: 'ASSISTANT',
    }),
  },
  correct_payment: {
    kind: 'write',
    run: (ctx, args) => {
      const common = {
        landlordId: ctx.landlordId,
        userId: ctx.userId,
        today: ctx.today,
        idempotencyKey: ctx.idempotencyKey,
        audit: ctx.audit,
        newAmountCents: args.newAmountCents,
        newMethod: args.newMethod,
        newReceivedDate: args.newReceivedDate,
      };
      return args.receiptId
        ? ledger.correctReceiptTx(ctx.tx, { ...common, receiptId: args.receiptId })
        : ledger.correctLegacyPaymentTx(ctx.tx, { ...common, chargeId: args.chargeId });
    },
  },
  reverse_payment: {
    kind: 'write',
    run: (ctx, args) => {
      const common = { landlordId: ctx.landlordId, userId: ctx.userId, today: ctx.today, reason: args.reason, audit: ctx.audit };
      return args.receiptId
        ? ledger.reverseReceiptTx(ctx.tx, { ...common, receiptId: args.receiptId })
        : ledger.reverseLegacyPaymentTx(ctx.tx, { ...common, chargeId: args.chargeId });
    },
  },
};

const TOOL_NAMES = Object.keys(tools);

/**
 * @param {string} name one of TOOL_NAMES
 * @param {{ landlordId: string, userId: string, today: string, tx?: object, db?: object, idempotencyKey?: string, audit?: object }} ctx
 * @param {object} args validated against toolSchemas[name]
 */
async function runTool(name, ctx, args) {
  const tool = tools[name];
  if (!tool) throw new Error(`Unknown payment tool: ${name}`);
  if (!ctx || !ctx.landlordId) throw new Error('Payment tools need an authenticated landlord.');
  const parsed = toolSchemas[name].parse(args);
  if (tool.kind === 'write' && !ctx.tx) throw new Error(`${name} must run inside a database transaction.`);
  return tool.run({ ...ctx, db: ctx.tx || ctx.db || prisma }, parsed);
}

/** Validate without running, e.g. before a command is stored for confirmation. */
function validateToolArgs(name, args) {
  return toolSchemas[name].parse(args);
}

module.exports = { runTool, validateToolArgs, TOOL_NAMES };
