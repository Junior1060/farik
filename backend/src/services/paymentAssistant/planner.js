// Structured command validation. Turns an interpreted instruction plus a resolved
// tenant into a typed, fully resolved command (cents, calendar days, lease id) and a
// list of reasons the landlord must confirm before it runs. Amounts for "paid in
// full" and "half their rent" come from the lease and the ledger, never from the
// model. Nothing here writes to the database.
const prisma = require('../../lib/prisma');
const ledger = require('../payments/ledgerService');
const D = require('../payments/dates');
const { toCents, formatMoney } = require('../payments/money');
const { validateToolArgs } = require('./tools');

const labelList = (periods) => {
  const labels = periods.map(D.periodLabel);
  if (labels.length <= 1) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
};

// Issues that can only appear because the ledger changed after the landlord saw the
// confirmation; finding a new one of these on confirm means showing it again.
const STATE_DEPENDENT = ['ALREADY_PAID', 'OVERPAYMENT', 'POSSIBLE_DUPLICATE', 'OUTSIDE_LEASE', 'PAID_UNKNOWN', 'OLDEST_FIRST'];

function previewLines(plan, today) {
  return plan.lines.map((l) => ({
    period: l.period,
    periodLabel: D.periodLabel(l.period),
    appliedCents: l.applyCents,
    dueCents: l.dueCents,
    remainingCents: Math.max(0, l.dueCents - l.paidAfterCents),
    statusAfter: ledger.chargeStatus({ dueCents: l.dueCents, paidCents: l.paidAfterCents, dueDate: l.dueDate, today }),
    newCharge: l.isNew,
  }));
}

/**
 * @param {object} ctx { landlordId, today, db? }
 * @param {object} input
 *   candidate  resolved tenant/lease (tenantResolver)
 *   draft      { amount: {kind,value,fraction}, periods: ['YYYY-MM'], receivedDate, method, relayedTenantClaim, spokenName }
 *   source     'ai' | 'parser'
 * @returns {Promise<object>} one of
 *   { status: 'ask', missing: ['amount'] }
 *   { status: 'nothing_due', periods, ledger }
 *   { status: 'blocked', code, message }
 *   { status: 'ready', command, preview, issues }
 */
