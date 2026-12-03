// The rent ledger: the only code that changes how much has been paid against rent.
//
// Model: a Payment row is one rent charge for one month (amount = due, amountPaid =
// paid so far). A RentReceipt is money a landlord reports receiving. Receipts are
// applied to charges through PaymentAllocation rows, oldest charge first unless the
// landlord named the months; anything left over is applied to the following months
// of the lease and, past the end of the lease, stays on the receipt as credit.
//
// Every mutation here runs inside the caller's transaction, takes a row lock on the
// affected lease(s) first, re-reads balances under that lock, and writes an audit
// event. Nothing here interprets language or trusts a pre-computed balance.

const prisma = require('../../lib/prisma');
const { toCents, fromCents } = require('./money');
const D = require('./dates');

class LedgerError extends Error {
  constructor(code, message, status = 400, details = undefined) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const LEASE_INCLUDE = { tenant: true, unit: { include: { property: true } } };
const CHARGE_ALLOCATIONS = { allocations: { include: { receipt: { select: { status: true, receivedDate: true } } } } };

function runInTransaction(fn, db = prisma) {
  return db.$transaction(fn, { maxWait: 10000, timeout: 20000 });
}

/** Serialises every ledger write for these leases until the transaction ends. */
async function lockLeases(tx, leaseIds) {
  for (const id of [...new Set(leaseIds)].sort()) {
    await tx.$queryRaw`SELECT id FROM "leases" WHERE id = ${id} FOR UPDATE`;
  }
}

function sumCents(items, pick) {
  return items.reduce((total, item) => total + toCents(pick(item)), 0);
}

function periodInTerm(period, lease) {
  return D.periodEnd(period) >= D.dateOnlyOf(lease.startDate) && D.periodStart(period) < D.dateOnlyOf(lease.endDate);
}

function periodBeforeLease(period, lease) {
  return D.periodEnd(period) < D.dateOnlyOf(lease.startDate);
}

function chargeStatus({ dueCents, paidCents, dueDate, today }) {
  if (dueCents > 0 && paidCents >= dueCents) return 'PAID';
  if (paidCents > 0) return 'PARTIAL';
  return D.dateOnlyOf(dueDate) < today ? 'OVERDUE' : 'PENDING';
}

function activeAllocations(charge) {
  return (charge.allocations || []).filter((a) => a.receipt && a.receipt.status === 'ACTIVE');
}

function toChargeView(row) {
  const dueCents = toCents(row.amount);
  const paidCents = toCents(row.amountPaid || 0);
  const allocatedCents = sumCents(activeAllocations(row), (a) => a.amount);
  return {
    id: row.id,
    period: D.periodOf(row.dueDate),
    dueDate: D.dateOnlyOf(row.dueDate),
    paidDate: row.paidDate ? D.dateOnlyOf(row.paidDate) : null,
    dueCents,
    paidCents,
    outstandingCents: Math.max(0, dueCents - paidCents),
    status: row.status,
    allocatedCents,
    // Paid outside the ledger: Stripe, the manual "mark paid" button, or rows that
    // predate it. Corrections and reversals of that money go through the *Legacy* calls.
    legacyPaidCents: Math.max(0, paidCents - allocatedCents),
    // A PARTIAL row from before amountPaid existed whose paid amount was never known.
    paidAmountUnknown: row.status === 'PARTIAL' && paidCents === 0,
  };
}

function dueDayFor(lease, chargeRows) {
  const source = chargeRows.length ? chargeRows[chargeRows.length - 1].dueDate : lease.startDate;
  return Math.min(Math.max(new Date(source).getUTCDate(), 1), 28);
}

/** A lease of this landlord with its charges, active receipts and credit. */
async function loadLedger(db, landlordId, leaseId) {
  const lease = await db.lease.findFirst({
    where: { id: leaseId, unit: { property: { landlordId } } },
    include: LEASE_INCLUDE,
  });
  if (!lease) throw new LedgerError('LEASE_NOT_FOUND', 'That lease was not found.', 404);

  const rows = await db.payment.findMany({
    where: { leaseId },
    include: CHARGE_ALLOCATIONS,
    orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
  });
  const receipts = await db.rentReceipt.findMany({
    where: { leaseId, landlordId, status: 'ACTIVE' },
    include: { allocations: true },
    orderBy: [{ receivedDate: 'asc' }, { createdAt: 'asc' }],
  });
  const creditCents = receipts.reduce(
    (total, r) => total + toCents(r.amount) - sumCents(r.allocations, (a) => a.amount),
    0,
  );

  return {
    lease,
    charges: rows.map(toChargeView),
    receipts,
    creditCents: Math.max(0, creditCents),
    monthlyRentCents: toCents(lease.monthlyRent),
    dueDay: dueDayFor(lease, rows),
  };
}

/**
 * Pure: how `amountCents` would be applied to this lease. With target periods the
 * money goes to those months in order; without, to every month up to the current one
 * that still has a balance, oldest first (the current month counts even before its
 * charge row exists). What is left spills into the following months of the lease;
 * what is left after the lease ends is credit.
 */
function planAllocation({ ledger, amountCents, targetPeriods = [], currentPeriod, spillLimit = 12 }) {
  const { lease, charges, monthlyRentCents, dueDay } = ledger;
  const byPeriod = new Map();
  for (const c of charges) {
    if (!byPeriod.has(c.period)) byPeriod.set(c.period, []);
    byPeriod.get(c.period).push(c);
  }

  const slotsFor = (period) => {
    const existing = byPeriod.get(period);
    if (existing && existing.length) {
      return existing.map((c) => ({
        period,
        chargeId: c.id,
        dueCents: c.dueCents,
        paidBeforeCents: c.paidCents,
        dueDate: c.dueDate,
        isNew: false,
        inTerm: periodInTerm(period, lease),
        beforeLease: false,
        paidAmountUnknown: c.paidAmountUnknown,
      }));
    }
    return [{
      period,
      chargeId: null,
      dueCents: monthlyRentCents,
      paidBeforeCents: 0,
      dueDate: D.dateOnlyOf(D.dueDateFor(period, dueDay)),
      isNew: true,
      inTerm: periodInTerm(period, lease),
      beforeLease: periodBeforeLease(period, lease),
      paidAmountUnknown: false,
    }];
  };

  const explicit = targetPeriods.length > 0;
  let targets;
  if (explicit) {
    targets = [...new Set(targetPeriods)].sort(D.comparePeriods).flatMap(slotsFor);
  } else {
    targets = charges
      .filter((c) => c.period <= currentPeriod && c.outstandingCents > 0)
      .flatMap((c) => slotsFor(c.period).filter((s) => s.chargeId === c.id));
    if (!byPeriod.has(currentPeriod) && periodInTerm(currentPeriod, lease)) targets.push(...slotsFor(currentPeriod));
    targets.sort((a, b) => D.comparePeriods(a.period, b.period) || a.dueDate.localeCompare(b.dueDate));
  }

  let remaining = amountCents;
  const fill = (slot, kind) => {
    const outstandingBeforeCents = Math.max(0, slot.dueCents - slot.paidBeforeCents);
    const applyCents = Math.min(remaining, outstandingBeforeCents);
    remaining -= applyCents;
    return { ...slot, kind, outstandingBeforeCents, applyCents, paidAfterCents: slot.paidBeforeCents + applyCents };
  };

  const targetLines = targets.map((t) => fill(t, 'target'));

  const lastTarget = targets.length ? targets[targets.length - 1].period : currentPeriod;
  const spillFrom = D.addMonths(explicit || lastTarget > currentPeriod ? lastTarget : currentPeriod, 1);
  const spillLines = [];
  let period = spillFrom;
  for (let i = 0; remaining > 0 && i < spillLimit; i += 1, period = D.addMonths(period, 1)) {
    const slots = slotsFor(period);
    if (slots.every((s) => s.isNew && !s.inTerm)) break; // never bill months after the lease ends
    for (const slot of slots) {
      if (remaining <= 0) break;
      const line = fill(slot, 'spill');
      if (line.applyCents > 0) spillLines.push(line);
    }
  }

  return {
    amountCents,
    explicit,
    targetLines,
    spillLines,
    lines: [...targetLines, ...spillLines].filter((l) => l.applyCents > 0),
    creditCents: remaining,
  };
}

async function writeAudit(tx, { landlordId, userId, workflowId, fromState, toState, reason, metadata, activity }) {
  await tx.workflowEvent.create({
    data: {
      landlordId,
      workflowType: 'RENT',
      workflowId,
      fromState: fromState || null,
      toState,
      actorType: 'LANDLORD',
      actorId: userId,
      reason: reason || null,
      metadata: metadata || undefined,
    },
  });
  if (activity) {
    await tx.activityLog.create({
      data: { landlordId, type: activity.type, title: activity.title, description: activity.description || null, entityId: workflowId },
    });
  }
}

function laterDate(a, b) {
  if (!a) return b;
  if (!b) return a;
  return a > b ? a : b;
}

/**
 * Record a reported payment and apply it. Replays (same landlord + idempotencyKey)
 * return the receipt already written instead of recording the money twice.
 */
async function recordReceiptTx(tx, input) {
  const {
    landlordId, userId, leaseId, amountCents, receivedDate, method = null, targetPeriods = [],
    note = null, source = 'ASSISTANT', idempotencyKey = null, replacesReceiptId = null, today, audit = {},
  } = input;

  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new LedgerError('INVALID_AMOUNT', 'A payment must be a positive amount.');
  }
  if (!D.isValidDateOnly(receivedDate)) throw new LedgerError('INVALID_DATE', 'That payment date is not a real date.');
  if (receivedDate > today) throw new LedgerError('FUTURE_DATE', 'A payment cannot be dated in the future.');
  if (targetPeriods.some((p) => !D.isValidPeriod(p))) throw new LedgerError('INVALID_PERIOD', 'That rental month is not valid.');

