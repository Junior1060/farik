const { z } = require('zod');
const prisma = require('../lib/prisma');
const { toCents, fromCents } = require('../services/payments/money');
const { lockLeases } = require('../services/payments/ledgerService');

// A Payment row is one rent charge: `amount` is what is due and `amountPaid` is how
// much of it has been received (in full, in part, by Stripe, or through receipts the
// payment assistant recorded, which are linked to it by PaymentAllocation rows).
const paymentSchema = z.object({
  leaseId: z.string(),
  tenantId: z.string(),
  amount: z.number().positive(),
  amountPaid: z.number().nonnegative().optional(),
  dueDate: z.string(),
  paidDate: z.string().optional().nullable(),
  status: z.enum(['PAID', 'PENDING', 'OVERDUE', 'PARTIAL']).optional(),
  description: z.string().optional(),
});

const outstanding = (p) => fromCents(Math.max(0, toCents(p.amount) - toCents(p.amountPaid || 0)));
const sum = (rows, pick) => fromCents(rows.reduce((s, p) => s + toCents(pick(p)), 0));

const getAll = async (req, res, next) => {
  try {
    const landlordId = req.user.landlordProfile.id;
    const properties = await prisma.property.findMany({ where: { landlordId }, select: { id: true } });
    const propertyIds = properties.map((p) => p.id);

    const { status, tenantId, month } = req.query;
    const where = { lease: { unit: { propertyId: { in: propertyIds } } } };

    if (status) where.status = status;
    if (tenantId) where.tenantId = tenantId;
    if (month) {
      const [year, m] = month.split('-');
      where.dueDate = {
        gte: new Date(Number(year), Number(m) - 1, 1),
        lt: new Date(Number(year), Number(m), 1),
      };
    }

    const payments = await prisma.payment.findMany({
      where,
      include: {
        tenant: true,
        lease: { include: { unit: { include: { property: true } } } },
        // Receipts recorded against this charge (method and date for the table).
        allocations: {
          where: { receipt: { status: 'ACTIVE' } },
          select: { id: true, amount: true, receipt: { select: { id: true, method: true, receivedDate: true } } },
        },
      },
      orderBy: { dueDate: 'desc' },
    });

    // Collected is money actually received, including part payments; the other cards
    // are what is still owed on charges in that state.
    const totalCollected = sum(payments, (p) => p.amountPaid || 0);
    const totalPending = sum(payments.filter((p) => p.status === 'PENDING'), outstanding);
    const totalOverdue = sum(payments.filter((p) => p.status === 'OVERDUE'), outstanding);
    const totalPartial = sum(payments.filter((p) => p.status === 'PARTIAL'), outstanding);

    res.json({ payments, summary: { totalCollected, totalPending, totalOverdue, totalPartial } });
  } catch (err) {
    next(err);
  }
};

const create = async (req, res, next) => {
  try {
    const landlordId = req.user.landlordProfile.id;
    const data = paymentSchema.parse(req.body);

    // Verify the lease belongs to this landlord's own properties, and derive tenantId
    // from the lease itself rather than trusting the request body — otherwise any
    // landlord could forge a payment against any lease/tenant in the database.
    const lease = await prisma.lease.findFirst({
      where: { id: data.leaseId, unit: { property: { landlordId } } },
    });
    if (!lease) return res.status(404).json({ error: 'Lease not found' });

    const status = data.status || 'PENDING';
    let amount = data.amount;
    let amountPaid = 0;
    if (status === 'PAID') {
      amountPaid = amount;
    } else if (status === 'PARTIAL') {
      if (data.amountPaid !== undefined) {
        amountPaid = Math.min(data.amountPaid, amount);
      } else if (lease.monthlyRent && amount < lease.monthlyRent) {
        // The Record Payment form sends the amount received for a part payment.
        amountPaid = amount;
        amount = lease.monthlyRent;
      }
    }

    const payment = await prisma.payment.create({
      data: {
        leaseId: lease.id,
        tenantId: lease.tenantId,
        amount,
        amountPaid,
        dueDate: new Date(data.dueDate),
        paidDate: data.paidDate ? new Date(data.paidDate) : null,
        status,
        description: data.description,
      },
      include: { tenant: true, lease: { include: { unit: true } } },
    });
    res.status(201).json({ payment });
  } catch (err) {
    next(err);
  }
};

class PaymentUpdateConflict extends Error {
  constructor(message) {
    super(message);
    this.status = 409;
  }
}

const update = async (req, res, next) => {
  try {
    const landlordId = req.user.landlordProfile.id;
    const existing = await prisma.payment.findFirst({
      where: { id: req.params.id, lease: { unit: { property: { landlordId } } } },
    });
    if (!existing) return res.status(404).json({ error: 'Payment not found' });

    const data = paymentSchema.partial().parse(req.body);

    const payment = await prisma.$transaction(async (tx) => {
      // Same lock the assistant's ledger takes, so a manual edit and a recorded
      // receipt on this lease can't interleave.
      await lockLeases(tx, [existing.leaseId]);
      const current = await tx.payment.findFirst({
        where: { id: existing.id },
        include: { allocations: { where: { receipt: { status: 'ACTIVE' } }, select: { amount: true } } },
      });
      if (!current) throw new PaymentUpdateConflict('This payment was removed.');
      const allocatedCents = (current.allocations || []).reduce((s, a) => s + toCents(a.amount), 0);

      const updateData = {};
      if (data.amount !== undefined) updateData.amount = data.amount;
      if (data.paidDate !== undefined) updateData.paidDate = data.paidDate ? new Date(data.paidDate) : null;
      if (data.status) updateData.status = data.status;
      if (data.description !== undefined) updateData.description = data.description;
      if (data.dueDate) updateData.dueDate = new Date(data.dueDate);

      const status = data.status || current.status;
      const amountCents = toCents(data.amount !== undefined ? data.amount : current.amount);
      let paidCents = toCents(current.amountPaid || 0);
      if (status === 'PAID') {
        paidCents = amountCents;
      } else if (status === 'PENDING' || status === 'OVERDUE') {
        if (allocatedCents > 0) {
          throw new PaymentUpdateConflict(
            'Payments recorded through the assistant are applied to this rent. Undo them from the assistant before marking it unpaid.',
          );
        }
        paidCents = 0;
      } else if (status === 'PARTIAL') {
        if (data.amountPaid !== undefined) paidCents = toCents(data.amountPaid);
        // Paid → Partial without an amount: keep only what recorded receipts account
        // for (zero means the part already paid is unknown).
        else if (paidCents >= amountCents) paidCents = allocatedCents;
      }
      const finalPaidCents = Math.min(paidCents, amountCents);
      if (finalPaidCents < allocatedCents) {
        throw new PaymentUpdateConflict('Recorded payments already cover more than that. Correct them from the assistant first.');
      }
      updateData.amountPaid = fromCents(finalPaidCents);

      return tx.payment.update({
        where: { id: existing.id },
        data: updateData,
        include: { tenant: true, lease: { include: { unit: true } } },
      });
    });
    res.json({ payment });
  } catch (err) {
    if (err instanceof PaymentUpdateConflict) return res.status(409).json({ error: err.message });
    next(err);
  }
};

// Tenant: get their own payments
const getMyPayments = async (req, res, next) => {
  try {
    const tenantId = req.user.tenantProfile.id;
    const payments = await prisma.payment.findMany({
      where: { tenantId },
      include: { lease: { include: { unit: { include: { property: true } } } } },
      orderBy: { dueDate: 'desc' },
    });
    res.json({ payments });
  } catch (err) {
    next(err);
  }
};

module.exports = { getAll, create, update, getMyPayments };
