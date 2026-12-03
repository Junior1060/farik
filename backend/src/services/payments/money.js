// Money is stored as dollars in Float columns (the schema predates this module), so
// every calculation here happens in integer cents and is converted back only when a
// value is written. Never add or compare Float dollar amounts directly.

function toCents(dollars) {
  const n = Number(dollars);
  if (!Number.isFinite(n)) throw new TypeError(`Not a money amount: ${dollars}`);
  return Math.round(n * 100);
}

function fromCents(cents) {
  return Math.round(cents) / 100;
}

const wholeFormat = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', minimumFractionDigits: 0, maximumFractionDigits: 0 });
const centsFormat = new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** $1,200 for whole dollars, $1,200.50 otherwise. Farik bills in CAD (see stripeController). */
function formatMoney(cents) {
  return cents % 100 === 0 ? wholeFormat.format(cents / 100) : centsFormat.format(cents / 100);
}

module.exports = { toCents, fromCents, formatMoney };