  await lockLeases(tx, [leaseId]);

  if (idempotencyKey) {
    const existing = await tx.rentReceipt.findUnique({
      where: { landlordId_idempotencyKey: { landlordId, idempotencyKey } },
    });
    if (existing) return { replayed: true, receiptId: existing.id };
  }

  const ledger = await loadLedger(tx, landlordId, leaseId);
  const plan = planAllocation({ ledger, amountCents, targetPeriods, currentPeriod: D.periodOf(today) });
  if (plan.targetLines.some((l) => l.beforeLease)) {
    throw new LedgerError('BEFORE_LEASE', 'That month is before the lease started.');
  }

  for (const line of plan.lines.filter((l) => l.isNew)) {
    const created = await tx.payment.create({
      data: {
        leaseId,
        tenantId: ledger.lease.tenantId,
        amount: fromCents(line.dueCents),
        amountPaid: 0,
        dueDate: D.toStoredDate(line.dueDate),
        status: chargeStatus({ dueCents: line.dueCents, paidCents: 0, dueDate: line.dueDate, today }),
        description: `Rent — ${D.periodLabel(line.period)}`,
      },
    });
    line.chargeId = created.id;
  }

  const receipt = await tx.rentReceipt.create({
    data: {
      landlordId,
      leaseId,
      tenantId: ledger.lease.tenantId,
      amount: fromCents(amountCents),
      receivedDate: D.toStoredDate(receivedDate),
      method,
      note,
      source,
      idempotencyKey,
      replacesReceiptId,
      createdByUserId: userId,
    },
  });

