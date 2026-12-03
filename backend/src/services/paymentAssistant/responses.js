// Conversational response generation. Every sentence and card here is built from
// database results by template — the model never writes what the landlord reads, so
// the assistant cannot claim a payment was recorded unless the ledger returned one.
const D = require('../payments/dates');
const { formatMoney } = require('../payments/money');
const { METHOD_LABELS } = require('./text');
const { labelList } = require('./planner');

const methodLabel = (m) => (m ? METHOD_LABELS[m] || m : 'Not specified');
const unitLine = (unitName, propertyName) => [unitName, propertyName].filter(Boolean).join(' · ');

function paymentStatusLabel(lines, unappliedCents) {
  if (!lines.length) return unappliedCents > 0 ? 'Held as credit' : 'Recorded';
  if (lines.every((l) => l.chargeStatus === 'PAID')) return 'Paid';
  return 'Partially paid';
}

function recordedCard(receipt, { replayed = false } = {}) {
  const lines = receipt.allocations.map((a) => ({
    period: a.period,
    periodLabel: D.periodLabel(a.period),
    appliedCents: a.appliedCents,
    remainingCents: Math.max(0, a.chargeDueCents - a.chargePaidCents),
    chargeStatus: a.chargeStatus,
  }));
  return {
    type: 'payment_recorded',
    receiptId: receipt.id,
    receiptStatus: receipt.status,
    replayed,
    corrected: Boolean(receipt.replacesReceiptId),
    tenantName: receipt.tenant.name,
    unitName: receipt.lease.unitName,
    propertyName: receipt.lease.propertyName,
    amountCents: receipt.amountCents,
    receivedDate: receipt.receivedDate,
    receivedDateLabel: D.formatDateLabel(receipt.receivedDate),
    method: receipt.method,
    methodLabel: methodLabel(receipt.method),
    periodLabel: labelList(lines.map((l) => l.period)) || '—',
    lines,
    creditCents: receipt.unappliedCents,
    statusLabel: paymentStatusLabel(lines, receipt.unappliedCents),
    chargeIds: receipt.allocations.map((a) => a.chargeId),
    tenantFilter: receipt.tenant.name,
  };
}

function recordedSentence(receipt) {
  const name = receipt.tenant.name;
  const lines = receipt.allocations;
  const amount = formatMoney(receipt.amountCents);
  const method = receipt.method ? ` ${METHOD_LABELS[receipt.method].toLowerCase()}` : '';
  const months = labelList(lines.map((l) => l.period));
  const open = lines.filter((l) => l.chargePaidCents < l.chargeDueCents);
  let tail;
  if (!lines.length) tail = `It is held as credit on ${name.split(' ')[0]}'s lease.`;
  else if (!open.length) tail = lines.length > 1 ? `${months} are paid in full.` : `${months} is paid in full.`;
  else tail = open.map((l) => `${formatMoney(l.chargeDueCents - l.chargePaidCents)} is still owing for ${D.periodLabel(l.period)}`).join('; ') + '.';
  const credit = receipt.unappliedCents > 0 && lines.length ? ` ${formatMoney(receipt.unappliedCents)} stays on the lease as credit.` : '';
  return `${amount}${method} from ${name}${months ? ` for ${months}` : ''}. ${tail}${credit}`;
}

function recorded(receipts, { replayed = false, lead = null } = {}) {
  const intro = lead || (replayed ? 'That payment was already recorded:' : 'Payment recorded.');
  const text = receipts.length === 1
    ? `${intro} ${recordedSentence(receipts[0])}`
    : `${intro} ${receipts.length} payments saved.\n${receipts.map((r) => `• ${recordedSentence(r)}`).join('\n')}`;
  return { text, cards: receipts.map((r) => recordedCard(r, { replayed })) };
}

function recordConfirmationCard(action, items) {
  const issues = [...new Map(items.flatMap((i) => i.plan.issues).map((x) => [x.code + x.message, x])).values()];
  const records = items.map(({ plan }) => {
    const p = plan.preview;
    return {
      tenantName: p.tenantName,
      unitName: p.unitName,
      propertyName: p.propertyName,
      amountCents: p.amountCents,
      receivedDateLabel: D.formatDateLabel(p.receivedDate),
      methodLabel: methodLabel(p.method),
      periodLabel: labelList([...new Set(p.lines.map((l) => l.period))]) || 'Held as credit',
      lines: p.lines,
      creditCents: p.creditCents,
    };
  });
  return {
    type: 'confirmation',
    actionId: action.id,
    kind: 'RECORD_PAYMENT',
    actionStatus: 'PENDING',
    title: items.length > 1 ? `Record ${items.length} payments?` : 'Record this payment?',
    records,
    warnings: issues.map((i) => i.message),
    confirmLabel: items.length > 1 ? `Record ${items.length} payments` : 'Record payment',
    expiresAt: action.expiresAt,
  };
}