async function planRecord(ctx, { candidate, draft, source }) {
  const db = ctx.db || prisma;
  const led = await ledger.loadLedger(db, ctx.landlordId, candidate.leaseId);
  const currentPeriod = D.periodOf(ctx.today);
  const firstName = candidate.firstName || candidate.name.split(' ')[0];
  let periods = [...new Set(draft.periods || [])].sort();
  let defaultedPeriod = false;
  let amountCents;

  if (draft.receivedDate > ctx.today) {
    return { status: 'blocked', code: 'FUTURE_DATE', message: `${D.formatDateLabel(draft.receivedDate)} is in the future. I can only record payments that have already arrived.` };
  }

  const probe = (targets) => ledger.planAllocation({ ledger: led, amountCents: 0, targetPeriods: targets, currentPeriod });
  const beforeLease = (lines) => lines.find((l) => l.beforeLease);

  switch (draft.amount.kind) {
    case 'unspecified':
      return { status: 'ask', missing: ['amount'] };
    case 'exact':
      amountCents = toCents(draft.amount.value);
      break;
    case 'fraction':
      amountCents = Math.round(led.monthlyRentCents * draft.amount.fraction);
      break;
    case 'full': {
      if (!periods.length) {
        const first = probe([]).targetLines.find((l) => l.outstandingBeforeCents > 0);
        if (!first) return { status: 'nothing_due', periods: [currentPeriod], ledger: led };
        periods = [first.period];
        defaultedPeriod = true;
      }
      const targetLines = probe(periods).targetLines;
      const early = beforeLease(targetLines);
      if (early) {
        return { status: 'blocked', code: 'BEFORE_LEASE', message: `${D.periodLabel(early.period)} is before ${candidate.name}'s lease started (${D.formatDateLabel(D.dateOnlyOf(led.lease.startDate))}).` };
      }
      amountCents = targetLines.reduce((s, l) => s + l.outstandingBeforeCents, 0);
      if (amountCents <= 0) return { status: 'nothing_due', periods, ledger: led };
      break;
    }
    default:
      return { status: 'ask', missing: ['amount'] };
  }

  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    return { status: 'blocked', code: 'INVALID_AMOUNT', message: 'The amount has to be more than $0.' };
  }

  const plan = ledger.planAllocation({ ledger: led, amountCents, targetPeriods: periods, currentPeriod });
  const early = beforeLease(plan.targetLines);
  if (early) {
    return { status: 'blocked', code: 'BEFORE_LEASE', message: `${D.periodLabel(early.period)} is before ${candidate.name}'s lease started (${D.formatDateLabel(D.dateOnlyOf(led.lease.startDate))}).` };
  }

  const issues = [];
  const add = (code, message) => issues.push({ code, message });
  const targetTouched = [...new Set(plan.targetLines.filter((l) => l.applyCents > 0).map((l) => l.period))];
  const allTouched = [...new Set(plan.lines.map((l) => l.period))];

  const outside = [...new Set(plan.lines.filter((l) => l.isNew && !l.inTerm).map((l) => l.period))];
  if (outside.length) {
    add('OUTSIDE_LEASE', `${labelList(outside)} ${outside.length > 1 ? 'fall' : 'falls'} after ${candidate.name}'s lease ends (${D.formatDateLabel(D.dateOnlyOf(led.lease.endDate))}).`);
  }
  const farAhead = plan.targetLines.filter((l) => D.monthsBetween(currentPeriod, l.period) > 2).map((l) => l.period);
  if (farAhead.length) add('FAR_FUTURE', `${labelList([...new Set(farAhead)])} is more than two months ahead.`);

  if (plan.explicit && plan.targetLines.length && plan.targetLines.every((l) => l.outstandingBeforeCents === 0)) {
    add('ALREADY_PAID', `${labelList(periods)} ${periods.length > 1 ? 'are' : 'is'} already paid in full for ${candidate.name}.`);
  }
  if (plan.spillLines.length || plan.creditCents > 0) {
    const owed = plan.targetLines.reduce((s, l) => s + l.outstandingBeforeCents, 0);
    const parts = [];
    if (plan.spillLines.length) {
      const spillCents = plan.spillLines.reduce((s, l) => s + l.applyCents, 0);
      parts.push(`${formatMoney(spillCents)} goes to ${labelList([...new Set(plan.spillLines.map((l) => l.period))])}`);
    }
    if (plan.creditCents > 0) parts.push(`${formatMoney(plan.creditCents)} stays on the lease as credit`);
    add('OVERPAYMENT', `That is ${formatMoney(amountCents - owed)} more than what's owed${owed ? ` (${formatMoney(owed)})` : ''}: ${parts.join(' and ')}.`);
  }
  if (defaultedPeriod && periods[0] !== currentPeriod) {
    add('OLDEST_FIRST', `${firstName} still owes for ${D.periodLabel(periods[0])}, so this goes to that month first. Say which month if you meant another.`);
  } else if (!plan.explicit && (targetTouched.length > 1 || (targetTouched.length === 1 && targetTouched[0] !== currentPeriod))) {
    add('OLDEST_FIRST', `${firstName} has an older balance, so this is applied oldest month first (${labelList(targetTouched)}).`);
  }
  const unknown = plan.targetLines.filter((l) => l.paidAmountUnknown).map((l) => l.period);
  if (unknown.length) {
    add('PAID_UNKNOWN', `${labelList(unknown)} is marked partially paid, but the amount already paid was never recorded, so the full rent is treated as owing.`);
  }

  const receivedDate = draft.receivedDate;
  const duplicates = await ledger.findPossibleDuplicates(db, ctx.landlordId, candidate.leaseId, { amountCents, receivedDate });
  if (duplicates.length) {
    const d = duplicates[0];
    add('POSSIBLE_DUPLICATE', `A ${formatMoney(toCents(d.amount))} payment from ${candidate.name} dated ${D.formatDateLabel(D.dateOnlyOf(d.receivedDate))} is already recorded. Is this a second payment?`);
  }
  if (draft.relayedTenantClaim) {
    add('TENANT_CLAIM', `This reads like ${firstName}'s own word that they paid. A tenant's message is not proof of payment; only record it once you have the money.`);
  }
  if (candidate.matchType === 'fuzzy') {
    add('NAME_MATCH', `I matched "${draft.spokenName || 'that name'}" to ${candidate.name}.`);
  }
  if (candidate.leaseStatus && candidate.leaseStatus !== 'ACTIVE') {
    add('INACTIVE_LEASE', `${candidate.name}'s lease for ${candidate.unitName} is ${candidate.leaseStatus.toLowerCase()}.`);
  }
  if (allTouched.length > 3) add('MANY_MONTHS', `This is applied across ${allTouched.length} months.`);
  if (amountCents > 3 * led.monthlyRentCents) add('LARGE_AMOUNT', `${formatMoney(amountCents)} is more than three months of rent.`);
  if (D.monthsBetween(D.periodOf(receivedDate), currentPeriod) > 6) add('OLD_DATE', `The payment date, ${D.formatDateLabel(receivedDate)}, is more than six months ago.`);
  if (source === 'parser') {
    add('BASIC_PARSER', 'The AI interpreter is unavailable right now, so I read your message with basic matching. Please check the details.');
  }

  const command = validateToolArgs('record_payment', {
    leaseId: candidate.leaseId,
    amountCents,
    receivedDate,
    method: draft.method || null,
    periods: plan.explicit ? periods : [],
    note: null,
  });

  return {
    status: 'ready',
    command,
    issues,
    preview: {
      tenantName: candidate.name,
      unitName: candidate.unitName,
      propertyName: candidate.propertyName,
      leaseId: candidate.leaseId,
      amountCents,
      receivedDate,
      method: command.method,
      lines: previewLines(plan, ctx.today),
      creditCents: plan.creditCents,
    },
  };
}