  const existingPaidDates = new Map(ledger.charges.map((c) => [c.id, c.paidDate]));
  for (const line of plan.lines) {
    await tx.paymentAllocation.create({
      data: { receiptId: receipt.id, paymentId: line.chargeId, amount: fromCents(line.applyCents) },
    });
    const paidDate = laterDate(existingPaidDates.get(line.chargeId) || null, receivedDate);
    await tx.payment.update({
      where: { id: line.chargeId },
      data: {
        amountPaid: fromCents(line.paidAfterCents),
        status: chargeStatus({ dueCents: line.dueCents, paidCents: line.paidAfterCents, dueDate: line.dueDate, today }),
        paidDate: D.toStoredDate(paidDate),
      },
    });
  }

  const tenantName = `${ledger.lease.tenant.firstName} ${ledger.lease.tenant.lastName}`;
  await writeAudit(tx, {
    landlordId,
    userId,
    workflowId: receipt.id,
    fromState: null,
    toState: 'RECORDED',
    reason: audit.reason || null,
    metadata: {
      ...audit.metadata,
      leaseId,
      amountCents,
      receivedDate,
      method,
      replacesReceiptId,
      allocations: plan.lines.map((l) => ({ period: l.period, chargeId: l.chargeId, appliedCents: l.applyCents, createdCharge: l.isNew })),
      creditCents: plan.creditCents,
    },
    activity: {
      type: replacesReceiptId ? 'PAYMENT_CORRECTED' : 'PAYMENT_RECORDED',
      title: replacesReceiptId ? `Payment corrected — ${tenantName}` : `Payment recorded — ${tenantName}`,
      description: `$${fromCents(amountCents).toFixed(2)} received ${receivedDate}`,
    },
  });