function recordConfirmation(action, items, { lead = null } = {}) {
  const card = recordConfirmationCard(action, items);
  const reason = card.warnings.length ? ' A few things to check first.' : '';
  const text = lead || (items.length > 1
    ? `I've prepared ${items.length} payments. Please confirm before I record them.${reason}`
    : `Please confirm before I record ${formatMoney(items[0].plan.preview.amountCents)} from ${items[0].plan.preview.tenantName}.${reason}`);
  return { text, cards: [card] };
}

function correctionConfirmation(action, preview) {
  const { before, after } = preview;
  const changes = [];
  if (after.amountCents !== before.amountCents) changes.push(`amount ${formatMoney(before.amountCents)} → ${formatMoney(after.amountCents)}`);
  if (after.method !== before.method) changes.push(`method ${methodLabel(before.method)} → ${methodLabel(after.method)}`);
  if (after.receivedDate !== before.receivedDate) changes.push(`date ${D.formatDateLabel(before.receivedDate)} → ${D.formatDateLabel(after.receivedDate)}`);
  return {
    text: `Correct ${preview.tenantName}'s payment (${changes.join(', ')})? The original entry stays in the history, marked as corrected.`,
    cards: [{
      type: 'confirmation',
      actionId: action.id,
      kind: 'CORRECT_PAYMENT',
      actionStatus: 'PENDING',
      title: 'Correct this payment?',
      fields: [
        { label: 'Tenant', value: preview.tenantName },
        { label: 'Property', value: unitLine(preview.unitName, preview.propertyName) },
        { label: 'Rental period', value: labelList(before.periods) || '—' },
        { label: 'Amount', value: formatMoney(before.amountCents), newValue: after.amountCents !== before.amountCents ? formatMoney(after.amountCents) : null },
        { label: 'Method', value: methodLabel(before.method), newValue: after.method !== before.method ? methodLabel(after.method) : null },
        { label: 'Date received', value: D.formatDateLabel(before.receivedDate), newValue: after.receivedDate !== before.receivedDate ? D.formatDateLabel(after.receivedDate) : null },
      ],
      warnings: preview.legacy ? ['This payment was marked paid outside the assistant. Correcting it records the new amount as a payment from the assistant.'] : [],
      confirmLabel: 'Correct payment',
      danger: false,
      expiresAt: action.expiresAt,
    }],
  };
}

function reversalConfirmation(action, preview) {
  return {
    text: `Reverse ${preview.tenantName}'s ${formatMoney(preview.amountCents)} payment from ${D.formatDateLabel(preview.receivedDate)}? ${labelList(preview.periods) || 'The rent'} will show as owing again.`,
    cards: [{
      type: 'confirmation',
      actionId: action.id,
      kind: 'REVERSE_PAYMENT',
      actionStatus: 'PENDING',
      title: 'Reverse this payment?',
      fields: [
        { label: 'Tenant', value: preview.tenantName },
        { label: 'Property', value: unitLine(preview.unitName, preview.propertyName) },
        { label: 'Amount', value: formatMoney(preview.amountCents) },
        { label: 'Rental period', value: labelList(preview.periods) || '—' },
        { label: 'Method', value: methodLabel(preview.method) },
        { label: 'Date received', value: D.formatDateLabel(preview.receivedDate) },
      ],
      warnings: [],
      confirmLabel: 'Reverse payment',
      danger: true,
      expiresAt: action.expiresAt,
    }],
  };
}

function reversed({ tenantName, amountCents, periods, receiptId = null, chargeId = null }) {
  const months = labelList(periods);
  return {
    text: `Reversed. ${tenantName}'s ${formatMoney(amountCents)} payment has been removed${months ? ` and ${months} ${periods.length > 1 ? 'show' : 'shows'} the balance owing again` : ''}. The entry stays in the payment history.`,
    cards: [{ type: 'payment_reversed', receiptId, chargeId, tenantName, amountCents, periodLabel: months || '—', tenantFilter: tenantName }],
  };
}

