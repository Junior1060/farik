// HTTP layer for the payment assistant. Authentication and the landlord role are
// enforced by the router; every service call takes the landlord from req.user, so a
// conversation, action or receipt id from another account resolves to "not found".
const { z } = require('zod');
const assistant = require('../services/paymentAssistant');
const { sendMessageBodySchema, actionBodySchema } = require('../services/paymentAssistant/schemas');

const idParam = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

const send = (res, err, next) => {
  if (err && err.name === 'AssistantError') return res.status(err.status).json({ error: err.message });
  return next(err);
};

// POST /api/payment-assistant/messages
const postMessage = async (req, res, next) => {
  try {
    const body = sendMessageBodySchema.parse(req.body);
    const out = await assistant.handleMessage({
      user: req.user,
      conversationId: body.conversationId || null,
      message: body.message,
      clientMessageId: body.clientMessageId,
    });
    res.json(out);
  } catch (err) {
    send(res, err, next);
  }
};

// GET /api/payment-assistant/conversations/:id
const getConversation = async (req, res, next) => {
  try {
    const conversationId = idParam.parse(req.params.id);
    res.json(await assistant.getConversation({ user: req.user, conversationId }));
  } catch (err) {
    send(res, err, next);
  }
};

// POST /api/payment-assistant/actions/:id/confirm
const confirmAction = async (req, res, next) => {
  try {
    const actionId = idParam.parse(req.params.id);
    const body = actionBodySchema.parse(req.body || {});
    res.json(await assistant.confirm({ user: req.user, actionId, conversationId: body.conversationId || null }));
  } catch (err) {
    send(res, err, next);
  }
};

// POST /api/payment-assistant/actions/:id/cancel
const cancelAction = async (req, res, next) => {
  try {
    const actionId = idParam.parse(req.params.id);
    const body = actionBodySchema.parse(req.body || {});
    res.json(await assistant.cancel({ user: req.user, actionId, conversationId: body.conversationId || null }));
  } catch (err) {
    send(res, err, next);
  }
};

// POST /api/payment-assistant/receipts/:id/undo
const undoReceipt = async (req, res, next) => {
  try {
    const receiptId = idParam.parse(req.params.id);
    const body = actionBodySchema.parse(req.body || {});
    res.json(await assistant.undoReceipt({ user: req.user, receiptId, conversationId: body.conversationId || null }));
  } catch (err) {
    send(res, err, next);
  }
};

module.exports = { postMessage, getConversation, confirmAction, cancelAction, undoReceipt };