  return { replayed: false, receiptId: receipt.id, plan };
}

/** Recompute a charge after money is taken off it. */
async function restateCharge(tx, chargeId, removeCents, today) {
  const charge = await tx.payment.findUnique({ where: { id: chargeId }, include: CHARGE_ALLOCATIONS });
  const view = toChargeView(charge);
  const newPaidCents = Math.max(0, view.paidCents - removeCents);
  const latestActive = activeAllocations(charge)
    .map((a) => D.dateOnlyOf(a.receipt.receivedDate))
    .sort()
    .pop() || null;
  const legacyLeft = newPaidCents - view.allocatedCents;
  const paidDate = latestActive || (legacyLeft > 0 ? view.paidDate : null);
  const status = chargeStatus({ dueCents: view.dueCents, paidCents: newPaidCents, dueDate: view.dueDate, today });
  await tx.payment.update({
    where: { id: chargeId },
    data: { amountPaid: fromCents(newPaidCents), status, paidDate: paidDate ? D.toStoredDate(paidDate) : null },
  });
  return { chargeId, period: view.period, beforeCents: view.paidCents, afterCents: newPaidCents, status };
}

async function reverseReceiptTx(tx, { landlordId, userId, receiptId, reason, today, audit = {} }) {
  const receipt = await tx.rentReceipt.findFirst({ where: { id: receiptId, landlordId }, include: { tenant: true } });
  if (!receipt) throw new LedgerError('RECEIPT_NOT_FOUND', 'That payment was not found.', 404);
  await lockLeases(tx, [receipt.leaseId]);

  const claimed = await tx.rentReceipt.updateMany({
    where: { id: receiptId, landlordId, status: 'ACTIVE' },
    data: { status: 'REVERSED', reversedAt: new Date(), reversedByUserId: userId, reversalReason: reason },
  });
  if (claimed.count !== 1) throw new LedgerError('ALREADY_REVERSED', 'That payment has already been reversed.', 409);

  const allocations = await tx.paymentAllocation.findMany({ where: { receiptId } });
  const charges = [];
  for (const a of allocations) {
    charges.push(await restateCharge(tx, a.paymentId, toCents(a.amount), today));
  }

  const tenantName = `${receipt.tenant.firstName} ${receipt.tenant.lastName}`;
  await writeAudit(tx, {
    landlordId,
    userId,
    workflowId: receiptId,
    fromState: 'RECORDED',
    toState: 'REVERSED',
    reason,
    metadata: { ...audit.metadata, amountCents: toCents(receipt.amount), charges },
    activity: audit.silent ? null : {
      type: 'PAYMENT_REVERSED',
      title: `Payment reversed — ${tenantName}`,
      description: `$${receipt.amount.toFixed(2)} payment removed: ${reason}`,
    },
  });

  return { receiptId, leaseId: receipt.leaseId, charges };
}

