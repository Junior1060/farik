// Small, deterministic text helpers shared by the grounding checks, the fallback
// parser and the tenant resolver.

function normalize(text) {
  return String(text || '')
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strip control characters a pasted message may carry, keeping ordinary whitespace. */
function sanitizeInput(text) {
  return String(text || '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const NUMBER_RE = /\$?\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s?(k\b)?/gi;

/** Every number written in the text, as dollars ("$1,200" → 1200, "1.5k" → 1500). */
function extractNumbers(text) {
  const out = [];
  const s = String(text || '');
  let m;
  NUMBER_RE.lastIndex = 0;
  while ((m = NUMBER_RE.exec(s)) !== null) {
    const whole = Number(m[1].replace(/,/g, ''));
    let value = m[2] ? Number(`${whole}.${m[2]}`) : whole;
    if (m[3]) value *= 1000;
    out.push(value);
  }
  return out;
}

function amountAppearsIn(text, dollars) {
  const target = Math.round(dollars * 100);
  return extractNumbers(text).some((n) => Math.round(n * 100) === target);
}

const METHOD_PATTERNS = [
  ['E_TRANSFER', /\b(e[\s-]?transfer(?:red)?|etransfer|interac|emt|e[\s-]?mail money transfer)\b/],
  ['CHEQUE', /\b(cheques?|checks?|post[\s-]?dated)\b/],
  ['CASH', /\b(cash)\b/],
  ['BANK_TRANSFER', /\b(bank transfer|wire(?:d)?|direct deposit|eft|bank deposit|deposited)\b/],
  ['CREDIT_CARD', /\b(credit card|visa|mastercard|amex|american express)\b/],
  ['DEBIT_CARD', /\b(debit(?: card)?)\b/],
];

/** The payment methods named in the text, in the order of METHOD_PATTERNS. */
function detectMethods(text) {
  const t = normalize(text);
  return METHOD_PATTERNS.filter(([, re]) => re.test(t)).map(([method]) => method);
}

const METHOD_LABELS = {
  E_TRANSFER: 'E-transfer',
  CASH: 'Cash',
  CHEQUE: 'Cheque',
  BANK_TRANSFER: 'Bank transfer',
  CREDIT_CARD: 'Credit card',
  DEBIT_CARD: 'Debit card',
  STRIPE: 'Card (Stripe)',
  OTHER: 'Other',
};

const MONTHS = [
  ['january', 'jan'], ['february', 'feb'], ['march', 'mar'], ['april', 'apr'], ['may', 'may'], ['june', 'jun'],
  ['july', 'jul'], ['august', 'aug'], ['september', 'sept', 'sep'], ['october', 'oct'], ['november', 'nov'], ['december', 'dec'],
];

/** Month numbers (1-12) named in the text by name or abbreviation. */
function monthsNamedIn(text) {
  const t = normalize(text);
  const found = [];
  MONTHS.forEach((names, i) => {
    const re = new RegExp(`\\b(${names.join('|')})\\b\\.?`);
    // "may" is also a verb ("she may pay"): count it only beside rent words or a number.
    if (i === 4) {
      if (/\bmay\b(?=\s+(rent|\d|20\d\d))|\b(for|of|in)\s+may\b/.test(t)) found.push(5);
      return;
    }
    if (re.test(t)) found.push(i + 1);
  });
  return found;
}

const WEEKDAY_WORDS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** Restricted Damerau-Levenshtein distance (a transposition counts as one edit). */
function editDistance(a, b) {
  const s = a || '';
  const t = b || '';
  const d = Array.from({ length: s.length + 1 }, () => new Array(t.length + 1).fill(0));
  for (let i = 0; i <= s.length; i += 1) d[i][0] = i;
  for (let j = 0; j <= t.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[s.length][t.length];
}

// Common English short forms of given names. Only used to widen a match, never to
// invent a tenant: a nickname still has to meet a real tenant's real name.
const NICKNAMES = {
  mike: ['michael'], mick: ['michael'], micky: ['michael'],
  dave: ['david'], davey: ['david'],
  jon: ['john', 'jonathan'], johnny: ['john'],
  liz: ['elizabeth'], beth: ['elizabeth'], betty: ['elizabeth'], lizzie: ['elizabeth'], eliza: ['elizabeth'],
  bob: ['robert'], rob: ['robert'], robbie: ['robert'], bobby: ['robert'],
  bill: ['william'], will: ['william'], billy: ['william'],
  jim: ['james'], jimmy: ['james'], jamie: ['james'],
  sam: ['samuel', 'samantha'], sammy: ['samuel', 'samantha'],
  alex: ['alexander', 'alexandra', 'alexis'],
  chris: ['christopher', 'christina', 'christine'],
  kate: ['katherine', 'kathryn', 'catherine'], katie: ['katherine', 'kathryn', 'catherine'], cathy: ['catherine'], kathy: ['katherine', 'kathryn'],
  tom: ['thomas'], tommy: ['thomas'],
  dan: ['daniel'], danny: ['daniel'],
  matt: ['matthew'],
  nick: ['nicholas'], nicky: ['nicholas', 'nicole'],
  steve: ['steven', 'stephen'],
  tony: ['anthony'],
  joe: ['joseph'], joey: ['joseph'],
  ben: ['benjamin'], benny: ['benjamin'],
  andy: ['andrew'], drew: ['andrew'],
  pat: ['patrick', 'patricia'], patty: ['patricia'],
  jen: ['jennifer'], jenny: ['jennifer'],
  meg: ['megan', 'margaret'], maggie: ['margaret'], peggy: ['margaret'],
  sue: ['susan', 'suzanne'], susie: ['susan'],
  ed: ['edward'], eddie: ['edward'], ted: ['edward', 'theodore'],
  greg: ['gregory'],
  jeff: ['jeffrey'],
  ken: ['kenneth'], kenny: ['kenneth'],
  larry: ['lawrence'],
  ron: ['ronald'], ronnie: ['ronald'],
  tim: ['timothy'], timmy: ['timothy'],
  vicky: ['victoria'], tori: ['victoria'],
  abby: ['abigail'], gabby: ['gabriella', 'gabrielle'],
  becky: ['rebecca'], becca: ['rebecca'],
  mandy: ['amanda'],
  rick: ['richard'], rich: ['richard'], dick: ['richard'],
  charlie: ['charles'], chuck: ['charles'],
  fred: ['frederick'], freddie: ['frederick'],
  harry: ['harold', 'henry'], hank: ['henry'],
  jess: ['jessica'], jessie: ['jessica'],
  sophie: ['sophia'],
  izzy: ['isabella', 'isabel'], bella: ['isabella'],
  manny: ['manuel'],
  raj: ['rajesh'],
};

function nicknameMatch(a, b) {
  return (NICKNAMES[a] || []).includes(b) || (NICKNAMES[b] || []).includes(a);
}

const UNIT_WORDS = /\b(unit|units|apt|apartment|suite|ste|room|rm|number|no|house|townhouse|th|basement|bsmt|#)\b\.?/g;

/** "Unit #4", "apt 4", "4" → "4"; "Suite 12B" → "12b". */
function normalizeUnit(s) {
  return normalize(s).replace(/#/g, ' # ').replace(UNIT_WORDS, ' ').replace(/[^a-z0-9]/g, '');
}

const PRONOUN_RE = /\b(he|she|they|him|her|them|his|hers|their|theirs)\b/;

const STOP_NAME_WORDS = new Set([
  'the', 'mr', 'mrs', 'ms', 'miss', 'dr', 'tenant', 'tenants', 'from', 'in', 'at', 'of', 'and', 'my',
  'unit', 'apt', 'apartment', 'suite', 'room', 'basement',
]);

/** Lower-cased name tokens without honorifics or a trailing possessive. */
function nameTokens(name) {
  return normalize(name)
    .replace(/'s\b/g, '')
    .split(/[\s\-.,]+/)
    .map((t) => t.replace(/[^a-z']/g, '').replace(/'/g, ''))
    .filter((t) => t && !STOP_NAME_WORDS.has(t));
}

module.exports = {
  normalize,
  sanitizeInput,
  extractNumbers,
  amountAppearsIn,
  detectMethods,
  METHOD_LABELS,
  MONTHS,
  monthsNamedIn,
  WEEKDAY_WORDS,
  editDistance,
  nicknameMatch,
  normalizeUnit,
  PRONOUN_RE,
  nameTokens,
};
