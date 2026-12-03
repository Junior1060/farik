// Grounding: every value the language model extracts must be traceable to words the
// landlord actually typed. An amount must appear as a number in the message, a payment
// method must be named, a month must be named, a tenant's name must be (a misspelling
// of) words in the message. Anything that is not is dropped — the assistant then asks
// for it rather than acting on something the model supplied. This is what stops a
// hallucinated "$1,200" or "e-transfer" from ever reaching the ledger.
const T = require('./text');

const FRACTION_WORDS = [
  [/\bhalf\b|\b1\/2\b/, 0.5],
  [/\b(a |one )?quarter\b|\b1\/4\b/, 0.25],
  [/\bthree quarters\b|\b3\/4\b/, 0.75],
  [/\btwo thirds\b|\b2\/3\b/, 2 / 3],
  [/\b(a |one )?third\b|\b1\/3\b/, 1 / 3],
];

/** Fractions of the rent the text names ("half", "a third", "25%"). */
function fractionsNamedIn(text) {
  const t = T.normalize(text);
  const out = FRACTION_WORDS.filter(([re]) => re.test(t)).map(([, f]) => f);
  const pct = /\b(\d{1,3})\s?(%|percent)/g;
  let m;
  while ((m = pct.exec(t)) !== null) {
    const n = Number(m[1]);
    if (n > 0 && n <= 100) out.push(n / 100);
  }
  return out;
}

const CLAIM_RE = /\b(says|said|claims?|claimed|told me|texted|messaged|emailed|called to say|let me know|mentioned|supposedly|apparently|insists)\b/;

/**
 * The landlord is passing on what a tenant said rather than confirming money arrived:
 * "John says he paid", or a pasted tenant text ("Hi, I sent the rent yesterday").
 */
function looksLikeRelayedClaim(message) {
  const t = T.normalize(message);
  const paidWord = /\b(paid|sent|transferred|e-?transferred|dropped off|mailed|deposited)\b/;
  if (CLAIM_RE.test(t) && paidWord.test(t)) return true;
  if (/^(hi|hey|hello|good (morning|afternoon|evening))\b/.test(t) && /\bi\s+(just\s+)?(paid|sent|e-?transferred|transferred|dropped off)\b/.test(t)) return true;
  return /"[^"]*\bi\s+(just\s+)?(paid|sent|e-?transferred|transferred)\b[^"]*"/.test(t);
}

function wordsOf(message) {
  return T.normalize(message).replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter(Boolean);
}

function tokenAppears(token, messageTokens) {
  return messageTokens.some((m) => m === token
    || (m.length >= 3 && token.startsWith(m))
    || (token.length >= 3 && m.startsWith(token))
    || T.nicknameMatch(m, token)
    || (token.length >= 4 && T.editDistance(m, token) <= 2));
}

function groundTenantRef(ref, message, dropped, label) {
  if (!ref) return ref;
  const out = { ...ref };
  if (out.name) {
    const messageTokens = T.nameTokens(message);
    const kept = T.nameTokens(out.name).filter((tok) => tokenAppears(tok, messageTokens));
    if (!kept.length) {
      dropped.push(`${label}.name`);
      out.name = null;
    } else {
      // Keep the words as written ("Nena", not "nena") for the replies that quote them.
      const keptSet = new Set(kept);
      const asWritten = out.name.trim().split(/\s+/)
        .filter((w) => { const tok = T.nameTokens(w)[0]; return tok && keptSet.has(tok); })
        .map((w) => w.replace(/['’]s$/i, '').replace(/[^\p{L}\p{N}'’-]/gu, ''))
        .filter(Boolean);
      out.name = asWritten.length === kept.length ? asWritten.join(' ') : kept.join(' ');
    }
  }
  if (out.unit) {
    const key = T.normalizeUnit(out.unit);
    if (!key || !wordsOf(message).map((w) => w.replace(/[^a-z0-9]/g, '')).includes(key)) {
      dropped.push(`${label}.unit`);
      out.unit = null;
    }
  }
  if (out.refersToPrevious && !T.PRONOUN_RE.test(T.normalize(message))) {
    dropped.push(`${label}.refersToPrevious`);
    out.refersToPrevious = false;
  }
  return out;
}

const RELATIVE_PERIOD_RE = {
  current: /\b(this|current|the) month|\bthis month'?s\b|\bmonth'?s rent\b|\bthis rent\b/,
  previous: /\b(last|previous|past|prior) month\b|\blast month'?s\b/,
  next: /\b(next|upcoming|following|coming) month\b|\bnext month'?s\b/,
};

function groundPeriods(periods, message, dropped, label) {
  const named = T.monthsNamedIn(message);
  const t = T.normalize(message);
  return (periods || []).filter((p) => {
    if (p.kind === 'month') {
      if (!named.includes(p.month)) { dropped.push(`${label}.month`); return false; }
      if (p.year && !t.includes(String(p.year))) p.year = null;
      return true;
    }
    if (!RELATIVE_PERIOD_RE[p.kind].test(t)) { dropped.push(`${label}.${p.kind}`); return false; }
    return true;
  });
}