/**
 * Replace a recorded payment with a corrected one: the original is reversed (kept,
 * marked REVERSED) and a new receipt pointing back at it is applied to the same months.
 */
async function correctReceiptTx(tx, { landlordId, userId, receiptId, newAmountCents = null, newMethod = null, newReceivedDate = null, idempotencyKey = null, today, audit = {} }) {
  const original = await tx.rentReceipt.findFirst({
    where: { id: receiptId, landlordId },
    include: { allocations: { include: { payment: true } } },
  });
  if (!original) throw new LedgerError('RECEIPT_NOT_FOUND', 'That payment was not found.', 404);
  await lockLeases(tx, [original.leaseId]);

  if (idempotencyKey) {
    const existing = await tx.rentReceipt.findUnique({ where: { landlordId_idempotencyKey: { landlordId, idempotencyKey } } });
    if (existing) return { replayed: true, receiptId: existing.id, originalReceiptId: receiptId };
  }

  const amountCents = newAmountCents ?? toCents(original.amount);
  const receivedDate = newReceivedDate ?? D.dateOnlyOf(original.receivedDate);
  const method = newMethod ?? original.method;
  const periods = [...new Set(original.allocations.map((a) => D.periodOf(a.payment.dueDate)))].sort();

  await reverseReceiptTx(tx, {
    landlordId, userId, receiptId, today,
    reason: audit.reason || 'Corrected by the landlord',
    audit: { metadata: { ...audit.metadata, correction: true }, silent: true },
  });

  const recorded = await recordReceiptTx(tx, {
    landlordId, userId, leaseId: original.leaseId, amountCents, receivedDate, method,
    targetPeriods: periods, note: original.note, source: original.source, idempotencyKey,
    replacesReceiptId: original.id, today,
    audit: { reason: audit.reason || 'Correction', metadata: { ...audit.metadata, correctionOf: original.id, previousAmountCents: toCents(original.amount) } },
  });
  return { ...recorded, originalReceiptId: receiptId };
}

async function loadChargeForLandlord(db, landlordId, chargeId) {
  return db.payment.findFirst({
    where: { id: chargeId, lease: { unit: { property: { landlordId } } } },
    include: { ...CHARGE_ALLOCATIONS, lease: { include: LEASE_INCLUDE } },
  });
}

/** Take off a charge the money that was marked paid outside the ledger (Stripe, manual edit). */
async function reverseLegacyPaymentTx(tx, { landlordId, userId, chargeId, reason, today, audit = {} }) {
  const located = await loadChargeForLandlord(tx, landlordId, chargeId);
  if (!located) throw new LedgerError('CHARGE_NOT_FOUND', 'That payment was not found.', 404);
  await lockLeases(tx, [located.leaseId]);
  const charge = await loadChargeForLandlord(tx, landlordId, chargeId);
  const view = toChargeView(charge);
  if (view.legacyPaidCents <= 0) {
    throw new LedgerError('NOTHING_TO_REVERSE', 'There is no payment on that charge to reverse.', 409);
  }

  const restated = await restateCharge(tx, chargeId, view.legacyPaidCents, today);
  const tenantName = `${charge.lease.tenant.firstName} ${charge.lease.tenant.lastName}`;
  await writeAudit(tx, {
    landlordId,
    userId,
    workflowId: `charge:${chargeId}`,
    fromState: view.status,
    toState: restated.status,
    reason,
    metadata: { ...audit.metadata, legacy: true, removedCents: view.legacyPaidCents, before: { paidCents: view.paidCents, status: view.status }, after: { paidCents: restated.afterCents, status: restated.status } },
    activity: audit.silent ? null : {
      type: 'PAYMENT_REVERSED',
      title: `Payment reversed — ${tenantName}`,
      description: `$${fromCents(view.legacyPaidCents).toFixed(2)} removed from ${D.periodLabel(view.period)}: ${reason}`,
    },
  });
  return { chargeId, leaseId: charge.leaseId, period: view.period, removedCents: view.legacyPaidCents, charge: restated };
}

