import React from 'react';
import {
  CheckCircle2, AlertTriangle, Undo2, Eye, RotateCcw, HelpCircle, Users, BarChart3, Wallet, XCircle, Loader2,
} from 'lucide-react';

// Cards the payment assistant shows inline. Everything on them comes from the server,
// which builds them from database results; nothing here computes a balance.

export const money = (cents) => {
  if (cents === null || cents === undefined) return '—';
  return new Intl.NumberFormat('en-CA', {
    style: 'currency',
    currency: 'CAD',
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(cents / 100);
};

const unitLine = (unitName, propertyName) => [unitName, propertyName].filter(Boolean).join(' · ');

const Fields = ({ children }) => <dl className="divide-y divide-slate-100">{children}</dl>;

const Field = ({ label, children }) => (
  <div className="flex items-baseline justify-between gap-4 py-1.5">
    <dt className="text-xs font-medium text-slate-500 flex-shrink-0">{label}</dt>
    <dd className="text-sm text-slate-800 text-right min-w-0 break-words">{children}</dd>
  </div>
);

const Shell = ({ tone = 'slate', dim = false, children, label }) => {
  const tones = {
    slate: 'border-slate-200 bg-white',
    emerald: 'border-emerald-200 bg-emerald-50/40',
    amber: 'border-amber-200 bg-amber-50/40',
    red: 'border-red-200 bg-red-50/40',
  };
  return (
    <div role="group" aria-label={label} className={`rounded-xl border px-4 py-3 ${tones[tone]} ${dim ? 'opacity-70' : ''}`}>
      {children}
    </div>
  );
};

const Heading = ({ icon: Icon, iconClass, children, badge }) => (
  <div className="flex items-center gap-2 mb-1.5">
    <Icon size={16} className={`flex-shrink-0 ${iconClass}`} aria-hidden="true" />
    <p className="text-sm font-semibold text-slate-900 flex-1">{children}</p>
    {badge}
  </div>
);

const Badge = ({ children }) => (
  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 bg-slate-100 px-2 py-0.5 rounded-md">{children}</span>
);

const SmallButton = ({ onClick, disabled, children, variant = 'secondary', ...rest }) => {
  const styles = {
    primary: 'bg-indigo-600 hover:bg-indigo-700 text-white border-transparent',
    danger: 'bg-red-600 hover:bg-red-700 text-white border-transparent',
    secondary: 'bg-white hover:bg-slate-50 text-slate-700 border-slate-200',
    ghost: 'bg-transparent hover:bg-slate-100 text-slate-600 border-transparent',
  };
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`inline-flex items-center gap-1.5 text-xs font-semibold px-3 py-1.5 rounded-lg border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${styles[variant]}`}
      {...rest}
    >
      {children}
    </button>
  );
};

const Lines = ({ lines }) => {
  if (!lines || lines.length < 2) return null;
  return (
    <ul className="mt-2 space-y-1 text-xs text-slate-600">
      {lines.map((l) => (
        <li key={l.period} className="flex justify-between gap-3">
          <span>{l.periodLabel}</span>
          <span>
            {money(l.appliedCents)} applied
            {l.remainingCents > 0 ? ` · ${money(l.remainingCents)} still owing` : ' · paid'}
          </span>
        </li>
      ))}
    </ul>
  );
};

