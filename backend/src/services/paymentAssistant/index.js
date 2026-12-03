// Payment assistant orchestrator.
//
//   message ─▶ interpreter (AI or fallback parser, grounded)      language only
//           ─▶ tenantResolver (landlord-scoped)                    who
//           ─▶ planner (typed command + reasons to confirm)        validation
//           ─▶ ledger via tools, in one transaction                money
//           ─▶ responses (templates from DB results)               what the landlord reads
//
// A clear, single, AI-interpreted instruction with nothing to flag is recorded at
// once. Everything else (ambiguous, bulk, duplicate-looking, destructive, or read by
// the fallback parser) becomes an AssistantAction that runs only when the landlord
// confirms it. Conversation state lives in AssistantConversation.context.
const prisma = require('../../lib/prisma');
const D = require('../payments/dates');
const { toCents } = require('../payments/money');
const ledger = require('../payments/ledgerService');
const store = require('./conversationStore');
const { interpret } = require('./interpreter');
const { resolveTenant, candidateForLease, scoreName } = require('./tenantResolver');
const planner = require('./planner');
const { runTool } = require('./tools');
const R = require('./responses');
const T = require('./text');

class AssistantError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'AssistantError';
    this.status = status;
  }
}

const AFFIRMATIVE = /^(yes|yep|yeah|yup|y|confirm|confirmed|correct|do it|go ahead|ok|okay|sure|please do|record it|looks good|sounds good|that'?s right|yes please)[.!\s]*$/i;
const NEGATIVE = /^(no|nope|nah|n|cancel|stop|never ?mind|don'?t|forget it|no thanks)[.!\s]*$/i;

function baseContext(user, now = new Date()) {
  const landlord = user.landlordProfile;
  if (!landlord) throw new AssistantError(403, 'Only landlords can use the payment assistant.');
  const timezone = D.safeTimeZone(landlord.timezone);
  const today = D.todayInZone(timezone, now);
  return { landlordId: landlord.id, userId: user.id, timezone, today, currentPeriod: D.periodOf(today), db: prisma };
}

function cleanContext(raw) {
  const c = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return { lastTenant: c.lastTenant || null, lastReceiptId: c.lastReceiptId || null, pending: c.pending || null };
}

const tenantMemo = (c) => ({ leaseId: c.leaseId, tenantId: c.tenantId, name: c.name });

function auditFor(state, extra = {}) {
  return {
    metadata: {
      source: 'payment_assistant',
      conversationId: state.conversationId || null,
      userMessageId: state.userMessageId || null,
      instruction: state.message ? state.message.slice(0, 600) : null,
      interpretedBy: state.source || null,
      ...extra,
    },
  };
}

function failure(err) {
  const known = err && (err.name === 'LedgerError' || err.name === 'AssistantError') && err.status < 500;
  if (!known) console.error('[payment-assistant]', err);
  return {
    text: known
      ? `I couldn't do that: ${err.message} Nothing was changed.`
      : 'Something went wrong on our side and nothing was changed. Please try again.',
    cards: [{ type: 'error', retryable: !known }],
    dataChanged: false,
  };
}

// ── Draft helpers ───────────────────────────────────────────────────────────────
function draftFrom(state, p) {
  const periods = (p.periods || []).map((ref) => D.resolvePeriodRef(ref, state.currentPeriod)).filter(Boolean);
  const receivedDate = p.paidOn ? D.resolveDateRef(p.paidOn, state.today) : state.today;
  return {
    amount: p.amount || { kind: 'full', value: null, fraction: null },
    periods: [...new Set(periods)].sort(),
    receivedDate,
    method: p.method || null,
    relayedTenantClaim: Boolean(p.relayedTenantClaim),
    spokenName: (p.tenant && (p.tenant.name || (p.tenant.unit ? `unit ${p.tenant.unit}` : null))) || null,
    invalidDate: Boolean(p.paidOn) && !receivedDate,
  };
}

function mergeDraft(state, draft, changes = {}) {
  const next = { ...draft };
  if (changes.amount) next.amount = { kind: 'exact', value: changes.amount, fraction: null };
  if (changes.method) next.method = changes.method;
  if (changes.paidOn) {
    const d = D.resolveDateRef(changes.paidOn, state.today);
    if (d) next.receivedDate = d;
  }
  if (changes.periods && changes.periods.length) {
    next.periods = [...new Set(changes.periods.map((ref) => D.resolvePeriodRef(ref, state.currentPeriod)).filter(Boolean))].sort();
  }
  return next;
}

/** Details a follow-up supplied, wherever the interpreter put them. */
// "the full rent", "all of it": a follow-up that settles the amount as the rent owed.
const FULL_AMOUNT_RE = /\b(full|in full|whole|entire|all of it|everything|the rent|all the rent|rent in full)\b/i;

function detailsOf(interpretation, message = '') {
  const c = interpretation.changes || {};
  const p = (interpretation.payments || [])[0];
  return {
    full: Boolean(p && p.amount && p.amount.kind === 'full' && FULL_AMOUNT_RE.test(message || '')),
    amount: c.amount || (p && p.amount && p.amount.kind === 'exact' ? p.amount.value : null),
    method: c.method || (p && p.method) || null,
    paidOn: c.paidOn || (p && p.paidOn) || null,
    periods: (c.periods && c.periods.length ? c.periods : (p && p.periods)) || [],
    fraction: p && p.amount && p.amount.kind === 'fraction' ? p.amount.fraction : null,
  };
}

function matchOption(text, options) {
  if (!options || !options.length) return null;
  const t = T.normalize(text).replace(/[.!?]+$/, '');
  const num = t.match(/^(?:the\s+|option\s+|number\s+|#)?(\d{1,2})(?:st|nd|rd|th)?(?:\s+one)?$/);
  const ordinals = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, last: options.length };
  const ord = t.match(/^(?:the\s+)?(first|second|third|fourth|fifth|sixth|last)(?:\s+one)?$/);
  const n = num ? Number(num[1]) : ord ? ordinals[ord[1]] : null;
  if (n) return options[n - 1] || null;

  const unitKey = T.normalizeUnit(t);
  const byUnit = options.filter((o) => unitKey && T.normalizeUnit(o.unitName) === unitKey);
  if (byUnit.length === 1) return byUnit[0];

  const nameOnly = t.replace(/\(.*\)$/, '').trim();
  const scored = options
    .map((o) => ({ o, s: scoreName(nameOnly, { firstName: o.firstName || o.name.split(' ')[0], lastName: o.lastName || o.name.split(' ').slice(1).join(' ') }) }))
    .filter((x) => x.s && x.s.score >= 0.9)
    .sort((a, b) => b.s.score - a.s.score);
  if (scored.length === 1 || (scored.length > 1 && scored[0].s.score > scored[1].s.score + 0.04)) {
    // Several options can share a name (one tenant, two units); a name alone picks only when unique.
    const sameName = options.filter((o) => o.name === scored[0].o.name);
    if (sameName.length === 1) return scored[0].o;
    const unitInText = sameName.find((o) => t.includes(T.normalize(o.unitName)));
    return unitInText || null;
  }
  return null;
}

// ── Tenant resolution with clarification ────────────────────────────────────────
async function resolveFor(state, ref, followUp) {
  const wantsPrevious = ref && ref.refersToPrevious;
  if (!ref || (!ref.name && !ref.unit)) {
    if ((wantsPrevious || followUp.allowPrevious) && state.context.lastTenant) {
      const c = await candidateForLease({ landlordId: state.landlordId, leaseId: state.context.lastTenant.leaseId });
      if (c) return { candidate: c };
    }
    return { missing: true };
  }
  const res = await runTool('find_tenant', state, { name: ref.name, unit: ref.unit });
  if (res.status === 'unique') return { candidate: res.candidate };

  const spoken = ref.name || (ref.unit ? `unit ${ref.unit}` : null);
  const pool = res.status === 'none' ? (res.suggestions || []) : res.candidates;
  const options = pool.map(R.candidateOption);
  const reply = res.status === 'none'
    ? R.tenantNotFound(spoken, options)
    : R.chooseTenant(options, { spoken, conflict: res.status === 'conflict' });
  const { allowPrevious, ...storedFollowUp } = followUp; // eslint-disable-line no-unused-vars
  return {
    reply: {
      ...reply,
      context: {
        ...state.context,
        pending: options.length ? { type: 'choose_tenant', options, followUp: { ...storedFollowUp, source: state.source } } : null,
      },
    },
  };
}

// ── Recording ───────────────────────────────────────────────────────────────────
async function executeRecordNow(state, candidate, plan) {
  try {
    const result = await ledger.runInTransaction((tx) => runTool('record_payment', {
      ...state, tx, idempotencyKey: `msg:${state.userMessageId}:0`, audit: auditFor(state, { mode: 'auto' }),
    }, plan.command));
    const receipt = await ledger.describeReceipt(prisma, state.landlordId, result.receiptId);
    if (result.replayed && receipt.status === 'REVERSED') {
      return {
        text: 'I recorded that payment earlier and it was undone since, so nothing new was recorded. Tell me again if it should be recorded.',
        cards: [R.recordedCard(receipt, { replayed: true })],
        context: { ...state.context, pending: null },
      };
    }
    return {
      ...R.recorded([receipt], { replayed: result.replayed }),
      dataChanged: true,
      context: { ...state.context, lastTenant: tenantMemo(candidate), lastReceiptId: receipt.id, pending: null },
    };
  } catch (err) {
    return { ...failure(err), context: { ...state.context, pending: null } };
  }
}

/** How a payment would be applied, as the landlord saw it: months, amounts, credit. */
function appliedShape(preview) {
  return [...preview.lines.map((l) => `${l.period}:${l.appliedCents}`), `credit:${preview.creditCents}`].join('|');
}

async function createRecordConfirmation(state, items, { lead = null } = {}) {
  const acknowledged = [...new Set(items.flatMap((i) => i.plan.issues.map((x) => x.code)))];
  const action = await store.createAction({
    landlordId: state.landlordId,
    conversationId: state.conversationId,
    kind: 'RECORD_PAYMENT',
    command: {
      records: items.map(({ candidate, plan, draft, source }) => ({
        args: plan.command,
        draft,
        source,
        tenantName: candidate.name,
        shown: appliedShape(plan.preview),
      })),
      acknowledged,
    },
  });
  return {
    ...R.recordConfirmation(action, items, { lead }),
    context: {
      ...state.context,
      lastTenant: items.length === 1 ? tenantMemo(items[0].candidate) : state.context.lastTenant,
      pending: { type: 'confirm', actionId: action.id, kind: 'RECORD_PAYMENT' },
    },
  };
}

async function proceedRecord(state, candidate, draft, source) {
  const plan = await planner.planRecord(state, { candidate, draft, source });
  const base = { ...state.context, lastTenant: tenantMemo(candidate) };
  switch (plan.status) {
    case 'ask':
      return {
        ...R.askAmount(candidate),
        context: { ...base, pending: { type: 'clarify', missing: ['amount'], followUp: { intent: 'record', draft, source, leaseId: candidate.leaseId } } },
      };
    case 'nothing_due':
      return { ...R.nothingDue(candidate, plan), context: { ...base, pending: null } };
    case 'blocked':
      return { ...R.blocked(plan.message), context: { ...base, pending: null } };
    default:
      if (!plan.issues.length && source === 'ai') return executeRecordNow({ ...state, context: base }, candidate, plan);
      return createRecordConfirmation({ ...state, context: base }, [{ candidate, plan, draft, source }]);
  }
}

async function handleBulkRecord(state, payments) {
  const items = [];
  const problems = [];
  for (const p of payments) {
    const draft = draftFrom(state, p);
    const spoken = draft.spokenName || 'one tenant';
    if (draft.invalidDate) { problems.push(`I couldn't work out the payment date for ${spoken}.`); continue; }
    if (!p.tenant || (!p.tenant.name && !p.tenant.unit)) { problems.push('One payment is missing the tenant.'); continue; }
    const res = await runTool('find_tenant', state, { name: p.tenant.name, unit: p.tenant.unit });
    if (res.status !== 'unique') {
      problems.push(res.status === 'none' ? `I couldn't find "${spoken}".` : `"${spoken}" matches more than one tenant.`);
      continue;
    }
    const plan = await planner.planRecord(state, { candidate: res.candidate, draft, source: state.source });
    if (plan.status === 'ask') { problems.push(`I need the amount ${res.candidate.name} paid.`); continue; }
    if (plan.status === 'nothing_due') { problems.push(`${res.candidate.name} is already paid up for that month.`); continue; }
    if (plan.status === 'blocked') { problems.push(`${res.candidate.name}: ${plan.message}`); continue; }
    items.push({ candidate: res.candidate, plan, draft, source: state.source });
  }
  if (problems.length) {
    return {
      text: `I couldn't prepare all of those payments, so I haven't recorded any. ${problems.join(' ')} Send them one at a time, or fix the names, and I'll try again.`,
      cards: [],
      context: { ...state.context, pending: null },
    };
  }
  return createRecordConfirmation(state, items);
}

async function handleRecord(state, payments) {
  if (!payments.length) {
    // "Record a rent payment": nothing known yet, so ask who paid and then how much.
    const draft = draftFrom(state, { amount: { kind: 'unspecified', value: null, fraction: null } });
    return { ...R.askTenant(), context: { ...state.context, pending: { type: 'clarify', missing: ['tenant'], followUp: { intent: 'record', draft, source: state.source } } } };
  }
  if (payments.length > 1) return handleBulkRecord(state, payments);

  const p = payments[0];
  const draft = draftFrom(state, p);
  if (draft.invalidDate) return { text: "I couldn't work out which day that payment arrived. Could you give the date, like \"Dec 2\"?", cards: [], context: { ...state.context, pending: null } };

  const resolved = await resolveFor(state, p.tenant, { intent: 'record', draft });
  if (resolved.reply) return resolved.reply;
  if (resolved.missing) {
    return { ...R.askTenant(), context: { ...state.context, pending: { type: 'clarify', missing: ['tenant'], followUp: { intent: 'record', draft, source: state.source } } } };
  }
  return proceedRecord(state, resolved.candidate, draft, state.source);
}

// ── Follow-ups ─────────────────────────────────────────────────────────────────
async function continueWithTenant(state, pending, pick) {
  const candidate = await candidateForLease({ landlordId: state.landlordId, leaseId: pick.leaseId });
  if (!candidate) return { text: "That tenant's lease is no longer available.", cards: [], context: { ...state.context, pending: null } };
  const f = pending.followUp || {};
  // A pick from the list is deterministic, so the instruction keeps the trust level of
  // the message that produced the list (a fallback-parser reading still needs confirming).
  const next = { ...state, source: f.source === 'parser' ? 'parser' : 'ai', context: { ...state.context, pending: null } };
  switch (f.intent) {
    case 'record': return proceedRecord(next, candidate, f.draft, next.source);
    case 'balance': return showBalance(next, candidate);
    case 'find': return showTenants(next, [candidate]);
    case 'correct': return proceedCorrection(next, candidate, f.changes || {});
    case 'reverse': return proceedReversal(next, candidate);
    default: return { text: `Okay, ${candidate.name}. What would you like to do?`, cards: [], context: { ...next.context, lastTenant: tenantMemo(candidate) } };
  }
}

function withAmountDetail(draft, details) {
  if (details.fraction) return { ...draft, amount: { kind: 'fraction', value: null, fraction: details.fraction } };
  if (details.full && !details.amount) return { ...draft, amount: { kind: 'full', value: null, fraction: null } };
  return draft;
}

async function handleDetails(state, interpretation) {
  const pending = state.context.pending;
  const details = detailsOf(interpretation, state.message);
  const sourceOf = (s) => (s === 'parser' || state.source === 'parser' ? 'parser' : 'ai');

  if (pending && pending.type === 'clarify' && pending.followUp && pending.followUp.intent === 'record') {
    let draft = mergeDraft(state, pending.followUp.draft, details);
    draft = withAmountDetail(draft, details);
    if (pending.missing.includes('tenant')) {
      const ref = interpretation.tenant || ((interpretation.payments || [])[0] || {}).tenant;
      const resolved = await resolveFor(state, ref, { intent: 'record', draft });
      if (resolved.reply) return resolved.reply;
      if (resolved.missing) return { ...R.askTenant(), context: state.context };
      return proceedRecord(state, resolved.candidate, { ...draft, spokenName: ref.name || draft.spokenName }, sourceOf(pending.followUp.source));
    }
    const candidate = await candidateForLease({ landlordId: state.landlordId, leaseId: pending.followUp.leaseId });
    if (!candidate) return { text: "That tenant's lease is no longer available.", cards: [], context: { ...state.context, pending: null } };
    return proceedRecord(state, candidate, draft, sourceOf(pending.followUp.source));
  }

  if (pending && pending.type === 'clarify' && pending.followUp && pending.followUp.intent === 'correct') {
    const target = await planner.findPaymentTarget(state, { receiptId: pending.followUp.receiptId || null })
      || (pending.followUp.leaseId ? await planner.findPaymentTarget(state, { candidate: await candidateForLease({ landlordId: state.landlordId, leaseId: pending.followUp.leaseId }) }) : null);
    if (!target) return { text: 'That payment is no longer available to correct.', cards: [], context: { ...state.context, pending: null } };
    return correctionFromTarget(state, target, resolveChanges(state, details));
  }

  if (pending && pending.type === 'confirm' && pending.kind === 'RECORD_PAYMENT') {
    const action = await store.getAction(state.landlordId, pending.actionId);
    if (action && action.status === 'PENDING' && action.command.records.length === 1) {
      const rec = action.command.records[0];
      const candidate = await candidateForLease({ landlordId: state.landlordId, leaseId: rec.args.leaseId });
      if (candidate && (await store.resolveAction(state.landlordId, action.id, 'CANCELLED'))) {
        let draft = mergeDraft(state, rec.draft, details);
        draft = withAmountDetail(draft, details);
        return proceedRecord({ ...state, context: { ...state.context, pending: null } }, candidate, draft, sourceOf(rec.source));
      }
    }
  }

  if (pending && pending.type === 'choose_tenant') {
    return { text: 'Which tenant did you mean? Pick one from the list above, or type their name.', cards: [], context: state.context };
  }

  if (state.context.lastReceiptId && (details.amount || details.method || details.paidOn)) {
    return handleCorrection(state, { ...interpretation, target: 'previous_message', changes: details });
  }
  return { text: "I'm not sure what that refers to. Tell me who paid and how much, for example \"Sarah paid $850 yesterday\".", cards: [], context: state.context };
}

// ── Corrections and reversals ──────────────────────────────────────────────────
function resolveChanges(state, c = {}) {
  return {
    amountCents: c.amount ? toCents(c.amount) : null,
    method: c.method || null,
    receivedDate: c.paidOn ? D.resolveDateRef(c.paidOn, state.today) : null,
  };
}

async function correctionFromTarget(state, target, changes) {
  const plan = planner.planCorrection(state, target, changes);
  const followUp = target.kind === 'receipt'
    ? { intent: 'correct', receiptId: target.receipt.id, leaseId: target.receipt.lease.id }
    : { intent: 'correct', leaseId: target.legacy.lease.id };
  if (plan.status === 'ask') return { ...R.askCorrection(plan.before), context: { ...state.context, pending: { type: 'clarify', missing: ['changes'], followUp } } };
  if (plan.status === 'no_change') return { text: "That's already what's recorded, so nothing needs to change.", cards: [], context: { ...state.context, pending: null } };
  if (plan.status === 'blocked') return { ...R.blocked(plan.message), context: { ...state.context, pending: null } };
  const action = await store.createAction({
    landlordId: state.landlordId, conversationId: state.conversationId, kind: 'CORRECT_PAYMENT', command: { args: plan.command, preview: plan.preview },
  });
  return { ...R.correctionConfirmation(action, plan.preview), context: { ...state.context, pending: { type: 'confirm', actionId: action.id, kind: 'CORRECT_PAYMENT' } } };
}

async function proceedCorrection(state, candidate, changes) {
  const target = await planner.findPaymentTarget(state, { candidate });
  const context = { ...state.context, lastTenant: tenantMemo(candidate) };
  if (!target) return { text: `I don't see any recorded payments from ${candidate.name} to correct.`, cards: [], context: { ...context, pending: null } };
  return correctionFromTarget({ ...state, context }, target, changes);
}

async function handleCorrection(state, interpretation) {
  const pending = state.context.pending;
  const ref = interpretation.tenant;
  const named = ref && (ref.name || ref.unit);
  if (!named && pending && pending.type === 'confirm' && pending.kind === 'RECORD_PAYMENT') {
    return handleDetails(state, { ...interpretation, intent: 'provide_details' });
  }
  const changes = resolveChanges(state, detailsOf(interpretation));
  if (named || (ref && ref.refersToPrevious)) {
    const resolved = await resolveFor(state, ref, { intent: 'correct', changes });
    if (resolved.reply) return resolved.reply;
    if (resolved.candidate) return proceedCorrection(state, resolved.candidate, changes);
  }
  if (state.context.lastReceiptId) {
    const target = await planner.findPaymentTarget(state, { receiptId: state.context.lastReceiptId });
    if (target) return correctionFromTarget(state, target, changes);
  }
  if (state.context.lastTenant) {
    const candidate = await candidateForLease({ landlordId: state.landlordId, leaseId: state.context.lastTenant.leaseId });
    if (candidate) return proceedCorrection(state, candidate, changes);
  }
  return { text: "Which payment should I correct? Tell me the tenant, for example \"Correct John's last payment to $950\".", cards: [], context: { ...state.context, pending: null } };
}

async function reversalFromTarget(state, target) {
  const plan = planner.planReversal(target);
  const action = await store.createAction({
    landlordId: state.landlordId, conversationId: state.conversationId, kind: 'REVERSE_PAYMENT', command: { args: plan.command, preview: plan.preview },
  });
  return { ...R.reversalConfirmation(action, plan.preview), context: { ...state.context, pending: { type: 'confirm', actionId: action.id, kind: 'REVERSE_PAYMENT' } } };
}

async function proceedReversal(state, candidate) {
  const target = await planner.findPaymentTarget(state, { candidate });
  const context = { ...state.context, lastTenant: tenantMemo(candidate) };
  if (!target) return { text: `I don't see any recorded payments from ${candidate.name} to reverse.`, cards: [], context: { ...context, pending: null } };
  return reversalFromTarget({ ...state, context }, target);
}

async function handleReversal(state, interpretation) {
  const ref = interpretation.tenant;
  if (ref && (ref.name || ref.unit || ref.refersToPrevious)) {
    const resolved = await resolveFor(state, ref, { intent: 'reverse' });
    if (resolved.reply) return resolved.reply;
    if (resolved.candidate) return proceedReversal(state, resolved.candidate);
  }
  if (state.context.lastReceiptId) {
    const target = await planner.findPaymentTarget(state, { receiptId: state.context.lastReceiptId });
    if (target) return reversalFromTarget(state, target);
  }
  return { text: "Which payment should I reverse? Tell me the tenant, for example \"Reverse Sarah's last payment\".", cards: [], context: { ...state.context, pending: null } };
}

// ── Questions ──────────────────────────────────────────────────────────────────
async function showBalance(state, candidate) {
  const b = await runTool('get_outstanding_balance', state, { leaseId: candidate.leaseId });
  return { ...R.balance(candidate, b), context: { ...state.context, lastTenant: tenantMemo(candidate), pending: null } };
}

async function showTenants(state, candidates) {
  const balances = [];
  for (const c of candidates.slice(0, 6)) balances.push(await runTool('get_outstanding_balance', state, { leaseId: c.leaseId }));
  return {
    ...R.tenantMatches(candidates.slice(0, 6), balances),
    context: { ...state.context, lastTenant: candidates.length === 1 ? tenantMemo(candidates[0]) : state.context.lastTenant, pending: null },
  };
}

async function handleBalance(state, ref) {
  const resolved = await resolveFor(state, ref, { intent: 'balance', allowPrevious: true });
  if (resolved.reply) return resolved.reply;
  if (resolved.missing) return { text: 'Whose balance should I check?', cards: [], context: state.context };
  return showBalance(state, resolved.candidate);
}

async function handleFind(state, ref) {
  if (!ref || (!ref.name && !ref.unit)) return { text: 'Who should I look up? A name or unit number works.', cards: [], context: state.context };
  const res = await resolveTenant({ landlordId: state.landlordId, name: ref.name, unit: ref.unit });
  if (res.status === 'unique') return showTenants(state, [res.candidate]);
  if (res.status === 'none') return { ...R.tenantNotFound(ref.name || `unit ${ref.unit}`, []), context: state.context };
  return showTenants(state, res.candidates);
}

function periodFrom(state, ref) {
  return (ref && D.resolvePeriodRef(ref, state.currentPeriod)) || state.currentPeriod;
}

// ── Confirmation flow ──────────────────────────────────────────────────────────
async function describeAll(state, receiptIds) {
  const out = [];
  for (const id of receiptIds) {
    const r = await ledger.describeReceipt(prisma, state.landlordId, id);
    if (r) out.push(r);
  }
  return out;
}

async function executeRecordAction(state, action) {
  const { records, acknowledged = [] } = action.command;
  const fresh = [];
  let changed = false;
  for (const rec of records) {
    const candidate = await candidateForLease({ landlordId: state.landlordId, leaseId: rec.args.leaseId });
    if (!candidate) {
      await store.resolveAction(state.landlordId, action.id, 'CANCELLED');
      return { text: `${rec.tenantName}'s lease is no longer available, so nothing was recorded.`, cards: [], context: { ...state.context, pending: null } };
    }
    const check = await planner.revalidateRecord(state, { command: rec.args, candidate, acknowledged });
    if (check.result.status !== 'ready') {
      await store.resolveAction(state.landlordId, action.id, 'CANCELLED');
      const r = check.result.status === 'nothing_due' ? R.nothingDue(candidate, check.result) : R.blocked(check.result.message || 'That payment can no longer be recorded.');
      return { ...r, context: { ...state.context, pending: null } };
    }
    if (!check.ok || (rec.shown && appliedShape(check.result.preview) !== rec.shown)) changed = true;
    fresh.push({ candidate, plan: check.result, draft: rec.draft, source: rec.source });
  }
  const showAgain = async () => {
    await store.resolveAction(state.landlordId, action.id, 'CANCELLED');
    return createRecordConfirmation(state, fresh, { lead: 'The balances changed since I asked, so please check this again before I record it.' });
  };
  if (changed) return showAgain();

  let receiptIds;
  try {
    receiptIds = await ledger.runInTransaction(async (tx) => {
      const claimed = await store.claimActionForExecution(state.landlordId, action.id, tx);
      if (!claimed) throw new ledger.LedgerError('ACTION_NOT_PENDING', 'That change was already handled.', 409);
      // The check above ran before the lock. Repeat it under the lock so a payment,
      // edit or Stripe settlement that landed in between can't change how this one
      // is applied without the landlord seeing it.
      await ledger.lockLeases(tx, records.map((r) => r.args.leaseId));
      for (const [i, rec] of records.entries()) {
        const again = await planner.revalidateRecord({ ...state, db: tx }, { command: rec.args, candidate: fresh[i].candidate, acknowledged });
        if (again.result.status !== 'ready' || !again.ok || appliedShape(again.result.preview) !== appliedShape(fresh[i].plan.preview)) {
          throw new ledger.LedgerError('STATE_CHANGED', 'The balances changed while confirming.', 409);
        }
      }
      return recordAll(tx);
    });
  } catch (err) {
    if (err.code !== 'STATE_CHANGED') throw err;
    for (const [i, rec] of records.entries()) {
      const check = await planner.revalidateRecord(state, { command: rec.args, candidate: fresh[i].candidate, acknowledged });
      if (check.result.status !== 'ready') {
        await store.resolveAction(state.landlordId, action.id, 'CANCELLED');
        const r = check.result.status === 'nothing_due' ? R.nothingDue(fresh[i].candidate, check.result) : R.blocked(check.result.message || 'That payment can no longer be recorded.');
        return { ...r, context: { ...state.context, pending: null } };
      }
      fresh[i] = { ...fresh[i], plan: check.result };
    }
    return showAgain();
  }

  async function recordAll(tx) {
    const ids = [];
    for (const [i, rec] of records.entries()) {
      const out = await runTool('record_payment', {
        ...state, tx, idempotencyKey: `action:${action.id}:${i}`, audit: auditFor(state, { mode: 'confirmed', actionId: action.id }),
      }, rec.args);
      ids.push(out.receiptId);
    }
    await tx.assistantAction.update({ where: { id: action.id }, data: { result: { receiptIds: ids } } });
    return ids;
  }
  const receipts = await describeAll(state, receiptIds);
  const last = receipts[receipts.length - 1];
  return {
    ...R.recorded(receipts),
    dataChanged: true,
    context: {
      ...state.context,
      lastReceiptId: last ? last.id : state.context.lastReceiptId,
      lastTenant: receipts.length === 1 ? { leaseId: last.lease.id, tenantId: last.tenant.id, name: last.tenant.name } : state.context.lastTenant,
      pending: null,
    },
  };
}

async function executeCorrectionAction(state, action) {
  const { args, preview } = action.command;
  const result = await ledger.runInTransaction(async (tx) => {
    const claimed = await store.claimActionForExecution(state.landlordId, action.id, tx);
    if (!claimed) throw new ledger.LedgerError('ACTION_NOT_PENDING', 'That change was already handled.', 409);
    const out = await runTool('correct_payment', {
      ...state, tx, idempotencyKey: `action:${action.id}:0`, audit: auditFor(state, { mode: 'confirmed', actionId: action.id, reason: 'Correction' }),
    }, args);
    await tx.assistantAction.update({ where: { id: action.id }, data: { result: { receiptId: out.receiptId } } });
    return out;
  });
  const receipt = await ledger.describeReceipt(prisma, state.landlordId, result.receiptId);
  return {
    ...R.corrected(receipt, preview.before.amountCents),
    dataChanged: true,
    context: { ...state.context, lastReceiptId: receipt.id, pending: null },
  };
}

async function executeReversalAction(state, action) {
  const { args, preview } = action.command;
  await ledger.runInTransaction(async (tx) => {
    const claimed = await store.claimActionForExecution(state.landlordId, action.id, tx);
    if (!claimed) throw new ledger.LedgerError('ACTION_NOT_PENDING', 'That change was already handled.', 409);
    const out = await runTool('reverse_payment', {
      ...state, tx, audit: auditFor(state, { mode: 'confirmed', actionId: action.id }),
    }, args);
    await tx.assistantAction.update({ where: { id: action.id }, data: { result: { reversed: args.receiptId || args.chargeId, charges: out.charges || [out.charge] } } });
    return out;
  });
  return {
    ...R.reversed({ tenantName: preview.tenantName, amountCents: preview.amountCents, periods: preview.periods, receiptId: args.receiptId, chargeId: args.chargeId }),
    dataChanged: true,
    context: { ...state.context, lastReceiptId: state.context.lastReceiptId === args.receiptId ? null : state.context.lastReceiptId, pending: null },
  };
}

async function confirmAction(state, actionId) {
  const action = await store.getAction(state.landlordId, actionId);
  if (!action) throw new AssistantError(404, 'That confirmation was not found.');
  const clearPending = { ...state.context, pending: state.context.pending && state.context.pending.actionId === actionId ? null : state.context.pending };
  if (action.status === 'EXECUTED') return { text: 'That was already done. Nothing else was changed.', cards: [], context: clearPending };
  if (action.status === 'CANCELLED') return { text: 'That was cancelled earlier, so nothing was changed. Tell me again if you still want it.', cards: [], context: clearPending };
  if (action.status === 'EXPIRED' || action.expiresAt < new Date()) {
    await store.resolveAction(state.landlordId, action.id, 'EXPIRED');
    return { text: 'That confirmation expired, so nothing was changed. Tell me again and I\'ll set it up fresh.', cards: [], context: clearPending };
  }
  try {
    if (action.kind === 'RECORD_PAYMENT') return await executeRecordAction({ ...state, context: clearPending }, action);
    if (action.kind === 'CORRECT_PAYMENT') return await executeCorrectionAction({ ...state, context: clearPending }, action);
    if (action.kind === 'REVERSE_PAYMENT') return await executeReversalAction({ ...state, context: clearPending }, action);
    throw new AssistantError(400, 'Unknown action.');
  } catch (err) {
    if (err.code === 'ACTION_NOT_PENDING') {
      const latest = await store.getAction(state.landlordId, actionId);
      if (latest && latest.status === 'PENDING') {
        await store.resolveAction(state.landlordId, actionId, 'EXPIRED');
        return { text: "That confirmation expired, so nothing was changed. Tell me again and I'll set it up fresh.", cards: [], context: clearPending };
      }
      return { text: 'That was already handled. Nothing else was changed.', cards: [], context: clearPending };
    }
    // The transaction rolled back, so the action is still pending and can be retried.
    return { ...failure(err), context: state.context };
  }
}

async function cancelAction(state, actionId) {
  const action = await store.getAction(state.landlordId, actionId);
  if (!action) throw new AssistantError(404, 'That confirmation was not found.');
  const done = await store.resolveAction(state.landlordId, actionId, 'CANCELLED');
  const context = { ...state.context, pending: state.context.pending && state.context.pending.actionId === actionId ? null : state.context.pending };
  if (!done) return { text: action.status === 'EXECUTED' ? 'That was already done, so it can\'t be cancelled here. You can undo it from its card.' : 'That was already closed. Nothing was changed.', cards: [], context };
  return { text: 'Cancelled. Nothing was changed.', cards: [], context };
}

// ── Routing ────────────────────────────────────────────────────────────────────
const KEEPS_PENDING = new Set(['confirm', 'cancel', 'select_option', 'provide_details', 'correct_payment']);

async function route(state) {
  const pending = state.context.pending;
  if (pending && pending.type === 'confirm' && AFFIRMATIVE.test(state.message)) return confirmAction(state, pending.actionId);
  if (pending && pending.type === 'confirm' && NEGATIVE.test(state.message)) return cancelAction(state, pending.actionId);
  if (pending && pending.type === 'choose_tenant') {
    const pick = matchOption(state.message, pending.options);
    if (pick) return continueWithTenant(state, pending, pick);
  }

  const { interpretation, source } = await interpret({
    message: state.message, history: state.history, context: state.context, today: state.today, timezone: state.timezone,
  });
  state.source = source;
  const i = interpretation;
  if (!KEEPS_PENDING.has(i.intent) && pending) {
    state.context = { ...state.context, pending: null };
  }

  const out = await (async () => {
    switch (i.intent) {
      case 'confirm':
        if (pending && pending.type === 'confirm') return confirmAction(state, pending.actionId);
        return { text: "There's nothing waiting for your confirmation right now.", cards: [] };
      case 'cancel':
        if (pending && pending.type === 'confirm') return cancelAction(state, pending.actionId);
        return { text: pending ? 'Okay, I\'ve dropped that.' : 'Okay.', cards: [], context: { ...state.context, pending: null } };
      case 'select_option': {
        if (!pending || pending.type !== 'choose_tenant') return { text: "I'm not waiting on a choice right now. What would you like to do?", cards: [] };
        const t = i.tenant || {};
        const pick = i.optionNumber ? pending.options[i.optionNumber - 1]
          : (t.unit && matchOption(`unit ${t.unit}`, pending.options)) || (t.name && matchOption(t.name, pending.options)) || null;
        if (!pick) return { text: 'Which one? Pick a number from the list above.', cards: [] };
        return continueWithTenant(state, pending, pick);
      }
      case 'record_payment': return handleRecord(state, i.payments);
      case 'provide_details': return handleDetails(state, i);
      case 'find_tenant': return handleFind(state, i.tenant);
      case 'get_outstanding_balance': return handleBalance(state, i.tenant);
      case 'list_overdue_payments': {
        const period = periodFrom(state, i.period);
        return R.unpaidList(await runTool('list_overdue_payments', state, { period }), period, state.today);
      }
      case 'get_payment_summary': {
        const period = periodFrom(state, i.period);
        return R.summary(await runTool('get_payment_summary', state, { period }));
      }
      case 'correct_payment': return handleCorrection(state, i);
      case 'reverse_payment': return handleReversal(state, i);
      case 'help': return R.help();
      default: return R.unsupported();
    }
  })();
  return { interpretedBy: source, ...out };
}

// ── Presentation ───────────────────────────────────────────────────────────────
async function present(landlordId, rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  const actionIds = [];
  const receiptIds = [];
  for (const row of list) {
    for (const card of (row.payload && row.payload.cards) || []) {
      if (card.type === 'confirmation') actionIds.push(card.actionId);
      if (card.type === 'payment_recorded') receiptIds.push(card.receiptId);
    }
  }
  const live = await store.statusesFor(landlordId, { actionIds, receiptIds });
  const out = list.map((row) => ({
    id: row.id,
    role: row.role === 'USER' ? 'user' : 'assistant',
    text: row.content,
    createdAt: row.createdAt,
    interpretedBy: (row.payload && row.payload.interpretedBy) || null,
    cards: ((row.payload && row.payload.cards) || []).map((card) => {
      if (card.type === 'confirmation') return { ...card, actionStatus: live.actions.get(card.actionId) || card.actionStatus };
      if (card.type === 'payment_recorded') return { ...card, receiptStatus: live.receipts.get(card.receiptId) || card.receiptStatus };
      return card;
    }),
  }));
  return Array.isArray(rows) ? out : out[0];
}

async function finish(state, convo, result, replyToId) {
  const reply = await store.addAssistantMessage(convo.id, {
    text: result.text,
    payload: { cards: result.cards || [], interpretedBy: result.interpretedBy || null, dataChanged: Boolean(result.dataChanged) },
    replyToId,
  });
  await store.saveContext(convo.id, result.context || state.context);
  return {
    conversationId: convo.id,
    message: await present(state.landlordId, reply),
    dataChanged: Boolean(result.dataChanged),
  };
}

async function loadOrCreateConversation(landlordId, conversationId) {
  if (!conversationId) return store.createConversation(landlordId);
  const convo = await store.getConversation(landlordId, conversationId);
  if (!convo) throw new AssistantError(404, 'That conversation was not found. Start a new one.');
  return convo;
}

// ── Public API ─────────────────────────────────────────────────────────────────
async function handleMessage({ user, conversationId = null, message, clientMessageId }) {
  const ctx = baseContext(user);
  const text = T.sanitizeInput(message);
  if (!text) throw new AssistantError(400, 'Type a message first.');
  const convo = await loadOrCreateConversation(ctx.landlordId, conversationId);

  // A resend of a message already answered (a double click, a retry after a dropped
  // connection) gets the same answer back and does nothing twice. If that answer was
  // "something went wrong", the retry runs again; the receipt idempotency key still
  // keeps one message from recording two payments.
  const prior = await store.findUserMessage(convo.id, clientMessageId);
  if (prior) {
    const earlier = await store.findReply(prior.id);
    const failedBefore = earlier && ((earlier.payload && earlier.payload.cards) || []).some((c) => c.type === 'error' && c.retryable);
    if (earlier && !failedBefore) {
      return { conversationId: convo.id, message: await present(ctx.landlordId, earlier), dataChanged: false, replayed: true };
    }
  }
  const history = await store.recentMessages(convo.id, 8);
  const userMessage = prior || await store.addUserMessage(convo.id, text, clientMessageId);

  const state = { ...ctx, conversationId: convo.id, context: cleanContext(convo.context), userMessageId: userMessage.id, message: text, history };
  let result;
  try {
    result = await route(state);
  } catch (err) {
    result = { ...failure(err), context: state.context };
  }
  return finish(state, convo, result, userMessage.id);
}

async function actOnAction({ user, actionId, conversationId = null, verb }) {
  const ctx = baseContext(user);
  const action = await store.getAction(ctx.landlordId, actionId);
  if (!action) throw new AssistantError(404, 'That confirmation was not found.');
  if (conversationId && conversationId !== action.conversationId) throw new AssistantError(404, 'That confirmation was not found.');
  const convo = await store.getConversation(ctx.landlordId, action.conversationId);
  if (!convo) throw new AssistantError(404, 'That conversation was not found.');

  const userMessage = await store.addUserMessage(convo.id, verb === 'confirm' ? 'Confirm' : 'Cancel', null);
  const state = { ...ctx, conversationId: convo.id, context: cleanContext(convo.context), userMessageId: userMessage.id, message: null, history: [], source: 'ui' };
  let result;
  try {
    result = verb === 'confirm' ? await confirmAction(state, actionId) : await cancelAction(state, actionId);
  } catch (err) {
    result = { ...failure(err), context: state.context };
  }
  return finish(state, convo, result, userMessage.id);
}

const confirm = (args) => actOnAction({ ...args, verb: 'confirm' });
const cancel = (args) => actOnAction({ ...args, verb: 'cancel' });

/**
 * The Undo button on a "Payment recorded" card. Clicking it is the landlord's
 * explicit instruction, so it runs immediately (and is audited like any reversal).
 */
async function undoReceipt({ user, receiptId, conversationId = null }) {
  const ctx = baseContext(user);
  const receipt = await ledger.describeReceipt(prisma, ctx.landlordId, receiptId);
  if (!receipt) throw new AssistantError(404, 'That payment was not found.');
  const convo = conversationId ? await store.getConversation(ctx.landlordId, conversationId) : null;

  let result;
  try {
    await ledger.runInTransaction((tx) => runTool('reverse_payment', {
      ...ctx, tx, audit: { metadata: { source: 'payment_assistant', via: 'undo_button', conversationId: convo ? convo.id : null } },
    }, { receiptId, chargeId: null, reason: 'Undone from the payment assistant' }));
    result = {
      ...R.reversed({ tenantName: receipt.tenant.name, amountCents: receipt.amountCents, periods: receipt.allocations.map((a) => a.period), receiptId }),
      dataChanged: true,
    };
  } catch (err) {
    if (err.code === 'ALREADY_REVERSED') result = { text: 'That payment was already undone. Nothing else was changed.', cards: [] };
    else result = failure(err);
  }

  if (!convo) {
    return { conversationId: null, message: { id: null, role: 'assistant', text: result.text, cards: result.cards || [], createdAt: new Date() }, dataChanged: Boolean(result.dataChanged) };
  }
  const context = cleanContext(convo.context);
  const userMessage = await store.addUserMessage(convo.id, 'Undo', null);
  result.context = { ...context, lastReceiptId: context.lastReceiptId === receiptId ? null : context.lastReceiptId };
  return finish({ ...ctx, context }, convo, result, userMessage.id);
}

async function getConversation({ user, conversationId }) {
  const ctx = baseContext(user);
  const convo = await store.getConversation(ctx.landlordId, conversationId);
  if (!convo) throw new AssistantError(404, 'That conversation was not found.');
  const rows = await store.listMessages(convo.id, 100);
  return { conversationId: convo.id, messages: await present(ctx.landlordId, rows) };
}

module.exports = { handleMessage, confirm, cancel, undoReceipt, getConversation, AssistantError, matchOption };
