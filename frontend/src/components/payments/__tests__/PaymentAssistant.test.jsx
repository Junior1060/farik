import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import PaymentAssistant from '../PaymentAssistant';

vi.mock('../../../services/paymentAssistantService', () => ({
  sendAssistantMessage: vi.fn(),
  getAssistantConversation: vi.fn(),
  confirmAssistantAction: vi.fn(),
  cancelAssistantAction: vi.fn(),
  undoAssistantReceipt: vi.fn(),
}));

const service = await import('../../../services/paymentAssistantService');

const recordedCard = (over = {}) => ({
  type: 'payment_recorded',
  receiptId: 'r1',
  receiptStatus: 'ACTIVE',
  tenantName: 'John Smith',
  unitName: 'Unit 204',
  propertyName: 'Maple Court',
  amountCents: 120000,
  receivedDateLabel: 'Dec 3, 2026',
  methodLabel: 'E-transfer',
  periodLabel: 'December 2026',
  statusLabel: 'Paid',
  lines: [{ period: '2026-12', periodLabel: 'December 2026', appliedCents: 120000, remainingCents: 0 }],
  creditCents: 0,
  chargeIds: ['charge-1'],
  tenantFilter: 'John Smith',
  ...over,
});

const assistantMessage = (id, text, cards = []) => ({ id, role: 'assistant', text, cards, createdAt: '2026-12-03T18:00:00Z' });
const userMessage = (id, text) => ({ id, role: 'user', text, cards: [], createdAt: '2026-12-03T18:00:00Z' });

const input = () => screen.getByPlaceholderText('Tell Farik who paid rent...');
const type = (value) => fireEvent.change(input(), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Send' }));

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
});