/** Correct money marked paid outside the ledger: remove it and record the right amount as a receipt. */
async function correctLegacyPaymentTx(tx, { landlordId, userId, chargeId, newAmountCents, newMethod = null, newReceivedDate = null, idempotencyKey = null, today, audit = {} }) {
  const located = await loadChargeForLandlord(tx, landlordId, chargeId);
  if (!located) throw new LedgerError('CHARGE_NOT_FOUND', 'That payment was not found.', 404);
  await lockLeases(tx, [located.leaseId]);

  if (idempotencyKey) {
    const existing = await tx.rentReceipt.findUnique({ where: { landlordId_idempotencyKey: { landlordId, idempotencyKey } } });
    if (existing) return { replayed: true, receiptId: existing.id };
  }

  const view = toChargeView(located);
  const amountCents = newAmountCents ?? view.legacyPaidCents;
  const receivedDate = newReceivedDate ?? (view.paidDate && view.paidDate <= today ? view.paidDate : today);
  await reverseLegacyPaymentTx(tx, {
    landlordId, userId, chargeId, today,
    reason: audit.reason || 'Corrected by the landlord',
    audit: { metadata: { ...audit.metadata, correction: true }, silent: true },
  });
  return recordReceiptTx(tx, {
    landlordId, userId, leaseId: located.leaseId, amountCents, receivedDate, method: newMethod,
    targetPeriods: [view.period], idempotencyKey, today,
    audit: { reason: audit.reason || 'Correction', metadata: { ...audit.metadata, correctionOfCharge: chargeId, previousAmountCents: view.legacyPaidCents } },
  });
}

/** Everything a confirmation card needs to show about one receipt. */
async function describeReceipt(db, landlordId, receiptId) {
  const r = await db.rentReceipt.findFirst({
    where: { id: receiptId, landlordId },
    include: {
      tenant: true,
      lease: { include: { unit: { include: { property: true } } } },
      allocations: { include: { payment: true } },
    },
  });
  if (!r) return null;
  const allocations = r.allocations
    .map((a) => ({
      chargeId: a.paymentId,
      period: D.periodOf(a.payment.dueDate),
      appliedCents: toCents(a.amount),
      chargeDueCents: toCents(a.payment.amount),
      chargePaidCents: toCents(a.payment.amountPaid),
      chargeStatus: a.payment.status,
    }))
    .sort((a, b) => D.comparePeriods(a.period, b.period));
  const amountCents = toCents(r.amount);
  return {
    id: r.id,
    status: r.status,
    amountCents,
    receivedDate: D.dateOnlyOf(r.receivedDate),
    method: r.method,
    note: r.note,
    replacesReceiptId: r.replacesReceiptId,
    createdAt: r.createdAt,
    tenant: { id: r.tenantId, name: `${r.tenant.firstName} ${r.tenant.lastName}` },
    lease: {
      id: r.leaseId,
      unitName: r.lease.unit.name,
      propertyName: r.lease.unit.property.name,
      monthlyRentCents: toCents(r.lease.monthlyRent),
    },
    allocations,
    unappliedCents: Math.max(0, amountCents - allocations.reduce((s, a) => s + a.appliedCents, 0)),
  };
}

/** Balance owed through the current month, plus credit on file. */
async function getBalance(db, landlordId, leaseId, { today }) {
  const ledger = await loadLedger(db, landlordId, leaseId);
  const currentPeriod = D.periodOf(today);
  const lines = ledger.charges
    .filter((c) => c.period <= currentPeriod && (c.outstandingCents > 0 || c.paidAmountUnknown))
    .map((c) => ({ ...c, notYetBilled: false }));
  const billedCurrent = ledger.charges.some((c) => c.period === currentPeriod);
  if (!billedCurrent && ledger.lease.status === 'ACTIVE' && periodInTerm(currentPeriod, ledger.lease)) {
    const dueDate = D.dateOnlyOf(D.dueDateFor(currentPeriod, ledger.dueDay));
    lines.push({
      id: null,
      period: currentPeriod,
      dueDate,
      dueCents: ledger.monthlyRentCents,
      paidCents: 0,
      outstandingCents: ledger.monthlyRentCents,
      status: chargeStatus({ dueCents: ledger.monthlyRentCents, paidCents: 0, dueDate, today }),
      notYetBilled: true,
      paidAmountUnknown: false,
    });
  }
  lines.sort((a, b) => D.comparePeriods(a.period, b.period));
  return {
    ledger,
    lines,
    totalOutstandingCents: lines.reduce((s, l) => s + l.outstandingCents, 0),
    creditCents: ledger.creditCents,
  };
}