/** Re-check a stored record command against the ledger as it is now. */
async function revalidateRecord(ctx, { command, candidate, acknowledged = [] }) {
  const result = await planRecord(ctx, {
    candidate,
    draft: {
      amount: { kind: 'exact', value: command.amountCents / 100, fraction: null },
      periods: command.periods,
      receivedDate: command.receivedDate,
      method: command.method,
      relayedTenantClaim: false,
    },
    source: 'ai',
  });
  if (result.status !== 'ready') return { ok: false, result };
  const fresh = result.issues.filter((i) => STATE_DEPENDENT.includes(i.code) && !acknowledged.includes(i.code));
  return { ok: fresh.length === 0, result, fresh };
}

/**
 * The payment a correction or reversal is about: the receipt this conversation just
 * recorded, or the tenant's most recent payment.
 */
async function findPaymentTarget(ctx, { candidate = null, receiptId = null }) {
  const db = ctx.db || prisma;
  if (receiptId) {
    const receipt = await ledger.describeReceipt(db, ctx.landlordId, receiptId);
    if (receipt && receipt.status === 'ACTIVE') return { kind: 'receipt', receipt };
  }
  if (!candidate) return null;
  const last = await ledger.findLastPayment(db, ctx.landlordId, candidate.leaseId);
  if (!last) return null;
  if (last.kind === 'receipt') {
    return { kind: 'receipt', receipt: await ledger.describeReceipt(db, ctx.landlordId, last.receiptId) };
  }
  return {
    kind: 'legacy',
    legacy: {
      chargeId: last.chargeId,
      amountCents: last.amountCents,
      receivedDate: last.receivedDate,
      period: last.period,
      tenant: { id: candidate.tenantId, name: candidate.name },
      lease: { id: candidate.leaseId, unitName: candidate.unitName, propertyName: candidate.propertyName },
    },
  };
}

function describeTarget(target) {
  if (target.kind === 'receipt') {
    const r = target.receipt;
    return {
      tenantName: r.tenant.name,
      unitName: r.lease.unitName,
      propertyName: r.lease.propertyName,
      leaseId: r.lease.id,
      amountCents: r.amountCents,
      method: r.method,
      receivedDate: r.receivedDate,
      periods: r.allocations.map((a) => a.period),
    };
  }
  const l = target.legacy;
  return {
    tenantName: l.tenant.name,
    unitName: l.lease.unitName,
    propertyName: l.lease.propertyName,
    leaseId: l.lease.id,
    amountCents: l.amountCents,
    method: null,
    receivedDate: l.receivedDate,
    periods: [l.period],
  };
}

/**
 * @param changes { amountCents, method, receivedDate } — already resolved, any may be null
 */
function planCorrection(ctx, target, changes) {
  const before = describeTarget(target);
  const newAmountCents = changes.amountCents ?? null;
  const newMethod = changes.method ?? null;
  const newReceivedDate = changes.receivedDate ?? null;
  if (newAmountCents === null && newMethod === null && newReceivedDate === null) return { status: 'ask', before };
  if (newReceivedDate && newReceivedDate > ctx.today) {
    return { status: 'blocked', code: 'FUTURE_DATE', message: `${D.formatDateLabel(newReceivedDate)} is in the future.` };
  }
  const unchanged = (newAmountCents === null || newAmountCents === before.amountCents)
    && (newMethod === null || newMethod === before.method)
    && (newReceivedDate === null || newReceivedDate === before.receivedDate);
  if (unchanged) return { status: 'no_change', before };

  const command = validateToolArgs('correct_payment', {
    receiptId: target.kind === 'receipt' ? target.receipt.id : null,
    chargeId: target.kind === 'legacy' ? target.legacy.chargeId : null,
    newAmountCents,
    newMethod,
    newReceivedDate,
  });
  return {
    status: 'ready',
    command,
    preview: {
      ...before,
      before,
      after: {
        amountCents: newAmountCents ?? before.amountCents,
        method: newMethod ?? before.method,
        receivedDate: newReceivedDate ?? before.receivedDate,
      },
      legacy: target.kind === 'legacy',
    },
  };
}

function planReversal(target) {
  const before = describeTarget(target);
  const command = validateToolArgs('reverse_payment', {
    receiptId: target.kind === 'receipt' ? target.receipt.id : null,
    chargeId: target.kind === 'legacy' ? target.legacy.chargeId : null,
    reason: 'Reversed by the landlord from the payment assistant',
  });
  return { status: 'ready', command, preview: { ...before, legacy: target.kind === 'legacy' } };
}

module.exports = { planRecord, revalidateRecord, findPaymentTarget, planCorrection, planReversal, labelList, STATE_DEPENDENT };