describe('PaymentAssistant', () => {
  it('starts with the input, a send button and the suggested commands', () => {
    render(<PaymentAssistant />);
    expect(input()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    for (const s of ['Record a rent payment', 'Show unpaid tenants', "Summarize this month's rent"]) {
      expect(screen.getByRole('button', { name: s })).toBeInTheDocument();
    }
  });

  it('sends an instruction, shows the recorded payment and refreshes the page data', async () => {
    service.sendAssistantMessage.mockResolvedValue({
      conversationId: 'conv-1',
      dataChanged: true,
      message: assistantMessage('a1', 'Payment recorded. $1,200 e-transfer from John Smith for December 2026.', [recordedCard()]),
    });
    const onDataChanged = vi.fn();
    render(<PaymentAssistant onDataChanged={onDataChanged} />);

    type('John paid $1,200 through e-transfer');
    submit();

    expect(screen.getByText('John paid $1,200 through e-transfer')).toBeInTheDocument();
    const card = await screen.findByRole('group', { name: 'Payment recorded successfully' });
    for (const [label, value] of [['Tenant', 'John Smith'], ['Property', 'Unit 204 · Maple Court'], ['Amount', '$1,200'], ['Rental period', 'December 2026'], ['Method', 'E-transfer'], ['Status', 'Paid']]) {
      expect(within(card).getByText(label)).toBeInTheDocument();
      expect(within(card).getByText(value)).toBeInTheDocument();
    }
    expect(within(card).getByRole('button', { name: /View payment/ })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /Undo/ })).toBeInTheDocument();

    const sent = service.sendAssistantMessage.mock.calls[0][0];
    expect(sent).toMatchObject({ conversationId: null, message: 'John paid $1,200 through e-transfer' });
    expect(sent.clientMessageId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(onDataChanged).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem('farik.paymentAssistant.conversation')).toBe('conv-1');
    expect(screen.queryByRole('button', { name: 'Show unpaid tenants' })).not.toBeInTheDocument();
  });

  it('sends a suggested command when it is clicked', async () => {
    service.sendAssistantMessage.mockResolvedValue({ conversationId: 'conv-1', dataChanged: false, message: assistantMessage('a1', 'Everyone is paid up for December 2026.') });
    render(<PaymentAssistant />);
    fireEvent.click(screen.getByRole('button', { name: 'Show unpaid tenants' }));
    expect(await screen.findByText('Everyone is paid up for December 2026.')).toBeInTheDocument();
    expect(service.sendAssistantMessage.mock.calls[0][0].message).toBe('Show unpaid tenants');
  });

  it('keeps a message that failed to send and retries it with the same id', async () => {
    service.sendAssistantMessage
      .mockRejectedValueOnce(new Error('Network Error'))
      .mockResolvedValueOnce({ conversationId: 'conv-1', dataChanged: false, message: assistantMessage('a1', 'How much did Sarah pay?') });
    render(<PaymentAssistant />);
    type('Sarah paid');
    submit();

    expect(await screen.findByText(/Couldn't reach Farik/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }));
    expect(await screen.findByText('How much did Sarah pay?')).toBeInTheDocument();
    const [first, second] = service.sendAssistantMessage.mock.calls.map((c) => c[0]);
    expect(second.clientMessageId).toBe(first.clientMessageId);
    expect(screen.queryByText(/Couldn't reach Farik/)).not.toBeInTheDocument();
  });

  it('shows the server\'s reason when a send is refused', async () => {
    service.sendAssistantMessage.mockRejectedValue({ response: { status: 429, data: { error: 'You are sending messages too quickly.' } } });
    render(<PaymentAssistant />);
    type('John paid');
    submit();
    expect(await screen.findByText('You are sending messages too quickly.')).toBeInTheDocument();
  });

  it('confirms a held payment, then shows it done and refreshes', async () => {
    const confirmation = {
      type: 'confirmation',
      actionId: 'act-1',
      kind: 'RECORD_PAYMENT',
      actionStatus: 'PENDING',
      title: 'Record this payment?',
      records: [{ tenantName: 'John Smith', unitName: 'Unit 204', propertyName: 'Maple Court', amountCents: 120000, receivedDateLabel: 'Dec 3, 2026', methodLabel: 'Not specified', periodLabel: 'January 2027', lines: [], creditCents: 0 }],
      warnings: ['A $1,200 payment from John Smith dated Dec 3, 2026 is already recorded. Is this a second payment?'],
      confirmLabel: 'Record payment',
    };
    service.sendAssistantMessage.mockResolvedValue({ conversationId: 'conv-1', dataChanged: false, message: assistantMessage('a1', 'Please confirm before I record $1,200 from John Smith.', [confirmation]) });
    service.confirmAssistantAction.mockResolvedValue({ conversationId: 'conv-1', dataChanged: true, message: assistantMessage('a2', 'Payment recorded.', [recordedCard({ receiptId: 'r2' })]) });
    service.getAssistantConversation.mockResolvedValue({
      conversationId: 'conv-1',
      messages: [
        userMessage('u1', 'John paid $1,200 today'),
        assistantMessage('a1', 'Please confirm before I record $1,200 from John Smith.', [{ ...confirmation, actionStatus: 'EXECUTED' }]),
        userMessage('u2', 'Confirm'),
        assistantMessage('a2', 'Payment recorded.', [recordedCard({ receiptId: 'r2' })]),
      ],
    });
    const onDataChanged = vi.fn();
    render(<PaymentAssistant onDataChanged={onDataChanged} />);
    type('John paid $1,200 today');
    submit();

    expect(await screen.findByText(/already recorded\. Is this a second payment\?/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Record payment' }));

    await waitFor(() => expect(service.confirmAssistantAction).toHaveBeenCalledWith('act-1', 'conv-1'));
    expect(await screen.findByText('Payment recorded.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record payment' })).not.toBeInTheDocument();
    expect(onDataChanged).toHaveBeenCalledTimes(1);
  });

  it('undoes a recorded payment from its card', async () => {
    service.sendAssistantMessage.mockResolvedValue({ conversationId: 'conv-1', dataChanged: true, message: assistantMessage('a1', 'Payment recorded.', [recordedCard()]) });
    service.undoAssistantReceipt.mockResolvedValue({ conversationId: 'conv-1', dataChanged: true, message: assistantMessage('a2', 'Reversed.') });
    service.getAssistantConversation.mockResolvedValue({
      conversationId: 'conv-1',
      messages: [userMessage('u1', 'John paid'), assistantMessage('a1', 'Payment recorded.', [recordedCard({ receiptStatus: 'REVERSED' })]), userMessage('u2', 'Undo'), assistantMessage('a2', 'Reversed.')],
    });
    const onDataChanged = vi.fn();
    render(<PaymentAssistant onDataChanged={onDataChanged} />);
    type('John paid');
    submit();
    const card = await screen.findByRole('group', { name: 'Payment recorded successfully' });
    fireEvent.click(within(card).getByRole('button', { name: /Undo/ }));

    await waitFor(() => expect(service.undoAssistantReceipt).toHaveBeenCalledWith('r1', 'conv-1'));
    expect(await screen.findByText('Undone')).toBeInTheDocument();
    expect(onDataChanged).toHaveBeenCalledTimes(2);
  });

  it('asks which tenant and sends the one picked', async () => {
    service.sendAssistantMessage
      .mockResolvedValueOnce({
        conversationId: 'conv-1',
        dataChanged: false,
        message: assistantMessage('a1', 'I found 2 tenants matching "Alex". Which one do you mean?', [{
          type: 'clarification',
          question: 'Which one?',
          options: [
            { index: 1, label: 'Alex Martin', detail: 'Unit 3 · Maple Court', reply: 'Alex Martin (Unit 3)' },
            { index: 2, label: 'Alex Kim', detail: 'Unit 5 · Maple Court', reply: 'Alex Kim (Unit 5)' },
          ],
        }]),
      })
      .mockResolvedValueOnce({ conversationId: 'conv-1', dataChanged: true, message: assistantMessage('a2', 'Payment recorded.', [recordedCard({ tenantName: 'Alex Kim' })]) });
    render(<PaymentAssistant />);
    type('Alex paid $900');
    submit();
    fireEvent.click(await screen.findByRole('button', { name: /Alex Kim/ }));
    await waitFor(() => expect(service.sendAssistantMessage).toHaveBeenCalledTimes(2));
    expect(service.sendAssistantMessage.mock.calls[1][0]).toMatchObject({ conversationId: 'conv-1', message: 'Alex Kim (Unit 5)' });
  });

  it('"View payment" points the table at the payment', async () => {
    service.sendAssistantMessage.mockResolvedValue({ conversationId: 'conv-1', dataChanged: true, message: assistantMessage('a1', 'Payment recorded.', [recordedCard()]) });
    const onViewPayment = vi.fn();
    render(<PaymentAssistant onViewPayment={onViewPayment} />);
    type('John paid');
    submit();
    fireEvent.click(await screen.findByRole('button', { name: /View payment/ }));
    expect(onViewPayment).toHaveBeenCalledWith({ tenantFilter: 'John Smith', chargeIds: ['charge-1'] });
  });

  it('fills in, but does not send, a payment from the unpaid list', async () => {
    service.sendAssistantMessage.mockResolvedValue({
      conversationId: 'conv-1',
      dataChanged: false,
      message: assistantMessage('a1', '1 tenant still owes rent for December 2026.', [{
        type: 'unpaid_list', period: '2026-12', periodLabel: 'December 2026', totalCents: 85000,
        rows: [{ leaseId: 'l1', tenantName: 'Sarah Connor', unitName: 'Unit 12', propertyName: 'Maple Court', owingCents: 85000, statusLabel: 'Overdue', arrearsLabel: null, quickReply: 'Sarah Connor paid December 2026 rent' }],
      }]),
    });
    render(<PaymentAssistant />);
    type("Who hasn't paid?");
    submit();
    fireEvent.click(await screen.findByRole('button', { name: 'Record a payment from Sarah Connor' }));
    expect(input()).toHaveValue('Sarah Connor paid December 2026 rent');
    expect(service.sendAssistantMessage).toHaveBeenCalledTimes(1);
  });

  it('reopens the conversation from earlier in the session', async () => {
    sessionStorage.setItem('farik.paymentAssistant.conversation', 'conv-9');
    service.getAssistantConversation.mockResolvedValue({
      conversationId: 'conv-9',
      messages: [userMessage('u1', 'Sarah paid $500 yesterday'), assistantMessage('a1', 'Payment recorded. $500 from Sarah Connor.')],
    });
    render(<PaymentAssistant />);
    expect(await screen.findByText('Payment recorded. $500 from Sarah Connor.')).toBeInTheDocument();
    expect(service.getAssistantConversation).toHaveBeenCalledWith('conv-9');
  });

  it('forgets a conversation the server no longer has', async () => {
    sessionStorage.setItem('farik.paymentAssistant.conversation', 'gone');
    service.getAssistantConversation.mockRejectedValue({ response: { status: 404 } });
    render(<PaymentAssistant />);
    expect(await screen.findByRole('button', { name: 'Show unpaid tenants' })).toBeInTheDocument();
    expect(sessionStorage.getItem('farik.paymentAssistant.conversation')).toBeNull();
  });
});