export const PaymentRecordedCard = ({ card, onUndo, onView, busy }) => {
  const reversed = card.receiptStatus === 'REVERSED';
  const title = card.corrected ? 'Correction saved' : card.replayed ? 'Already recorded' : 'Payment recorded successfully';
  return (
    <Shell tone={reversed ? 'slate' : 'emerald'} dim={reversed} label={title}>
      <Heading icon={CheckCircle2} iconClass={reversed ? 'text-slate-400' : 'text-emerald-600'} badge={reversed ? <Badge>Undone</Badge> : null}>
        {title}
      </Heading>
      <Fields>
        <Field label="Tenant">{card.tenantName}</Field>
        <Field label="Property">{unitLine(card.unitName, card.propertyName)}</Field>
        <Field label="Amount">{money(card.amountCents)}</Field>
        <Field label="Rental period">{card.periodLabel}</Field>
        <Field label="Method">{card.methodLabel}</Field>
        <Field label="Received">{card.receivedDateLabel}</Field>
        <Field label="Status">{reversed ? 'Reversed' : card.statusLabel}</Field>
        {card.creditCents > 0 && <Field label="Credit on lease">{money(card.creditCents)}</Field>}
      </Fields>
      <Lines lines={card.lines} />
      <div className="flex flex-wrap gap-2 mt-3">
        <SmallButton onClick={() => onView?.({ tenantFilter: card.tenantFilter, chargeIds: card.chargeIds })}>
          <Eye size={13} aria-hidden="true" /> View payment
        </SmallButton>
        {!reversed && (
          <SmallButton variant="ghost" onClick={() => onUndo?.(card)} disabled={busy}>
            {busy ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Undo2 size={13} aria-hidden="true" />} Undo
          </SmallButton>
        )}
      </div>
    </Shell>
  );
};

const ACTION_DONE = {
  EXECUTED: 'Done',
  CANCELLED: 'Cancelled — nothing was changed',
  EXPIRED: 'Expired — nothing was changed. Ask again if you still want it.',
};

export const ConfirmationCard = ({ card, onConfirm, onCancel, busy }) => {
  const pending = card.actionStatus === 'PENDING';
  return (
    <Shell tone={card.danger ? 'red' : 'amber'} dim={!pending} label={card.title}>
      <Heading icon={HelpCircle} iconClass={card.danger ? 'text-red-600' : 'text-amber-600'} badge={!pending ? <Badge>{card.actionStatus === 'EXECUTED' ? 'Done' : card.actionStatus.toLowerCase()}</Badge> : null}>
        {card.title}
      </Heading>

      {(card.records || []).map((r, i) => (
        <div key={`${r.tenantName}-${i}`} className={i > 0 ? 'mt-3 pt-2 border-t border-slate-200' : ''}>
          <Fields>
            <Field label="Tenant">{r.tenantName}</Field>
            <Field label="Property">{unitLine(r.unitName, r.propertyName)}</Field>
            <Field label="Amount">{money(r.amountCents)}</Field>
            <Field label="Rental period">{r.periodLabel}</Field>
            <Field label="Method">{r.methodLabel}</Field>
            <Field label="Received">{r.receivedDateLabel}</Field>
            {r.creditCents > 0 && <Field label="Credit on lease">{money(r.creditCents)}</Field>}
          </Fields>
          <Lines lines={r.lines} />
        </div>
      ))}

      {card.fields && (
        <Fields>
          {card.fields.map((f) => (
            <Field key={f.label} label={f.label}>
              {f.newValue ? (
                <span>
                  <span className="line-through text-slate-400 mr-1.5">{f.value}</span>
                  <span className="font-semibold">{f.newValue}</span>
                </span>
              ) : f.value}
            </Field>
          ))}
        </Fields>
      )}

      {card.warnings?.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {card.warnings.map((w) => (
            <li key={w} className="flex gap-2 text-xs text-amber-800">
              <AlertTriangle size={13} className="flex-shrink-0 mt-0.5" aria-hidden="true" />
              <span>{w}</span>
            </li>
          ))}
        </ul>
      )}

      {pending ? (
        <div className="flex flex-wrap gap-2 mt-3">
          <SmallButton variant={card.danger ? 'danger' : 'primary'} onClick={() => onConfirm?.(card)} disabled={busy}>
            {busy && <Loader2 size={13} className="animate-spin" aria-hidden="true" />} {card.confirmLabel}
          </SmallButton>
          <SmallButton onClick={() => onCancel?.(card)} disabled={busy}>Cancel</SmallButton>
        </div>
      ) : (
        <p className="text-xs text-slate-500 mt-2">{ACTION_DONE[card.actionStatus] || ''}</p>
      )}
    </Shell>
  );
};

