// Deterministic fallback interpreter, used when the AI service is not configured or
// fails (outage, timeout, invalid output). It produces the same interpretation shape
// as the model, so everything downstream — grounding, tenant resolution, validation,
// the ledger — is identical. Because pattern matching is cruder than the model, the
// orchestrator never auto-records from this parser: every write it proposes needs the
// landlord's explicit confirmation.
const T = require('./text');
const { looksLikeRelayedClaim, fractionsNamedIn } = require('./grounding');

const NUMBER_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, couple: 2, 'couple of': 2, few: 3 };
const ORDINAL_WORDS = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6 };
const MONTH_ALT = T.MONTHS.map((names) => names.join('|')).join('|');

function blank(intent) {
  return { intent, payments: [], tenant: null, period: null, target: null, changes: null, optionNumber: null };
}

function optionNumberFrom(t) {
  const m = t.match(/^(?:the\s+|option\s+|number\s+|#)?(\d{1,2}|first|second|third|fourth|fifth|sixth)(?:st|nd|rd|th)?(?:\s+one)?(?:\s+please)?$/);
  if (!m) return null;
  return ORDINAL_WORDS[m[1]] || Number(m[1]) || null;
}

/** Spans of the text that hold a date ("dec 3", "on the 3rd", "3 days ago") and must not be read as money. */
function dateSpans(t) {
  const spans = [];
  const patterns = [
    new RegExp(`\\b(?:${MONTH_ALT})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?\\b(?:,?\\s*20\\d\\d)?`, 'g'),
    new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MONTH_ALT})\\b`, 'g'),
    /\bthe\s+\d{1,2}(?:st|nd|rd|th)\b/g,
    /\bon\s+the\s+\d{1,2}(?:st|nd|rd|th)?\b/g,
    /\b\d+\s+days?\s+ago\b/g,
    /\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g,
    /\b20\d\d\b/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(t)) !== null) spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function unitFrom(t) {
  const m = t.match(/(?:\b(?:unit|apt|apartment|suite|ste)\b\.?\s*#?\s*|#\s*)([a-z]?\d+[a-z]?)\b/);
  return m ? { unit: m[1], span: [m.index, m.index + m[0].length] } : null;
}

function blankOut(t, spans) {
  let out = t;
  for (const [a, b] of spans) out = out.slice(0, a) + ' '.repeat(b - a) + out.slice(b);
  return out;
}

function amountFrom(t, extraSpans = []) {
  const cleaned = blankOut(t, [...dateSpans(t), ...extraSpans]);
  const dollar = cleaned.match(/\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?/);
  const worded = cleaned.match(/\b(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s?(?:dollars|bucks|cad)\b/);
  const kilo = cleaned.match(/\b(\d+(?:\.\d)?)k\b/);
  const bare = cleaned.match(/\b(\d{1,3}(?:,\d{3})+|\d{2,6})(?:\.(\d{1,2}))?\b/);
  const pick = dollar || worded || bare;
  if (kilo && !dollar && !worded) return Number(kilo[1]) * 1000;
  if (!pick) return null;
  const value = Number(`${pick[1].replace(/,/g, '')}${pick[2] ? `.${pick[2]}` : ''}`);
  return value >= 1 ? value : null;
}

function amountRefFrom(t, extraSpans) {
  const value = amountFrom(t, extraSpans);
  if (value !== null) return { kind: 'exact', value, fraction: null };
  const fractions = fractionsNamedIn(t);
  if (fractions.length) return { kind: 'fraction', value: null, fraction: fractions[0] };
  if (/\b(some|part of|partial|a bit|something)\b/.test(t)) return { kind: 'unspecified', value: null, fraction: null };
  return { kind: 'full', value: null, fraction: null };
}

/** Rental months: "this/last/next month" and month names not used as a date. */
function periodRefsFrom(t) {
  const refs = [];
  if (/\b(this|current) month\b|\bthis month'?s\b/.test(t)) refs.push({ kind: 'current', month: null, year: null });
  if (/\b(last|previous|past) month\b|\blast month'?s\b/.test(t)) refs.push({ kind: 'previous', month: null, year: null });
  if (/\b(next|upcoming|following) month\b|\bnext month'?s\b/.test(t)) refs.push({ kind: 'next', month: null, year: null });
  const datesBlanked = blankOut(t, dateSpans(t).filter(([a, b]) => !/^20\d\d$/.test(t.slice(a, b))));
  T.MONTHS.forEach((names, i) => {
    const re = new RegExp(`\\b(${names.join('|')})\\b\\.?(?:\\s+(20\\d\\d))?`);
    const m = datesBlanked.match(re);
    if (!m) return;
    if (i === 4 && !/\bmay\b(?=\s+(rent|20\d\d))|\b(for|of|in)\s+may\b/.test(datesBlanked)) return;
    refs.push({ kind: 'month', month: i + 1, year: m[2] ? Number(m[2]) : null });
  });
  return refs;
}

function dateRefFrom(t) {
  if (/\b(yesterday|last night)\b/.test(t)) return { kind: 'yesterday' };
  if (/\b(today|this morning|this afternoon|tonight|just now)\b/.test(t)) return { kind: 'today' };
  const ago = t.match(/\b(\d+|a|an|one|two|three|four|five|six|seven|couple of|few)\s+days?\s+ago\b/);
  if (ago) return { kind: 'days_ago', daysAgo: Number(ago[1]) || NUMBER_WORDS[ago[1]] || 1 };
  const wd = t.match(/\b(?:on|last|this past)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (wd) return { kind: 'weekday', weekday: wd[1] };
  const md = t.match(new RegExp(`\\b(${MONTH_ALT})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s*(20\\d\\d))?`));
  if (md) {
    const month = T.MONTHS.findIndex((names) => names.includes(md[1])) + 1;
    return { kind: 'date', month, day: Number(md[2]), year: md[3] ? Number(md[3]) : null };
  }
  const dm = t.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_ALT})\\b`));
  if (dm) {
    const month = T.MONTHS.findIndex((names) => names.includes(dm[2])) + 1;
    return { kind: 'date', month, day: Number(dm[1]), year: null };
  }
  const nth = t.match(/\bon\s+the\s+(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (nth) return { kind: 'date', month: null, day: Number(nth[1]), year: null, sameMonth: true };
  return null;
}

function withDateDefaults(ref, today) {
  if (!ref) return null;
  const full = { daysAgo: null, weekday: null, month: null, day: null, year: null, ...ref };
  if (full.sameMonth && today) {
    const [y, m] = today.split('-').map(Number);
    full.month = m;
    full.year = y;
  }
  delete full.sameMonth;
  return full;
}

function methodFrom(t) {
  return T.detectMethods(t)[0] || null;
}

const SUBJECT_FILLER = /^(?:(?:so|ok|okay|hey|hi|fyi|just|also|and|then|um|uh|farik|well|great|update|note|btw)[,:]?\s+)+/;

function tenantRefsFromSubject(subject, unit) {
  let s = (subject || '').replace(SUBJECT_FILLER, '').replace(/^(the\s+)?tenants?\s+/, '').trim();
  if (unit) s = blankOut(s, [[s.indexOf(unit.raw), s.indexOf(unit.raw) + unit.raw.length]].filter(([a]) => a >= 0)).trim();
  s = s.replace(/\b(in|from|at)\s*$/, '').replace(/\s+/g, ' ').trim();
  if (!s && unit) return [{ name: null, unit: unit.unit, refersToPrevious: false }];
  if (/^(he|she|they|him|her|them)$/.test(s)) return [{ name: null, unit: null, refersToPrevious: true }];
  const parts = s.split(/\s*,\s*|\s+and\s+|\s*&\s*/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return [];
  return parts.map((p, i) => ({
    name: p.replace(/'s$/, '') || null,
    unit: i === 0 && unit ? unit.unit : null,
    refersToPrevious: false,
  }));
}

function parseRecord(t, today) {
  const unitMatch = unitFrom(t);
  const unit = unitMatch ? { unit: unitMatch.unit, raw: t.slice(unitMatch.span[0], unitMatch.span[1]) } : null;

  let subject = null;
  const verb = t.match(/\b(has paid|have paid|has sent|paid|pays|sent|e-?transferred|transferred|dropped off|handed|gave me|brought)\b/);
  if (verb) subject = t.slice(0, verb.index).trim();
  const from = t.match(/\bfrom\s+([a-z][a-z'.\- ]{1,60}?)(?=\s+(?:for|on|by|via|through|with|yesterday|today|last|this|in|of)\b|\s*\$|\s+\d|[,.!?]|$)/);
  if ((!subject || /^(i|we|i've|i have|just|got|received|i got|i received)$/.test(subject)) && from) subject = from[1];
  if (subject && /^(i|we)\b/.test(subject) && !from) subject = null;

  const tenants = tenantRefsFromSubject(subject, unit);
  const amount = amountRefFrom(t, unitMatch ? [unitMatch.span] : []);
  const periods = periodRefsFrom(t);
  const paidOn = withDateDefaults(dateRefFrom(t), today);
  const method = methodFrom(t);
  const relayed = looksLikeRelayedClaim(t);

  const list = tenants.length ? tenants : [{ name: null, unit: unit ? unit.unit : null, refersToPrevious: false }];
  return {
    ...blank('record_payment'),
    payments: list.map((tenant) => ({ tenant, amount, periods, paidOn, method, relayedTenantClaim: relayed })),
  };
}

function possessiveName(t) {
  const m = t.match(/\b([a-z][a-z'-]+(?:\s+[a-z][a-z'-]+)?)'s\s+(?:last\s+|latest\s+|most recent\s+|recent\s+)?(?:payment|rent|entry|balance)\b/);
  if (!m) return null;
  const name = m[1].replace(/^(correct|change|fix|update|adjust|amend|edit|undo|reverse|void|delete|remove|cancel)\s+/, '');
  return /^(that|this|the|last|it)$/.test(name) ? null : { name, unit: null, refersToPrevious: false };
}

/**
 * @param {string} message
 * @param {{ today?: string }} [options] today ('YYYY-MM-DD') fills the month of "on the 3rd"
 * @returns {object} an object matching interpretationSchema
 */
const CONFIRM_REPLY = /^(?:(?:yes|yep|yeah|yup|confirm(?:ed)?|correct|do it|go ahead|ok(?:ay)?|sure|please do|record it|looks good|that'?s right|sounds good|y)[\s,.!]*)+(?:(?:thanks|thank you|please)[\s,.!]*)?$/;
const CANCEL_REPLY = /^(?:(?:no|nope|nah|cancel(?: it| that)?|stop|never ?mind|don'?t(?: record (?:it|that))?|forget it|n)[\s,.!]*)+(?:(?:thanks|thank you|please)[\s,.!]*)?$/;

function parseRule(message, { today } = {}) {
  const t = T.normalize(T.sanitizeInput(message));
  if (!t) return blank('unsupported');
  const words = t.split(' ');

  // Only a reply that is nothing but a yes or a no: "Correct John's last payment to
  // $950" and "no, it was $900" are instructions, not answers.
  if (CONFIRM_REPLY.test(t)) return blank('confirm');
  if (CANCEL_REPLY.test(t)) return blank('cancel');

  const option = optionNumberFrom(t);
  if (option) return { ...blank('select_option'), optionNumber: option };

  if (words.length <= 6 && /\b(help|what can you do|how does this work)\b/.test(t)) return blank('help');

  // "Record a rent payment" with no tenant yet: ask who paid.
  if (/^(?:i want to |i'?d like to |let'?s |please )?(?:record|log|add|enter|note)(?: a| an| new| another)* (?:rent )?payment[.!]?$/.test(t)) {
    return blank('record_payment');
  }

  if (/\b(who|which (tenants?|units?|people))\b.*\b(hasn'?t|has not|haven'?t|have not|not yet|didn'?t|did not|still owes?|owes?|owing|unpaid|overdue|late|behind|outstanding|missing)\b/.test(t)
    || /\b(show|list|see)\b.*\b(unpaid|overdue|late|outstanding|delinquent)\b/.test(t)
    || /^(unpaid|overdue|late|outstanding)\b/.test(t)) {
    const period = periodRefsFrom(t)[0] || null;
    return { ...blank('list_overdue_payments'), period };
  }

  if (/\bhow much\b.*\b(collect|collected|received|receive|brought in|taken in|made|come in)\b/.test(t)
    || /\b(summar(y|ize|ise)|totals?|rent roll|collection rate)\b/.test(t)) {
    return { ...blank('get_payment_summary'), period: periodRefsFrom(t)[0] || null };
  }

  if (/\b(undo|reverse|void|delete|remove|take back|back out|cancel)\b/.test(t) && /\b(payment|that|it|last|entry|this|one)\b/.test(t)) {
    const tenant = possessiveName(t);
    return { ...blank('reverse_payment'), target: tenant ? 'last_payment' : 'previous_message', tenant };
  }

  const correction = t.match(/\b(correct|change|fix|update|adjust|amend|edit)\b.*?\bto\s+(\$?\s?[\d,]+(?:\.\d{1,2})?)/)
    || t.match(/\bmake\s+(it|that|this)\s+(\$?\s?[\d,]+(?:\.\d{1,2})?)/)
    || t.match(/\b(it|that) was (?:actually |really )?(\$\s?[\d,]+(?:\.\d{1,2})?|\d[\d,]*(?:\.\d{1,2})?)\b/);
  if (correction) {
    const amount = T.extractNumbers(correction[2])[0] || null;
    const tenant = possessiveName(t);
    return {
      ...blank('correct_payment'),
      target: tenant ? 'last_payment' : 'previous_message',
      tenant,
      changes: { amount, method: methodFrom(t), paidOn: null, periods: [] },
    };
  }
  if (/\b(actually|it was|that was|correction)\b/.test(t) && methodFrom(t) && !/\bpaid\b/.test(t)) {
    return { ...blank('provide_details'), changes: { amount: null, method: methodFrom(t), paidOn: null, periods: [] } };
  }

  const owes = t.match(/\b(?:how much|what)\s+(?:does|do|did)\s+(.+?)\s+(?:still\s+)?owe\b/)
    || t.match(/\b(?:balance|outstanding|owing)\s+(?:for|of)\s+(.+?)(?:[?.!]|$)/)
    || t.match(/^(?:what'?s|what is|show|check)\s+(.+?)'s\s+balance\b/)
    || t.match(/\bis\s+(.+?)\s+(?:behind|paid up|up to date|caught up)\b/);
  if (owes) {
    const unitMatch = unitFrom(owes[1]);
    const name = unitMatch ? null : owes[1].replace(/^(the\s+)?tenant\s+/, '').replace(/'s$/, '');
    return { ...blank('get_outstanding_balance'), tenant: { name: name || null, unit: unitMatch ? unitMatch.unit : null, refersToPrevious: /^(he|she|they)$/.test(owes[1]) } };
  }

  const find = t.match(/\b(?:who (?:lives|is|'s|rents) in|who'?s in|find|look ?up|search for|show me)\s+(.+?)(?:[?.!]|$)/);
  if (find && !/\b(paid|unpaid|overdue)\b/.test(t)) {
    const unitMatch = unitFrom(find[1]);
    return { ...blank('find_tenant'), tenant: { name: unitMatch ? null : find[1], unit: unitMatch ? unitMatch.unit : null, refersToPrevious: false } };
  }

  if (/\b(paid|pays|has paid|sent|e-?transferred|transferred|dropped off|handed|gave me|payment from|received|got)\b/.test(t)) {
    return parseRecord(t, today);
  }

  // A bare detail, e.g. the answer to "How much did Sarah pay?" ("$850", "cash", "for November").
  const value = amountFrom(t);
  const periods = periodRefsFrom(t);
  const paidOn = withDateDefaults(dateRefFrom(t), today);
  const method = methodFrom(t);
  if (value !== null || periods.length || paidOn || method) {
    return { ...blank('provide_details'), changes: { amount: value, method, paidOn, periods } };
  }

  return blank('unsupported');
}

module.exports = { parseRule };
