import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Sparkles, Send, Loader2, RotateCw, Plus } from 'lucide-react';
import { AssistantCard } from './AssistantCards';
import {
  sendAssistantMessage,
  getAssistantConversation,
  confirmAssistantAction,
  cancelAssistantAction,
  undoAssistantReceipt,
} from '../../services/paymentAssistantService';

export const SUGGESTIONS = ['Record a rent payment', 'Show unpaid tenants', "Summarize this month's rent"];
const MAX_LENGTH = 600;

// Ids the server uses to recognise a resent message (a retry after a dropped
// connection must not record a payment twice).
const makeClientId = () => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
};

const errorText = (err) => {
  if (err?.response?.data?.error) return err.response.data.error;
  if (err?.response) return 'Something went wrong. Nothing was changed.';
  return "Couldn't reach Farik. Check your connection and try again.";
};

const hasPendingConfirmation = (messages) =>
  messages.some((m) => (m.cards || []).some((c) => c.type === 'confirmation' && c.actionStatus === 'PENDING'));

/**
 * The Payments page assistant: the landlord types what happened ("Sarah paid $850
 * yesterday") and Farik records it, asks what it needs to, or answers from the ledger.
 *
 * @param {() => void} onDataChanged  refresh the payments table and summary cards
 * @param {({ tenantFilter, chargeIds }) => void} onViewPayment  show rows in the table
 * @param {string} storageKey  sessionStorage key for the open conversation
 */
