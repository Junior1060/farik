import React from 'react';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import renderWithRouter from '../../test/renderWithRouter';
import PaymentsPage from '../PaymentsPage';

vi.mock('../../services/paymentService', () => ({ getPayments: vi.fn(), updatePayment: vi.fn(), createPayment: vi.fn() }));
vi.mock('../../services/tenantService', () => ({ getTenants: vi.fn() }));
vi.mock('../../services/leaseService', () => ({ getLeases: vi.fn() }));
vi.mock('../../services/paymentAssistantService', () => ({
  sendAssistantMessage: vi.fn(),
  getAssistantConversation: vi.fn(),
  confirmAssistantAction: vi.fn(),
  cancelAssistantAction: vi.fn(),
  undoAssistantReceipt: vi.fn(),
}));

const { getPayments, updatePayment } = await import('../../services/paymentService');
const { getTenants } = await import('../../services/tenantService');
const { getLeases } = await import('../../services/leaseService');
const { sendAssistantMessage } = await import('../../services/paymentAssistantService');

const row = (over) => ({
  id: 'p1',
  leaseId: 'l1',
  status: 'PENDING',
  amount: 1200,
  amountPaid: 0,
  dueDate: '2026-12-01T00:00:00.000Z',
  paidDate: null,
  tenant: { firstName: 'John', lastName: 'Smith' },
  lease: { unit: { name: 'Unit 204', property: { name: 'Maple Court' } } },
  allocations: [],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  getTenants.mockResolvedValue({ tenants: [] });
  getLeases.mockResolvedValue({ leases: [] });
});

describe('PaymentsPage with the payment assistant', () => {
  it('puts the assistant above the search and filters, keeping Record Payment', async () => {
    getPayments.mockResolvedValue({ payments: [row()], summary: { totalCollected: 0, totalPending: 1200, totalOverdue: 0, totalPartial: 0 } });
    renderWithRouter(<PaymentsPage />);
    const assistantInput = await screen.findByPlaceholderText('Tell Farik who paid rent...');
    const search = screen.getByPlaceholderText('Search by tenant or unit...');
    expect(assistantInput.compareDocumentPosition(search) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: /Record Payment/ })).toBeInTheDocument();
  });

  it('refreshes the table and summary cards after the assistant records a payment, without unmounting it', async () => {
    getPayments
      .mockResolvedValueOnce({ payments: [row()], summary: { totalCollected: 0, totalPending: 1200, totalOverdue: 0, totalPartial: 0 } })
      .mockResolvedValueOnce({
        payments: [row({ status: 'PAID', amountPaid: 1200, paidDate: '2026-12-03T12:00:00.000Z', allocations: [{ id: 'a1', amount: 1200, receipt: { id: 'r1', method: 'E_TRANSFER' } }] })],
        summary: { totalCollected: 1200, totalPending: 0, totalOverdue: 0, totalPartial: 0 },
      });
    sendAssistantMessage.mockResolvedValue({
      conversationId: 'conv-1',
      dataChanged: true,
      message: { id: 'a1', role: 'assistant', text: 'Payment recorded. $1,200 e-transfer from John Smith for December 2026.', cards: [] },
    });

    renderWithRouter(<PaymentsPage />);
    const input = await screen.findByPlaceholderText('Tell Farik who paid rent...');
    fireEvent.change(input, { target: { value: 'John paid his rent for this month' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText(/Payment recorded\. \$1,200 e-transfer/)).toBeInTheDocument();
    await waitFor(() => expect(getPayments).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('E-transfer')).toBeInTheDocument();
    const collected = screen.getByText('Collected').closest('div');
    expect(within(collected).getByText('$1,200')).toBeInTheDocument();
    // The conversation is still on screen after the refresh.
    expect(screen.getByText('John paid his rent for this month')).toBeInTheDocument();
  });

  it('shows how much of a partly paid rent came in', async () => {
    getPayments.mockResolvedValue({ payments: [row({ status: 'PARTIAL', amount: 850, amountPaid: 500 })], summary: { totalCollected: 500, totalPending: 0, totalOverdue: 0, totalPartial: 350 } });
    renderWithRouter(<PaymentsPage />);
    expect(await screen.findByText('$500 paid')).toBeInTheDocument();
  });

  it('shows why a manual change was refused instead of failing silently', async () => {
    getPayments.mockResolvedValue({ payments: [row({ status: 'OVERDUE' })], summary: {} });
    updatePayment.mockRejectedValue({ response: { status: 409, data: { error: 'Payments recorded through the assistant are applied to this rent.' } } });
    renderWithRouter(<PaymentsPage />);
    fireEvent.click(await screen.findByTitle('Mark paid'));
    expect(await screen.findByText('Payments recorded through the assistant are applied to this rent.')).toBeInTheDocument();
  });
});
