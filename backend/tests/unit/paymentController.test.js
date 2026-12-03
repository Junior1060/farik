 const mockPrisma = {
  lease: { findFirst: jest.fn() },
  property: { findMany: jest.fn() },
  payment: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), findMany: jest.fn() },
  $queryRaw: jest.fn(),
  $transaction: jest.fn((fn) => fn(mockPrisma)),
};
jest.mock('../../src/lib/prisma', () => mockPrisma);

const paymentController = require('../../src/controllers/paymentController');

function mockReqRes({ params = {}, body = {}, query = {}, landlordId = 'landlord-1' } = {}) {
  const req = { params, body, query, user: { landlordProfile: { id: landlordId } } };
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(payload) { this.body = payload; return this; } };
  const next = jest.fn();
  return { req, res, next };
}

afterEach(() => jest.clearAllMocks());

describe('paymentController.create — cross-landlord IDOR protection', () => {
  const validBody = { leaseId: 'lease-1', tenantId: 'attacker-supplied-tenant-id', amount: 1500, dueDate: '2026-08-01' };

  it('404s and never creates a payment when the lease does not belong to this landlord', async () => {
    mockPrisma.lease.findFirst.mockResolvedValue(null);
    const { req, res, next } = mockReqRes({ body: validBody });

    await paymentController.create(req, res, next);

    expect(res.statusCode).toBe(404);
    expect(mockPrisma.payment.create).not.toHaveBeenCalled();
  });

  it('derives tenantId from the owned lease rather than trusting the request body', async () => {
    mockPrisma.lease.findFirst.mockResolvedValue({ id: 'lease-1', tenantId: 'real-tenant-1' });
    mockPrisma.payment.create.mockResolvedValue({ id: 'pay-1' });
    const { req, res, next } = mockReqRes({ body: validBody });

    await paymentController.create(req, res, next);

    expect(mockPrisma.payment.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ tenantId: 'real-tenant-1', leaseId: 'lease-1' }),
    }));
  });
});

describe('paymentController.update — cross-landlord IDOR protection', () => {
  it('404s and never updates when the payment does not belong to this landlord', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(null);
    const { req, res, next } = mockReqRes({ params: { id: 'other-landlords-payment' }, body: { status: 'PAID' } });

    await paymentController.update(req, res, next);

    expect(res.statusCode).toBe(404);
    expect(mockPrisma.payment.update).not.toHaveBeenCalled();
  });

  it('updates when ownership check passes', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue({ id: 'pay-1', leaseId: 'lease-1', amount: 1500, amountPaid: 0, status: 'PENDING', allocations: [] });
    mockPrisma.payment.update.mockResolvedValue({ id: 'pay-1', status: 'PAID' });
    const { req, res, next } = mockReqRes({ params: { id: 'pay-1' }, body: { status: 'PAID' } });

    await paymentController.update(req, res, next);

    expect(res.body.payment.status).toBe('PAID');
  });
});

describe('paymentController — amount paid on each rent charge', () => {
  const charge = (over = {}) => ({ id: 'pay-1', leaseId: 'lease-1', amount: 1500, amountPaid: 0, status: 'PENDING', allocations: [], ...over });

  it('marks the whole charge received when created as paid', async () => {
    mockPrisma.lease.findFirst.mockResolvedValue({ id: 'lease-1', tenantId: 't-1', monthlyRent: 1500 });
    mockPrisma.payment.create.mockResolvedValue({ id: 'pay-1' });
    const { req, res, next } = mockReqRes({ body: { leaseId: 'lease-1', tenantId: 't-1', amount: 1500, dueDate: '2026-12-01', status: 'PAID' } });
    await paymentController.create(req, res, next);
    expect(mockPrisma.payment.create.mock.calls[0][0].data).toMatchObject({ amount: 1500, amountPaid: 1500, status: 'PAID' });
  });

  it('stores a part payment from the form as received against the full rent', async () => {
    mockPrisma.lease.findFirst.mockResolvedValue({ id: 'lease-1', tenantId: 't-1', monthlyRent: 1500 });
    mockPrisma.payment.create.mockResolvedValue({ id: 'pay-1' });
    const { req, res, next } = mockReqRes({ body: { leaseId: 'lease-1', tenantId: 't-1', amount: 600, dueDate: '2026-12-01', status: 'PARTIAL' } });
    await paymentController.create(req, res, next);
    expect(mockPrisma.payment.create.mock.calls[0][0].data).toMatchObject({ amount: 1500, amountPaid: 600, status: 'PARTIAL' });
  });

  it('locks the lease and sets the paid amount when a charge is marked paid', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(charge());
    mockPrisma.payment.update.mockResolvedValue({ id: 'pay-1', status: 'PAID' });
    const { req, res, next } = mockReqRes({ params: { id: 'pay-1' }, body: { status: 'PAID' } });
    await paymentController.update(req, res, next);
    expect(mockPrisma.$queryRaw).toHaveBeenCalled();
    expect(mockPrisma.payment.update.mock.calls[0][0].data).toMatchObject({ status: 'PAID', amountPaid: 1500 });
  });

  it('refuses to mark a charge unpaid while assistant-recorded receipts are applied to it', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(charge({ status: 'PARTIAL', amountPaid: 500, allocations: [{ amount: 500 }] }));
    const { req, res, next } = mockReqRes({ params: { id: 'pay-1' }, body: { status: 'PENDING' } });
    await paymentController.update(req, res, next);
    expect(res.statusCode).toBe(409);
    expect(mockPrisma.payment.update).not.toHaveBeenCalled();
  });

  it('clears the paid amount when a manually paid charge is set back to pending', async () => {
    mockPrisma.payment.findFirst.mockResolvedValue(charge({ status: 'PAID', amountPaid: 1500 }));
    mockPrisma.payment.update.mockResolvedValue({ id: 'pay-1', status: 'PENDING' });
    const { req, res, next } = mockReqRes({ params: { id: 'pay-1' }, body: { status: 'PENDING' } });
    await paymentController.update(req, res, next);
    expect(mockPrisma.payment.update.mock.calls[0][0].data).toMatchObject({ status: 'PENDING', amountPaid: 0 });
  });

  it('summarises money received and money still owing', async () => {
    mockPrisma.property.findMany.mockResolvedValue([{ id: 'prop-1' }]);
    mockPrisma.payment.findMany.mockResolvedValue([
      { status: 'PAID', amount: 1500, amountPaid: 1500 },
      { status: 'PARTIAL', amount: 1200, amountPaid: 450.5 },
      { status: 'PENDING', amount: 900, amountPaid: 0 },
      { status: 'OVERDUE', amount: 1000, amountPaid: 0 },
    ]);
    const { req, res, next } = mockReqRes();
    await paymentController.getAll(req, res, next);
    expect(res.body.summary).toEqual({ totalCollected: 1950.5, totalPending: 900, totalOverdue: 1000, totalPartial: 749.5 });
  });
});