function corrected(receipt, previousAmountCents) {
  const r = recorded([receipt], { lead: 'Correction saved.' });
  if (previousAmountCents !== null && previousAmountCents !== receipt.amountCents) {
    r.text = `Correction saved. ${receipt.tenant.name}'s payment is now ${formatMoney(receipt.amountCents)} (was ${formatMoney(previousAmountCents)}). ${recordedSentence(receipt).split('. ').slice(1).join('. ')}`;
  }
  return r;
}

function candidateOption(c, i) {
  const detail = unitLine(c.unitName, c.propertyName) + (c.leaseStatus && c.leaseStatus !== 'ACTIVE' ? ` (${c.leaseStatus.toLowerCase()} lease)` : '');
  return {
    index: i + 1,
    leaseId: c.leaseId,
    tenantId: c.tenantId,
    name: c.name,
    firstName: c.firstName,
    lastName: c.lastName,
    unitName: c.unitName,
    propertyName: c.propertyName,
    label: `${c.name} — ${detail}`,
    detail,
  };
}

function chooseTenant(options, { spoken = null, conflict = false } = {}) {
  const question = conflict
    ? `${spoken ? `"${spoken}"` : 'That'} doesn't match the unit you mentioned. Which tenant do you mean?`
    : options.every((o) => o.tenantId === options[0].tenantId)
      ? `${options[0].name} has more than one active lease. Which unit is this for?`
      : `I found ${options.length} tenants matching ${spoken ? `"${spoken}"` : 'that'}. Which one do you mean?`;
  return {
    text: question,
    cards: [{ type: 'clarification', question, options: options.map((o) => ({ index: o.index, label: o.name, detail: o.detail, reply: `${o.name} (${o.unitName})` })) }],
  };
}

function tenantNotFound(spoken, suggestions = []) {
  if (suggestions.length) {
    const question = `I couldn't find a tenant called "${spoken}". Did you mean one of these?`;
    return {
      text: question,
      cards: [{ type: 'clarification', question, options: suggestions.map((o) => ({ index: o.index, label: o.name, detail: o.detail, reply: `${o.name} (${o.unitName})` })) }],
    };
  }
  return { text: `I couldn't find a tenant matching "${spoken}" in your properties. Check the spelling, or use their unit number.`, cards: [] };
}

const askTenant = () => ({ text: 'Which tenant paid? A name or unit number is enough.', cards: [] });
const askAmount = (candidate) => ({ text: `How much did ${candidate.firstName || candidate.name} pay?`, cards: [] });
const askCorrection = (before) => ({
  text: `What should ${before.tenantName}'s ${formatMoney(before.amountCents)} payment from ${D.formatDateLabel(before.receivedDate)} be changed to?`,
  cards: [],
});

function nothingDue(candidate, plan) {
  const months = labelList(plan.periods);
  const credit = plan.ledger && plan.ledger.creditCents > 0 ? ` There is also ${formatMoney(plan.ledger.creditCents)} of credit on the lease.` : '';
  return {
    text: `${candidate.name}'s rent ${months ? `for ${months} ` : ''}is already paid in full, so there's nothing to record.${credit} If this was a payment for another month, tell me which one.`,
    cards: [],
  };
}

const blocked = (message) => ({ text: `${message} Nothing was recorded.`, cards: [] });

function unpaidList(rows, period, today) {
  const label = D.periodLabel(period);
  if (!rows.length) return { text: `Everyone is paid up for ${label}.`, cards: [] };
  const total = rows.reduce((s, r) => s + r.totalOwingCents, 0);
  const lateNow = rows.filter((r) => r.status === 'OVERDUE' || r.arrears.length).length;
  const text = `${rows.length} ${rows.length === 1 ? 'tenant still owes' : 'tenants still owe'} rent for ${label}, ${formatMoney(total)} in total${lateNow ? ` (${lateNow} past due)` : ''}.`;
  return {
    text,
    cards: [{
      type: 'unpaid_list',
      period,
      periodLabel: label,
      totalCents: total,
      rows: rows.map((r) => ({
        leaseId: r.leaseId,
        tenantName: r.tenantName,
        unitName: r.unitName,
        propertyName: r.propertyName,
        owingCents: r.totalOwingCents,
        periodOwingCents: r.periodOwingCents,
        arrearsCents: r.arrears.reduce((s, a) => s + a.outstandingCents, 0),
        arrearsLabel: r.arrears.length ? labelList(r.arrears.map((a) => a.period)) : null,
        statusLabel: r.paidAmountUnknown ? 'Partial (amount unknown)'
          : r.status === 'PARTIAL' ? 'Partially paid'
            : r.status === 'OVERDUE' ? 'Overdue'
              : r.status === 'PENDING' ? (r.dueDate && r.dueDate > today ? `Due ${D.formatDateLabel(r.dueDate)}` : 'Due today')
                : r.arrears.length ? 'Behind' : 'Owing',
        quickReply: `${r.tenantName} paid ${label} rent`,
      })),
    }],
  };
}