export const ClarificationCard = ({ card, onPick, disabled }) => (
  <Shell label={card.question}>
    <ul className="space-y-1.5">
      {card.options.map((o) => (
        <li key={o.index}>
          <button
            type="button"
            onClick={() => onPick?.(o.reply)}
            disabled={disabled}
            className="w-full text-left flex items-center gap-3 px-3 py-2 rounded-lg border border-slate-200 bg-white hover:border-indigo-300 hover:bg-indigo-50/40 transition-colors disabled:opacity-50"
          >
            <span className="w-6 h-6 rounded-md bg-slate-100 text-slate-600 text-xs font-semibold flex items-center justify-center flex-shrink-0">{o.index}</span>
            <span className="min-w-0">
              <span className="block text-sm font-medium text-slate-800">{o.label}</span>
              {o.detail && <span className="block text-xs text-slate-500 truncate">{o.detail}</span>}
            </span>
          </button>
        </li>
      ))}
    </ul>
  </Shell>
);

export const UnpaidListCard = ({ card, onPrefill, onView }) => (
  <Shell label={`Unpaid rent for ${card.periodLabel}`}>
    <Heading icon={Users} iconClass="text-indigo-600">Still owing for {card.periodLabel}</Heading>
    <ul className="divide-y divide-slate-100">
      {card.rows.map((r) => (
        <li key={r.leaseId} className="py-2 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <button type="button" className="text-sm font-medium text-slate-800 hover:text-indigo-700 text-left" onClick={() => onView?.({ tenantFilter: r.tenantName })}>
              {r.tenantName}
            </button>
            <p className="text-xs text-slate-500 truncate">
              {unitLine(r.unitName, r.propertyName)} · {r.statusLabel}
              {r.arrearsLabel ? ` · also owes ${r.arrearsLabel}` : ''}
            </p>
          </div>
          <span className="text-sm font-semibold text-slate-800">{money(r.owingCents)}</span>
          <SmallButton onClick={() => onPrefill?.(r.quickReply)} aria-label={`Record a payment from ${r.tenantName}`}>Record</SmallButton>
        </li>
      ))}
    </ul>
    <p className="text-xs text-slate-500 mt-1">Total owing: <span className="font-semibold text-slate-700">{money(card.totalCents)}</span></p>
  </Shell>
);

const Tile = ({ label, value }) => (
  <div className="rounded-lg bg-slate-50 px-3 py-2">
    <p className="text-[11px] font-medium text-slate-500 uppercase tracking-wide">{label}</p>
    <p className="text-sm font-bold text-slate-900 mt-0.5">{value}</p>
  </div>
);

export const SummaryCard = ({ card }) => (
  <Shell label={`Rent summary for ${card.periodLabel}`}>
    <Heading icon={BarChart3} iconClass="text-indigo-600">{card.periodLabel}</Heading>
    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
      <Tile label="Collected" value={money(card.collectedCents)} />
      <Tile label="Due" value={money(card.dueCents)} />
      <Tile label="Outstanding" value={money(card.outstandingCents)} />
      <Tile label="Collected %" value={`${card.collectionPercent}%`} />
    </div>
    <p className="text-xs text-slate-500 mt-2">
      {card.tenantsPaid} paid · {card.tenantsPartial} partly paid · {card.tenantsUnpaid} not paid
      {card.arrearsCents > 0 ? ` · ${money(card.arrearsCents)} owing from earlier months` : ''}
    </p>
  </Shell>
);

export const BalanceCard = ({ card, onView }) => (
  <Shell label={`Balance for ${card.tenantName}`}>
    <Heading icon={Wallet} iconClass="text-indigo-600">{card.tenantName} · {money(card.totalOutstandingCents)} owing</Heading>
    <p className="text-xs text-slate-500 mb-1">{unitLine(card.unitName, card.propertyName)}</p>
    <ul className="divide-y divide-slate-100 text-sm">
      {card.lines.map((l) => (
        <li key={l.period} className="py-1.5 flex justify-between gap-3">
          <span className="text-slate-700">{l.periodLabel}{l.notYetBilled ? ' (not billed yet)' : ''}</span>
          <span className="text-slate-800">
            {l.outstandingCents > 0 ? `${money(l.outstandingCents)} owing` : 'Paid'}
            <span className="text-xs text-slate-500"> of {money(l.dueCents)}</span>
          </span>
        </li>
      ))}
    </ul>
    {card.creditCents > 0 && <p className="text-xs text-slate-500 mt-1">Credit on file: {money(card.creditCents)}</p>}
    <div className="mt-2">
      <SmallButton onClick={() => onView?.({ tenantFilter: card.tenantFilter })}><Eye size={13} aria-hidden="true" /> View payments</SmallButton>
    </div>
  </Shell>
);

