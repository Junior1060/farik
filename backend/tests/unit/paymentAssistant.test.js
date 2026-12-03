// Unit tests for the payment assistant's pure layers: calendar and money helpers, the
// fallback parser, grounding (the guard between the model and the ledger), tenant name
// scoring, allocation planning and follow-up option matching. The database-backed
// behaviour is covered end to end in tests/integration/paymentAssistant.test.js.
const D = require('../../src/services/payments/dates');
const { toCents, formatMoney } = require('../../src/services/payments/money');
const { planAllocation } = require('../../src/services/payments/ledgerService');
const { parseRule } = require('../../src/services/paymentAssistant/ruleParser');
const { groundInterpretation, looksLikeRelayedClaim } = require('../../src/services/paymentAssistant/grounding');
const { interpretationSchema, toolSchemas } = require('../../src/services/paymentAssistant/schemas');
const { scoreName } = require('../../src/services/paymentAssistant/tenantResolver');
const { matchOption } = require('../../src/services/paymentAssistant');

const TODAY = '2026-12-03'; // a Thursday

describe('dates', () => {
  it('reads "today" in the landlord\'s time zone', () => {
    const lateEvening = new Date('2026-12-04T03:00:00Z');
    expect(D.todayInZone('America/Regina', lateEvening)).toBe('2026-12-03');
    expect(D.todayInZone('Asia/Tokyo', lateEvening)).toBe('2026-12-04');
  });

  it('resolves a month named without a year to the nearest sensible one', () => {
    expect(D.resolvePeriodRef({ kind: 'month', month: 11, year: null }, '2026-12')).toBe('2026-11');
    expect(D.resolvePeriodRef({ kind: 'month', month: 2, year: null }, '2026-12')).toBe('2027-02');
    expect(D.resolvePeriodRef({ kind: 'month', month: 3, year: null }, '2026-12')).toBe('2026-03');
    expect(D.resolvePeriodRef({ kind: 'previous' }, '2026-01')).toBe('2025-12');
    expect(D.resolvePeriodRef({ kind: 'next' }, '2026-12')).toBe('2027-01');
  });

  it('resolves relative payment dates', () => {
    expect(D.resolveDateRef({ kind: 'yesterday' }, '2026-12-01')).toBe('2026-11-30');
    expect(D.resolveDateRef({ kind: 'days_ago', daysAgo: 3 }, TODAY)).toBe('2026-11-30');
    expect(D.resolveDateRef({ kind: 'weekday', weekday: 'monday' }, TODAY)).toBe('2026-11-30');
    expect(D.resolveDateRef({ kind: 'weekday', weekday: 'thursday' }, TODAY)).toBe(TODAY);
    // A date without a year is the most recent one that is not in the future.
    expect(D.resolveDateRef({ kind: 'date', month: 12, day: 25 }, TODAY)).toBe('2025-12-25');
    expect(D.resolveDateRef({ kind: 'date', month: 12, day: 1 }, TODAY)).toBe('2026-12-01');
  });

  it('clamps due days so every month has one', () => {
    expect(D.dateOnlyOf(D.dueDateFor('2026-02', 31))).toBe('2026-02-28');
  });
});

describe('money', () => {
  it('works in whole cents', () => {
    expect(toCents(1200.5)).toBe(120050);
    expect(toCents(0.1 + 0.2)).toBe(30);
    expect(formatMoney(120000)).toBe('$1,200');
    expect(formatMoney(95050)).toBe('$950.50');
  });
});

