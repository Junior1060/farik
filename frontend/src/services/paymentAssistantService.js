import api from './api';

// The Payments page assistant. Every call is answered from the landlord's own records
// by the backend; the browser only sends what the landlord typed or clicked.

export const sendAssistantMessage = ({ conversationId, message, clientMessageId }) =>
  api.post('/payment-assistant/messages', { conversationId: conversationId || null, message, clientMessageId }).then((r) => r.data);

export const getAssistantConversation = (conversationId) =>
  api.get(`/payment-assistant/conversations/${conversationId}`).then((r) => r.data);

export const confirmAssistantAction = (actionId, conversationId) =>
  api.post(`/payment-assistant/actions/${actionId}/confirm`, { conversationId: conversationId || null }).then((r) => r.data);

export const cancelAssistantAction = (actionId, conversationId) =>
  api.post(`/payment-assistant/actions/${actionId}/cancel`, { conversationId: conversationId || null }).then((r) => r.data);

export const undoAssistantReceipt = (receiptId, conversationId) =>
  api.post(`/payment-assistant/receipts/${receiptId}/undo`, { conversationId: conversationId || null }).then((r) => r.data);