function summary(s) {
  const label = D.periodLabel(s.period);
  if (!s.dueCents) return { text: `There is no rent due for ${label} on your active leases.`, cards: [] };
  const pct = Math.round(s.collectionRate * 100);
  const text = `${label}: ${formatMoney(s.collectedCents)} collected of ${formatMoney(s.dueCents)} due (${pct}%). ${s.outstandingCents ? `${formatMoney(s.outstandingCents)} is still outstanding.` : 'Everything due has been collected.'}${s.arrearsCents ? ` Earlier months add ${formatMoney(s.arrearsCents)} in arrears.` : ''}`;
  return {
    text,
    cards: [{
      type: 'summary',
      period: s.period,
      periodLabel: label,
      dueCents: s.dueCents,
      collectedCents: s.collectedCents,
      outstandingCents: s.outstandingCents,
      arrearsCents: s.arrearsCents,
      collectionPercent: pct,
      tenantsPaid: s.tenantsPaid,
      tenantsPartial: s.tenantsPartial,
      tenantsUnpaid: s.tenantsUnpaid,
    }],
  };
}

function balance(candidate, b) {
  const first = candidate.firstName || candidate.name;
  const credit = b.creditCents > 0 ? ` ${first} also has ${formatMoney(b.creditCents)} of credit on file.` : '';
  const text = b.totalOutstandingCents
    ? `${candidate.name} owes ${formatMoney(b.totalOutstandingCents)} through ${D.periodLabel(b.lines[b.lines.length - 1].period)}.${credit}`
    : `${candidate.name} is paid up.${credit}`;
  return {
    text,
    cards: [{
      type: 'balance',
      leaseId: candidate.leaseId,
      tenantName: candidate.name,
      unitName: candidate.unitName,
      propertyName: candidate.propertyName,
      totalOutstandingCents: b.totalOutstandingCents,
      creditCents: b.creditCents,
      lines: b.lines.map((l) => ({
        period: l.period,
        periodLabel: D.periodLabel(l.period),
        dueCents: l.dueCents,
        paidCents: l.paidCents,
        outstandingCents: l.outstandingCents,
        status: l.status,
        notYetBilled: Boolean(l.notYetBilled),
        paidAmountUnknown: Boolean(l.paidAmountUnknown),
      })),
      tenantFilter: candidate.name,
    }],
  };
}

function tenantMatches(candidates, balances) {
  const text = candidates.length === 1
    ? `${candidates[0].name} rents ${unitLine(candidates[0].unitName, candidates[0].propertyName)}.`
    : `${candidates.length} tenants match:`;
  return {
    text,
    cards: [{
      type: 'tenant_matches',
      rows: candidates.map((c, i) => ({
        leaseId: c.leaseId,
        tenantName: c.name,
        unitName: c.unitName,
        propertyName: c.propertyName,
        leaseStatus: c.leaseStatus,
        monthlyRentCents: Math.round(c.monthlyRent * 100),
        owingCents: balances[i] ? balances[i].totalOutstandingCents : null,
        tenantFilter: c.name,
      })),
    }],
  };
}

const help = () => ({
  text: 'Tell me about rent you\'ve received and I\'ll record it, for example "Sarah paid $850 yesterday by e-transfer" or "Unit 4 paid half their rent". You can also ask who hasn\'t paid this month, how much you\'ve collected, what a tenant owes, or say "correct John\'s last payment to $950". I record payments you have received; I never move money.',
  cards: [],
});

const unsupported = () => ({
  text: 'I can only help with rent payments here: recording what tenants paid, correcting or undoing a payment, and answering who owes what. Try "John paid his rent for this month".',
  cards: [],
});

module.exports = {
  methodLabel,
  recorded,
  recordedCard,
  recordConfirmation,
  correctionConfirmation,
  reversalConfirmation,
  reversed,
  corrected,
  candidateOption,
  chooseTenant,
  tenantNotFound,
  askTenant,
  askAmount,
  askCorrection,
  nothingDue,
  blocked,
  unpaidList,
  summary,
  balance,
  tenantMatches,
  help,
  unsupported,
};