describe('fallback parser', () => {
  const parse = (m) => interpretationSchema.parse(parseRule(m, { today: TODAY }));
  const first = (m) => parse(m).payments[0];

  it('reads the example instructions', () => {
    expect(first('Sarah paid $850 yesterday')).toMatchObject({ amount: { kind: 'exact', value: 850 }, paidOn: { kind: 'yesterday' } });
    expect(first('Sarah paid $850 yesterday').tenant.name.toLowerCase()).toBe('sarah');

    const etransfer = first('Michael paid $1,200 through e-transfer');
    expect(etransfer).toMatchObject({ amount: { kind: 'exact', value: 1200 }, method: 'E_TRANSFER' });

    const half = first('Unit 4 paid half their rent');
    expect(half.tenant.unit).toBe('4');
    expect(half.amount).toMatchObject({ kind: 'fraction', fraction: 0.5 });

    const months = first('David paid November and December rent');
    expect(months.periods.map((p) => p.month)).toEqual([11, 12]);
    expect(months.amount.kind).toBe('full');

    expect(first('John paid his rent for this month.')).toMatchObject({ amount: { kind: 'full' }, periods: [{ kind: 'current' }] });
  });

  it('reads questions, corrections and short replies', () => {
    expect(parse("Who hasn't paid rent this month?").intent).toBe('list_overdue_payments');
    expect(parse('How much rent have I collected this month?').intent).toBe('get_payment_summary');
    const correction = parse("Correct John's last payment to $950");
    expect(correction.intent).toBe('correct_payment');
    expect(correction.changes.amount).toBe(950);
    expect(correction.tenant.name.toLowerCase()).toBe('john');
    expect(parse('yes').intent).toBe('confirm');
    expect(parse('cancel').intent).toBe('cancel');
    expect(parse('2')).toMatchObject({ intent: 'select_option', optionNumber: 2 });
    expect(parse('yes, go ahead thanks').intent).toBe('confirm');
    expect(parse('no thanks').intent).toBe('cancel');
    // A reply that starts like a yes or a no but carries an instruction is not one.
    expect(parse('no, it was $900').intent).not.toBe('cancel');
    expect(parse('ok so Sarah paid $850').intent).toBe('record_payment');
    expect(parse('Record a rent payment')).toMatchObject({ intent: 'record_payment', payments: [] });
    expect(parse('Show unpaid tenants').intent).toBe('list_overdue_payments');
    expect(parse("Summarize this month's rent").intent).toBe('get_payment_summary');
  });

  it('splits one message about several tenants', () => {
    const p = parse('John and Sarah paid their rent');
    expect(p.payments.map((x) => x.tenant.name.toLowerCase())).toEqual(['john', 'sarah']);
  });
});

describe('grounding', () => {
  const interp = (payment, extra = {}) => interpretationSchema.parse({ intent: 'record_payment', payments: [payment], ...extra });

  it('drops an amount the landlord never wrote', () => {
    const { interpretation, dropped } = groundInterpretation(interp({ tenant: { name: 'Sarah' }, amount: { kind: 'exact', value: 9999 } }), 'Sarah paid $850');
    expect(interpretation.payments[0].amount.kind).toBe('unspecified');
    expect(dropped.length).toBeGreaterThan(0);
  });

  it('keeps amounts written with commas or a k', () => {
    const a = groundInterpretation(interp({ tenant: { name: 'Michael' }, amount: { kind: 'exact', value: 1200 } }), 'Michael paid $1,200');
    expect(a.interpretation.payments[0].amount).toMatchObject({ kind: 'exact', value: 1200 });
    const b = groundInterpretation(interp({ tenant: { name: 'Michael' }, amount: { kind: 'exact', value: 1500 } }), 'Michael paid 1.5k');
    expect(b.interpretation.payments[0].amount.value).toBe(1500);
  });

  it('drops tenants, methods and months that are not in the message', () => {
    const { interpretation } = groundInterpretation(
      interp({ tenant: { name: 'John Smith' }, amount: { kind: 'full' }, method: 'CASH', periods: [{ kind: 'month', month: 11 }] }),
      'Sarah paid her rent',
    );
    const p = interpretation.payments[0];
    expect(p.tenant.name).toBeNull();
    expect(p.method).toBeNull();
    expect(p.periods).toEqual([]);
  });

  it('accepts a misspelt name the landlord did write, as written', () => {
    const { interpretation } = groundInterpretation(interp({ tenant: { name: 'Nena' }, amount: { kind: 'full' } }), 'Nena paid rent');
    expect(interpretation.payments[0].tenant.name).toBe('Nena');
  });

  it('recognises a tenant\'s own claim relayed by the landlord', () => {
    expect(looksLikeRelayedClaim('Sarah texted me that she paid')).toBe(true);
    expect(looksLikeRelayedClaim('John says he sent it')).toBe(true);
    expect(looksLikeRelayedClaim('Sarah paid $850')).toBe(false);
  });
});

describe('typed commands', () => {
  it('reject unknown keys, fractional cents and a missing target', () => {
    const good = { leaseId: 'lease_1', amountCents: 120000, receivedDate: TODAY, method: null, periods: ['2026-12'], note: null };
    expect(() => toolSchemas.record_payment.parse(good)).not.toThrow();
    expect(() => toolSchemas.record_payment.parse({ ...good, landlordId: 'someone-else' })).toThrow();
    expect(() => toolSchemas.record_payment.parse({ ...good, amountCents: 1200.5 })).toThrow();
    expect(() => toolSchemas.record_payment.parse({ ...good, amountCents: -5 })).toThrow();
    expect(() => toolSchemas.reverse_payment.parse({ receiptId: null, chargeId: null, reason: 'x' })).toThrow();
    expect(() => toolSchemas.correct_payment.parse({ receiptId: 'r1', chargeId: null, newAmountCents: null, newMethod: null, newReceivedDate: null })).toThrow();
  });
});