export const TenantMatchesCard = ({ card, onView }) => (
  <Shell label="Matching tenants">
    <ul className="divide-y divide-slate-100">
      {card.rows.map((r) => (
        <li key={r.leaseId} className="py-2 flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-slate-800">{r.tenantName}</p>
            <p className="text-xs text-slate-500 truncate">
              {unitLine(r.unitName, r.propertyName)} · {money(r.monthlyRentCents)}/month
              {r.leaseStatus && r.leaseStatus !== 'ACTIVE' ? ` · ${r.leaseStatus.toLowerCase()} lease` : ''}
            </p>
          </div>
          {r.owingCents !== null && <span className="text-xs text-slate-600">{r.owingCents > 0 ? `${money(r.owingCents)} owing` : 'Paid up'}</span>}
          <SmallButton onClick={() => onView?.({ tenantFilter: r.tenantFilter })}><Eye size={13} aria-hidden="true" /> View</SmallButton>
        </li>
      ))}
    </ul>
  </Shell>
);

export const PaymentReversedCard = ({ card, onView }) => (
  <Shell label="Payment reversed">
    <Heading icon={RotateCcw} iconClass="text-slate-500">Payment reversed</Heading>
    <Fields>
      <Field label="Tenant">{card.tenantName}</Field>
      <Field label="Amount">{money(card.amountCents)}</Field>
      <Field label="Rental period">{card.periodLabel}</Field>
    </Fields>
    <div className="mt-2">
      <SmallButton onClick={() => onView?.({ tenantFilter: card.tenantFilter })}><Eye size={13} aria-hidden="true" /> View payments</SmallButton>
    </div>
  </Shell>
);

export const ErrorCard = ({ card, onRetry, disabled }) => (
  <div className="flex items-center gap-2 text-xs text-red-700">
    <XCircle size={14} aria-hidden="true" />
    <span>Nothing was changed.</span>
    {card.retryable && onRetry && (
      <button type="button" onClick={onRetry} disabled={disabled} className="font-semibold underline underline-offset-2 disabled:opacity-50">Try again</button>
    )}
  </div>
);

/** Renders one card from the server by its type. */
export const AssistantCard = ({ card, busyKey, handlers }) => {
  switch (card.type) {
    case 'payment_recorded':
      return <PaymentRecordedCard card={card} busy={busyKey === `receipt:${card.receiptId}`} onUndo={handlers.onUndo} onView={handlers.onView} />;
    case 'confirmation':
      return <ConfirmationCard card={card} busy={busyKey === `action:${card.actionId}`} onConfirm={handlers.onConfirm} onCancel={handlers.onCancel} />;
    case 'clarification':
      return <ClarificationCard card={card} onPick={handlers.onPick} disabled={handlers.sending} />;
    case 'unpaid_list':
      return <UnpaidListCard card={card} onPrefill={handlers.onPrefill} onView={handlers.onView} />;
    case 'summary':
      return <SummaryCard card={card} />;
    case 'balance':
      return <BalanceCard card={card} onView={handlers.onView} />;
    case 'tenant_matches':
      return <TenantMatchesCard card={card} onView={handlers.onView} />;
    case 'payment_reversed':
      return <PaymentReversedCard card={card} onView={handlers.onView} />;
    case 'error':
      return <ErrorCard card={card} onRetry={handlers.onRetryError} disabled={handlers.sending} />;
    default:
      return null;
  }
};