/** Leases relevant to a month: active ones, plus any with a charge on or before it. */
async function loadLeasesForPeriod(db, landlordId, period) {
  const before = new Date(`${D.addMonths(period, 1)}-01T00:00:00.000Z`);
  return db.lease.findMany({
    where: {
      unit: { property: { landlordId } },
      OR: [{ status: 'ACTIVE' }, { payments: { some: { dueDate: { lt: before } } } }],
    },
    include: {
      ...LEASE_INCLUDE,
      payments: { where: { dueDate: { lt: before } }, include: CHARGE_ALLOCATIONS, orderBy: { dueDate: 'asc' } },
    },
  });
}

function monthPosition(lease, period, today) {
  const charges = lease.payments.map(toChargeView);
  const inPeriod = charges.filter((c) => c.period === period);
  let dueCents;
  let paidCents;
  let notYetBilled = false;
  let dueDate;
  if (inPeriod.length) {
    dueCents = inPeriod.reduce((s, c) => s + c.dueCents, 0);
    paidCents = inPeriod.reduce((s, c) => s + Math.min(c.paidCents, c.dueCents), 0);
    dueDate = inPeriod[0].dueDate;
  } else if (lease.status === 'ACTIVE' && periodInTerm(period, lease)) {
    dueCents = toCents(lease.monthlyRent);
    paidCents = 0;
    notYetBilled = true;
    dueDate = D.dateOnlyOf(D.dueDateFor(period, dueDayFor(lease, lease.payments)));
  } else {
    dueCents = 0;
    paidCents = 0;
  }
  const arrears = charges
    .filter((c) => c.period < period && c.outstandingCents > 0)
    .map((c) => ({ period: c.period, outstandingCents: c.outstandingCents }));
  const owingCents = Math.max(0, dueCents - paidCents);
  const status = dueCents === 0 ? null
    : owingCents === 0 ? 'PAID'
      : paidCents > 0 ? 'PARTIAL'
        : dueDate && dueDate < today ? 'OVERDUE' : 'PENDING';
  return { dueCents, paidCents, owingCents, arrears, notYetBilled, dueDate, status, paidAmountUnknown: inPeriod.some((c) => c.paidAmountUnknown) };
}

/** Tenants who still owe for `period` (or earlier months), largest balance first. */
async function listUnpaid(db, landlordId, { period, today }) {
  const leases = await loadLeasesForPeriod(db, landlordId, period);
  const rows = [];
  for (const lease of leases) {
    const pos = monthPosition(lease, period, today);
    const arrearsCents = pos.arrears.reduce((s, a) => s + a.outstandingCents, 0);
    const totalOwingCents = pos.owingCents + arrearsCents;
    if (totalOwingCents <= 0 && !pos.paidAmountUnknown) continue;
    rows.push({
      leaseId: lease.id,
      tenantId: lease.tenantId,
      tenantName: `${lease.tenant.firstName} ${lease.tenant.lastName}`,
      unitName: lease.unit.name,
      propertyName: lease.unit.property.name,
      periodOwingCents: pos.owingCents,
      periodPaidCents: pos.paidCents,
      periodDueCents: pos.dueCents,
      arrears: pos.arrears,
      totalOwingCents,
      status: pos.status,
      dueDate: pos.dueDate,
      notYetBilled: pos.notYetBilled,
      paidAmountUnknown: pos.paidAmountUnknown,
    });
  }
  rows.sort((a, b) => b.totalOwingCents - a.totalOwingCents || a.tenantName.localeCompare(b.tenantName));
  return rows;
}