describe('tenant name scoring', () => {
  const john = { firstName: 'John', lastName: 'Smith' };
  it('scores exact, prefix, typo and full-name matches', () => {
    expect(scoreName('john', john)).toMatchObject({ matchType: 'exact' });
    expect(scoreName('jhon', john)).toMatchObject({ matchType: 'fuzzy' });
    expect(scoreName('smi', john)).toMatchObject({ matchType: 'prefix' });
    expect(scoreName('bob', john)).toBeNull();
    expect(scoreName('john smith', john).score).toBeGreaterThan(scoreName('john', john).score);
    expect(scoreName('mike', { firstName: 'Michael', lastName: 'Chen' })).toMatchObject({ matchType: 'nickname' });
  });
});

describe('allocation planning', () => {
  const lease = { startDate: new Date('2026-06-01T12:00:00Z'), endDate: new Date('2027-06-01T12:00:00Z') };
  const ledger = (charges = [], over = {}) => ({ lease, charges, monthlyRentCents: 150000, dueDay: 1, creditCents: 0, ...over });
  const charge = (period, dueCents, paidCents) => ({
    id: `c_${period}`, period, dueCents, paidCents, dueDate: `${period}-01`, outstandingCents: dueCents - paidCents, paidAmountUnknown: false,
  });

  it('applies a payment to this month\'s rent when nothing older is owed', () => {
    const plan = planAllocation({ ledger: ledger(), amountCents: 150000, currentPeriod: '2026-12' });
    expect(plan.lines.map((l) => [l.period, l.applyCents, l.isNew])).toEqual([['2026-12', 150000, true]]);
    expect(plan.creditCents).toBe(0);
  });

  it('pays the oldest balance first', () => {
    const plan = planAllocation({ ledger: ledger([charge('2026-11', 150000, 50000)]), amountCents: 150000, currentPeriod: '2026-12' });
    expect(plan.lines.map((l) => [l.period, l.applyCents])).toEqual([['2026-11', 100000], ['2026-12', 50000]]);
  });

  it('spills an overpayment into the following months', () => {
    const plan = planAllocation({ ledger: ledger(), amountCents: 200000, targetPeriods: ['2026-12'], currentPeriod: '2026-12' });
    expect(plan.lines.map((l) => [l.period, l.applyCents, l.kind])).toEqual([['2026-12', 150000, 'target'], ['2027-01', 50000, 'spill']]);
  });

  it('never bills past the end of the lease: the rest is credit', () => {
    const short = { startDate: new Date('2026-06-01T12:00:00Z'), endDate: new Date('2027-01-01T12:00:00Z') };
    const plan = planAllocation({ ledger: ledger([], { lease: short }), amountCents: 400000, targetPeriods: ['2026-12'], currentPeriod: '2026-12' });
    expect(plan.lines.map((l) => l.period)).toEqual(['2026-12']);
    expect(plan.creditCents).toBe(250000);
  });

  it('marks a month before the lease started', () => {
    const plan = planAllocation({ ledger: ledger(), amountCents: 150000, targetPeriods: ['2026-04'], currentPeriod: '2026-12' });
    expect(plan.targetLines[0].beforeLease).toBe(true);
  });
});

describe('picking from a list of tenants', () => {
  const options = [
    { index: 1, leaseId: 'l1', name: 'Alex Martin', firstName: 'Alex', lastName: 'Martin', unitName: 'Unit 3' },
    { index: 2, leaseId: 'l2', name: 'Alex Kim', firstName: 'Alex', lastName: 'Kim', unitName: 'Unit 5' },
  ];
  it('understands numbers, ordinals, surnames and units', () => {
    expect(matchOption('2', options).leaseId).toBe('l2');
    expect(matchOption('the first one', options).leaseId).toBe('l1');
    expect(matchOption('Kim', options).leaseId).toBe('l2');
    expect(matchOption('unit 3', options).leaseId).toBe('l1');
    expect(matchOption('Alex Kim (Unit 5)', options).leaseId).toBe('l2');
  });
  it('does not guess when the reply fits both or neither', () => {
    expect(matchOption('Alex', options)).toBeNull();
    expect(matchOption('banana', options)).toBeNull();
    expect(matchOption('9', options)).toBeNull();
  });
});