function groundDateRef(ref, message, dropped, label) {
  if (!ref) return ref;
  const t = T.normalize(message);
  const ok = {
    today: () => /\b(today|this morning|this afternoon|this evening|tonight|just now|earlier)\b/.test(t),
    yesterday: () => /\b(yesterday|last night)\b/.test(t),
    days_ago: () => /\b(\d+|a|one|two|three|four|five|six|seven|couple of|few)\s+days?\s+ago\b/.test(t),
    weekday: () => Boolean(ref.weekday) && t.includes(ref.weekday),
    date: () => Boolean(ref.day) && T.extractNumbers(t).includes(ref.day)
      && (!ref.month || T.monthsNamedIn(t).includes(ref.month) || /\b\d{1,2}[/-]\d{1,2}\b/.test(t) || /\bthe \d{1,2}(st|nd|rd|th)?\b/.test(t)),
  }[ref.kind];
  if (!ok || !ok()) {
    dropped.push(`${label}.paidOn`);
    return null;
  }
  if (ref.kind === 'date' && ref.year && !t.includes(String(ref.year))) return { ...ref, year: null };
  return ref;
}

function groundAmount(amount, message, dropped, label) {
  if (!amount) return { kind: 'unspecified', value: null, fraction: null };
  if (amount.kind === 'exact') {
    if (amount.value === null || !T.amountAppearsIn(message, amount.value)) {
      dropped.push(`${label}.amount`);
      return { kind: 'unspecified', value: null, fraction: null };
    }
    return { kind: 'exact', value: amount.value, fraction: null };
  }
  if (amount.kind === 'fraction') {
    const named = fractionsNamedIn(message);
    if (amount.fraction === null || !named.some((f) => Math.abs(f - amount.fraction) < 0.01)) {
      dropped.push(`${label}.fraction`);
      return { kind: 'unspecified', value: null, fraction: null };
    }
    return { kind: 'fraction', value: null, fraction: amount.fraction };
  }
  return { kind: amount.kind, value: null, fraction: null };
}

function groundMethod(method, message, dropped, label) {
  if (!method) return null;
  if (method === 'OTHER') return /\b(other|some other way|another way)\b/.test(T.normalize(message)) ? 'OTHER' : null;
  if (!T.detectMethods(message).includes(method)) {
    dropped.push(`${label}.method`);
    return null;
  }
  return method;
}

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];

function groundOptionNumber(n, message) {
  if (!n) return null;
  const t = T.normalize(message);
  if (T.extractNumbers(t).includes(n)) return n;
  if (ORDINALS[n - 1] && t.includes(ORDINALS[n - 1])) return n;
  if (n === 1 && /\b(top|1st)\b/.test(t)) return 1;
  if (/\b(last one|the last)\b/.test(t)) return n;
  return null;
}

/**
 * @param {object} interpretation validated output of interpretationSchema
 * @param {string} message the landlord's message
 * @returns {{ interpretation: object, dropped: string[] }}
 */
function groundInterpretation(interpretation, message) {
  const dropped = [];
  const out = JSON.parse(JSON.stringify(interpretation));
  const relayed = looksLikeRelayedClaim(message);

  out.payments = (out.payments || []).map((p, i) => {
    const label = `payments[${i}]`;
    return {
      tenant: groundTenantRef(p.tenant, message, dropped, `${label}.tenant`),
      amount: groundAmount(p.amount, message, dropped, label),
      periods: groundPeriods(p.periods, message, dropped, label),
      paidOn: groundDateRef(p.paidOn, message, dropped, label),
      method: groundMethod(p.method, message, dropped, label),
      relayedTenantClaim: Boolean(p.relayedTenantClaim) || relayed,
    };
  });

  out.tenant = groundTenantRef(out.tenant, message, dropped, 'tenant');
  if (out.period) out.period = groundPeriods([out.period], message, dropped, 'period')[0] || null;
  if (out.changes) {
    const c = out.changes;
    out.changes = {
      amount: c.amount !== null && c.amount !== undefined && T.amountAppearsIn(message, c.amount) ? c.amount : null,
      method: groundMethod(c.method, message, dropped, 'changes'),
      paidOn: groundDateRef(c.paidOn, message, dropped, 'changes'),
      periods: groundPeriods(c.periods, message, dropped, 'changes'),
    };
    if (c.amount && out.changes.amount === null) dropped.push('changes.amount');
  }
  out.optionNumber = groundOptionNumber(out.optionNumber, message);
  return { interpretation: out, dropped };
}

module.exports = { groundInterpretation, looksLikeRelayedClaim, fractionsNamedIn };