const PaymentAssistant = ({ onDataChanged, onViewPayment, storageKey = 'farik.paymentAssistant.conversation' }) => {
  const [conversationId, setConversationId] = useState(() => {
    try { return sessionStorage.getItem(storageKey); } catch { return null; }
  });
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [busyKey, setBusyKey] = useState(null);
  const [loadingHistory, setLoadingHistory] = useState(Boolean(conversationId));
  const [notice, setNotice] = useState('');
  const inputRef = useRef(null);
  const logRef = useRef(null);
  const conversationRef = useRef(conversationId);

  const remember = useCallback((id) => {
    conversationRef.current = id;
    setConversationId(id);
    try {
      if (id) sessionStorage.setItem(storageKey, id);
      else sessionStorage.removeItem(storageKey);
    } catch { /* storage unavailable: the conversation still works for this page view */ }
  }, [storageKey]);

  // Reopen the conversation from earlier in this browser session.
  useEffect(() => {
    const id = conversationRef.current;
    if (!id) return undefined;
    let cancelled = false;
    getAssistantConversation(id)
      .then((res) => { if (!cancelled) setMessages(res.messages || []); })
      .catch(() => { if (!cancelled) remember(null); })
      .finally(() => { if (!cancelled) setLoadingHistory(false); });
    return () => { cancelled = true; };
  }, [remember]);

  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, sending]);

  // Bring card statuses (confirmed, cancelled, undone) up to date from the server,
  // keeping any local message that failed to send.
  const refreshConversation = useCallback(async (id) => {
    if (!id) return false;
    try {
      const res = await getAssistantConversation(id);
      setMessages((prev) => [...(res.messages || []), ...prev.filter((m) => m.status === 'failed')]);
      return true;
    } catch {
      return false;
    }
  }, []);

  const send = useCallback(async (raw, { retryOf = null } = {}) => {
    const text = (raw || '').trim();
    if (!text || sending) return;
    setNotice('');
    const clientMessageId = retryOf ? retryOf.clientMessageId : makeClientId();
    const localId = retryOf ? retryOf.id : `local-${clientMessageId}`;
    setMessages((prev) => (retryOf
      ? prev.map((m) => (m.id === localId ? { ...m, status: 'sending', error: null } : m))
      : [...prev, { id: localId, role: 'user', text, cards: [], status: 'sending', clientMessageId }]));
    if (!retryOf) setInput('');
    setSending(true);

    const hadPending = hasPendingConfirmation(messages);
    try {
      let res;
      try {
        res = await sendAssistantMessage({ conversationId: conversationRef.current, message: text, clientMessageId });
      } catch (err) {
        if (err?.response?.status !== 404 || !conversationRef.current) throw err;
        // The conversation is gone (expired, or another account signed in): start fresh.
        remember(null);
        res = await sendAssistantMessage({ conversationId: null, message: text, clientMessageId: makeClientId() });
      }
      remember(res.conversationId);
      setMessages((prev) => {
        const withoutDup = prev.filter((m) => m.id !== res.message.id);
        return [...withoutDup.map((m) => (m.id === localId ? { ...m, status: 'sent' } : m)), res.message];
      });
      if (hadPending) await refreshConversation(res.conversationId);
      if (res.dataChanged) onDataChanged?.();
    } catch (err) {
      setMessages((prev) => prev.map((m) => (m.id === localId ? { ...m, status: 'failed', error: errorText(err) } : m)));
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  }, [sending, messages, remember, refreshConversation, onDataChanged]);

  const act = useCallback(async (key, run) => {
    if (busyKey) return;
    setBusyKey(key);
    setNotice('');
    try {
      const res = await run(conversationRef.current);
      if (res.conversationId) remember(res.conversationId);
      const refreshed = await refreshConversation(res.conversationId || conversationRef.current);
      if (!refreshed && res.message) setMessages((prev) => [...prev, res.message]);
      if (res.dataChanged) onDataChanged?.();
    } catch (err) {
      setNotice(errorText(err));
    } finally {
      setBusyKey(null);
    }
  }, [busyKey, remember, refreshConversation, onDataChanged]);

  const prefill = (text) => {
    setInput(text);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const startOver = () => {
    remember(null);
    setMessages([]);
    setNotice('');
    setInput('');
    inputRef.current?.focus();
  };

  const handlersFor = (index) => ({
    sending,
    onConfirm: (card) => act(`action:${card.actionId}`, (cid) => confirmAssistantAction(card.actionId, cid)),
    onCancel: (card) => act(`action:${card.actionId}`, (cid) => cancelAssistantAction(card.actionId, cid)),
    onUndo: (card) => act(`receipt:${card.receiptId}`, (cid) => undoAssistantReceipt(card.receiptId, cid)),
    onView: (target) => onViewPayment?.(target),
    onPick: (reply) => send(reply),
    onPrefill: prefill,
    // The server rolled back; send the landlord's words again as a new message.
    onRetryError: () => {
      const before = messages.slice(0, index).reverse().find((m) => m.role === 'user');
      if (before) send(before.text);
    },
  });

  const empty = messages.length === 0 && !loadingHistory;

  return (
    <section className="card mb-5 p-4 sm:p-5" aria-label="Payment assistant">
      {messages.length > 0 && (
        <div className="flex items-center justify-between mb-2">
          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide">Farik assistant</p>
          <button type="button" onClick={startOver} className="btn-ghost text-xs" disabled={sending || Boolean(busyKey)}>
            <Plus size={13} aria-hidden="true" /> New conversation
          </button>
        </div>
      )}

      {(messages.length > 0 || loadingHistory) && (
        <div ref={logRef} role="log" aria-live="polite" aria-label="Conversation with Farik" className="max-h-[28rem] overflow-y-auto -mx-1 px-1 mb-3 space-y-3">
          {loadingHistory && (
            <div className="flex items-center gap-2 text-sm text-slate-500 py-2">
              <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Loading your conversation…
            </div>
          )}
          {messages.map((m, i) => (m.role === 'user' ? (
            <div key={m.id} className="flex flex-col items-end">
              <div className={`max-w-[85%] bg-indigo-600 text-white text-sm px-3.5 py-2 rounded-2xl rounded-br-md whitespace-pre-line break-words ${m.status === 'sending' ? 'opacity-70' : ''}`}>
                {m.text}
              </div>
              {m.status === 'failed' && (
                <div className="flex items-center gap-2 mt-1 text-xs text-red-600">
                  <span>{m.error}</span>
                  <button type="button" onClick={() => send(m.text, { retryOf: m })} disabled={sending} className="inline-flex items-center gap-1 font-semibold underline underline-offset-2 disabled:opacity-50">
                    <RotateCw size={11} aria-hidden="true" /> Retry
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div key={m.id} className="flex items-start gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center flex-shrink-0 mt-0.5" aria-hidden="true">
                <Sparkles size={14} />
              </div>
              <div className="min-w-0 flex-1 max-w-xl space-y-2">
                <p className="text-sm text-slate-800 whitespace-pre-line break-words">{m.text}</p>
                {(m.cards || []).map((card, ci) => (
                  <AssistantCard key={`${m.id}-${ci}`} card={card} busyKey={busyKey} handlers={handlersFor(i)} />
                ))}
              </div>
            </div>
          )))}
          {sending && (
            <div className="flex items-center gap-2.5" aria-label="Farik is working">
              <div className="w-7 h-7 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center flex-shrink-0" aria-hidden="true">
                <Sparkles size={14} />
              </div>
              <span className="inline-flex items-center gap-2 text-sm text-slate-500">
                <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Checking your records…
              </span>
            </div>
          )}
        </div>
      )}

      {notice && <p role="alert" className="text-xs text-red-600 mb-2">{notice}</p>}

      <form
        onSubmit={(e) => { e.preventDefault(); send(input); }}
        className="flex items-center gap-2 sm:gap-3"
      >
        <div className="hidden min-[380px]:flex w-9 h-9 rounded-xl bg-indigo-50 text-indigo-600 items-center justify-center flex-shrink-0" aria-hidden="true">
          <Sparkles size={17} />
        </div>
        <input
          ref={inputRef}
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Tell Farik who paid rent..."
          aria-label="Tell Farik who paid rent"
          maxLength={MAX_LENGTH}
          className="input flex-1 min-w-0"
          autoComplete="off"
        />
        <button type="submit" className="btn-primary px-3 sm:px-4 flex-shrink-0" disabled={!input.trim() || sending} aria-label="Send">
          {sending ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Send size={16} aria-hidden="true" />}
          <span className="hidden sm:inline">Send</span>
        </button>
      </form>

      {empty && (
        <div className="mt-3">
          <div className="flex flex-wrap gap-2">
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => send(s)}
                disabled={sending}
                className="text-xs font-medium text-slate-600 bg-slate-50 hover:bg-indigo-50 hover:text-indigo-700 border border-slate-200 hover:border-indigo-200 px-3 py-1.5 rounded-full transition-colors disabled:opacity-50"
              >
                {s}
              </button>
            ))}
          </div>
          <p className="text-xs text-slate-400 mt-2">Records payments you have received. Farik never moves money.</p>
        </div>
      )}
    </section>
  );
};

export default PaymentAssistant;
