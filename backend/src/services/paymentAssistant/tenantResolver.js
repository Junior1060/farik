// Turns "John", "Jhon Smith", "Mike" or "unit 4" into one of the signed-in landlord's
// own tenants and leases. Every query is scoped to the landlord, so a name can only
// ever resolve to a tenant in their properties — never anyone else's.
//
// Match strength, strongest first: exact name word, common nickname (Mike → Michael),
// prefix of at least three letters (Mich → Michael), one or two typos (Jhon → John).
// A typo-level match is reported as `fuzzy` so callers can ask before acting on it.
const prisma = require('../../lib/prisma');
const T = require('./text');

const MATCH_RANK = { exact: 4, unit: 4, nickname: 3, prefix: 2, fuzzy: 1 };

function scoreToken(q, nameToks) {
  let best = { score: 0, type: null };
  for (const t of nameToks) {
    let candidate = null;
    if (q === t) candidate = { score: 1, type: 'exact' };
    else if (T.nicknameMatch(q, t)) candidate = { score: 0.95, type: 'nickname' };
    else if (q.length >= 3 && t.startsWith(q)) candidate = { score: 0.9, type: 'prefix' };
    else if (q.length >= 4 && T.editDistance(q, t) <= (q.length >= 7 ? 2 : 1)) candidate = { score: 0.75, type: 'fuzzy' };
    if (candidate && candidate.score > best.score) best = candidate;
  }
  return best;
}

/** Score of a spoken name against one tenant, or null when any word fails to match. */
function scoreName(query, tenant) {
  const queryToks = T.nameTokens(query);
  if (!queryToks.length) return null;
  const nameToks = T.nameTokens(`${tenant.firstName} ${tenant.lastName}`);
  let total = 0;
  let weakest = 'exact';
  for (const q of queryToks) {
    const s = scoreToken(q, nameToks);
    if (s.score < 0.7) return null;
    total += s.score;
    if (MATCH_RANK[s.type] < MATCH_RANK[weakest]) weakest = s.type;
  }
  // "John Smith" (two matching words) outranks "John" alone.
  return { score: total / queryToks.length + 0.01 * (queryToks.length - 1), matchType: weakest };
}

function toCandidate(lease) {
  return {
    tenantId: lease.tenantId,
    leaseId: lease.id,
    firstName: lease.tenant.firstName,
    lastName: lease.tenant.lastName,
    name: `${lease.tenant.firstName} ${lease.tenant.lastName}`,
    unitName: lease.unit.name,
    propertyName: lease.unit.property.name,
    leaseStatus: lease.status,
    monthlyRent: lease.monthlyRent,
  };
}

/**
 * One candidate per tenant lease: every ACTIVE lease of a tenant, or their most
 * recent lease when none is active (a former tenant paying off arrears).
 */
async function loadCandidates(db, landlordId) {
  const leases = await db.lease.findMany({
    where: { unit: { property: { landlordId } } },
    include: { tenant: true, unit: { include: { property: true } } },
    orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }],
  });
  const byTenant = new Map();
  for (const lease of leases) {
    if (!byTenant.has(lease.tenantId)) byTenant.set(lease.tenantId, []);
    byTenant.get(lease.tenantId).push(lease);
  }
  const out = [];
  for (const tenantLeases of byTenant.values()) {
    const active = tenantLeases.filter((l) => l.status === 'ACTIVE');
    for (const lease of active.length ? active : [tenantLeases[0]]) out.push(toCandidate(lease));
  }
  return out;
}

function rankCompare(a, b) {
  return (b.score - a.score)
    || ((b.leaseStatus === 'ACTIVE') - (a.leaseStatus === 'ACTIVE'))
    || a.name.localeCompare(b.name)
    || a.unitName.localeCompare(b.unitName);
}

/** Real tenants whose name is close to, but not a match for, what was typed. */
function nearMisses(candidates, name) {
  const queryToks = T.nameTokens(name);
  if (!queryToks.length) return [];
  return candidates
    .filter((c) => {
      const nameToks = T.nameTokens(c.name);
      return queryToks.some((q) => q.length >= 3 && nameToks.some((t) => T.editDistance(q, t) <= 2));
    })
    .slice(0, 3);
}

/**
 * @returns {Promise<{status: 'unique'|'ambiguous'|'none'|'conflict', candidate?: object, candidates: object[], suggestions?: object[]}>}
 */
async function resolveTenant({ landlordId, name = null, unit = null }, { db = prisma } = {}) {
  const all = await loadCandidates(db, landlordId);
  const unitKey = unit ? T.normalizeUnit(unit) : '';

  let pool = all;
  if (unitKey) pool = all.filter((c) => T.normalizeUnit(c.unitName) === unitKey);

  let scored;
  if (name) {
    scored = pool
      .map((c) => {
        const s = scoreName(name, c);
        return s ? { ...c, ...s } : null;
      })
      .filter(Boolean);
    if (unitKey && pool.length && !scored.length) {
      // "John in unit 4" but unit 4 is someone else: show both sides rather than guess.
      const byName = all.map((c) => {
        const s = scoreName(name, c);
        return s ? { ...c, ...s } : null;
      }).filter(Boolean);
      return { status: 'conflict', candidates: [...pool.map((c) => ({ ...c, score: 1, matchType: 'unit' })), ...byName].slice(0, 5) };
    }
  } else if (unitKey) {
    scored = pool.map((c) => ({ ...c, score: 1, matchType: 'unit' }));
  } else {
    return { status: 'none', candidates: [] };
  }

  scored.sort(rankCompare);
  if (!scored.length) {
    return { status: 'none', candidates: [], suggestions: name ? nearMisses(all, name) : [] };
  }

  const top = scored[0].score;
  let close = scored.filter((c) => c.score >= top - 0.04);
  // A tenant with an active lease beats an equally named former tenant.
  if (close.some((c) => c.leaseStatus === 'ACTIVE')) close = close.filter((c) => c.leaseStatus === 'ACTIVE');
  if (close.length === 1) return { status: 'unique', candidate: close[0], candidates: scored };
  return { status: 'ambiguous', candidates: close.slice(0, 6) };
}

/** A lease the landlord owns, as a candidate (for "he"/"she" follow-ups and option picks). */
async function candidateForLease({ landlordId, leaseId }, { db = prisma } = {}) {
  const lease = await db.lease.findFirst({
    where: { id: leaseId, unit: { property: { landlordId } } },
    include: { tenant: true, unit: { include: { property: true } } },
  });
  return lease ? { ...toCandidate(lease), score: 1, matchType: 'exact' } : null;
}

module.exports = { resolveTenant, candidateForLease, scoreName, loadCandidates };