/** Rent due vs collected for one month, across the landlord's leases. */
async function paymentSummary(db, landlordId, { period, today }) {
  const leases = await loadLeasesForPeriod(db, landlordId, period);
  const summary = {
    period, dueCents: 0, collectedCents: 0, outstandingCents: 0,
    tenantsPaid: 0, tenantsPartial: 0, tenantsUnpaid: 0, arrearsCents: 0,
  };
  for (const lease of leases) {
    const pos = monthPosition(lease, period, today);
    summary.arrearsCents += pos.arrears.reduce((s, a) => s + a.outstandingCents, 0);
    if (pos.dueCents === 0) continue;
    summary.dueCents += pos.dueCents;
    summary.collectedCents += pos.paidCents;
    summary.outstandingCents += pos.owingCents;
    if (pos.owingCents === 0) summary.tenantsPaid += 1;
    else if (pos.paidCents > 0) summary.tenantsPartial += 1;
    else summary.tenantsUnpaid += 1;
  }
  summary.collectionRate = summary.dueCents ? summary.collectedCents / summary.dueCents : 0;
  return summary;
}

/**
 * Active receipts on this lease that look like the same payment: same amount within
 * three days of `receivedDate`, or anything recorded in the last 15 minutes.
 */
async function findPossibleDuplicates(db, landlordId, leaseId, { amountCents, receivedDate, now = new Date() }) {
  const since = new Date(now.getTime() - 45 * 86400000);
  const recent = await db.rentReceipt.findMany({
    where: { landlordId, leaseId, status: 'ACTIVE', createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
  });
  const day = (s) => Date.parse(`${s}T00:00:00Z`) / 86400000;
  return recent.filter((r) => {
    const sameAmount = toCents(r.amount) === amountCents;
    const near = Math.abs(day(D.dateOnlyOf(r.receivedDate)) - day(receivedDate)) <= 3;
    const justNow = now.getTime() - new Date(r.createdAt).getTime() < 15 * 60000;
    return (sameAmount && near) || justNow;
  });
}

/**
 * The tenant's most recent payment on this lease: an active receipt, or money marked
 * paid on a charge outside the ledger, whichever is later.
 */
async function findLastPayment(db, landlordId, leaseId) {
  const receipt = await db.rentReceipt.findFirst({
    where: { landlordId, leaseId, status: 'ACTIVE' },
    orderBy: [{ receivedDate: 'desc' }, { createdAt: 'desc' }],
  });
  const charges = await db.payment.findMany({
    where: { leaseId, lease: { unit: { property: { landlordId } } }, amountPaid: { gt: 0 } },
    include: CHARGE_ALLOCATIONS,
    orderBy: [{ paidDate: 'desc' }, { dueDate: 'desc' }],
  });
  const legacy = charges.map(toChargeView).find((c) => c.legacyPaidCents > 0) || null;

  if (receipt && (!legacy || D.dateOnlyOf(receipt.receivedDate) >= (legacy.paidDate || legacy.dueDate))) {
    return { kind: 'receipt', receiptId: receipt.id, amountCents: toCents(receipt.amount), receivedDate: D.dateOnlyOf(receipt.receivedDate), method: receipt.method };
  }
  if (legacy) {
    return { kind: 'legacy', chargeId: legacy.id, amountCents: legacy.legacyPaidCents, receivedDate: legacy.paidDate || legacy.dueDate, period: legacy.period, method: null };
  }
  return null;
}

module.exports = {
  LedgerError,
  runInTransaction,
  lockLeases,
  loadLedger,
  planAllocation,
  chargeStatus,
  periodInTerm,
  periodBeforeLease,
  toChargeView,
  recordReceiptTx,
  reverseReceiptTx,
  correctReceiptTx,
  reverseLegacyPaymentTx,
  correctLegacyPaymentTx,
  describeReceipt,
  getBalance,
  listUnpaid,
  paymentSummary,
  findPossibleDuplicates,
  findLastPayment,
};
