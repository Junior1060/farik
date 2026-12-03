import { format, formatDistanceToNow, differenceInDays } from 'date-fns';

// Farik is a Saskatchewan product and Stripe checkout already charges in CAD
// (see backend/src/controllers/stripeController.js), so amounts render as CAD.
// Whole dollars stay whole ("$1,200"); anything with cents shows both digits ("$450.50").
export const formatCurrency = (amount) => {
  const n = Number(amount) || 0;
  const whole = Math.round(n * 100) % 100 === 0;
  return new Intl.NumberFormat('en-CA', {
    style: 'currency', currency: 'CAD', minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2,
  }).format(n);
};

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

/** How a rent payment came in: the method on its recorded receipt, or Stripe. */
export const paymentMethodLabel = (payment) => {
  const methods = [...new Set((payment?.allocations || []).map((a) => a.receipt?.method).filter(Boolean))];
  if (methods.length) return methods.map((m) => METHOD_LABELS[m] || m).join(', ');
  if (payment?.stripeSessionId && payment?.status === 'PAID') return METHOD_LABELS.STRIPE;
  return null;
};

export const formatDate = (date) => format(new Date(date), 'MMM d, yyyy');

export const formatDateShort = (date) => format(new Date(date), 'MM/dd/yyyy');

export const formatRelative = (date) => formatDistanceToNow(new Date(date), { addSuffix: true });

export const formatDateTime = (date) => format(new Date(date), 'MMM d, yyyy h:mm a');

export const daysUntil = (date) => differenceInDays(new Date(date), new Date());

export const daysUntilLabel = (date) => {
  const days = daysUntil(date);
  if (days < 0) return `${Math.abs(days)}d overdue`;
  if (days === 0) return 'Due today';
  if (days === 1) return '1 day left';
  return `${days} days left`;
};

export const getInitials = (firstName, lastName) =>
  `${firstName?.[0] ?? ''}${lastName?.[0] ?? ''}`.toUpperCase();

export const fullName = (profile) =>
  profile ? `${profile.firstName} ${profile.lastName}` : 'Unknown';
