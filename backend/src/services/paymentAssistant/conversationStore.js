// Persistence for assistant conversations, their messages and actions awaiting
// confirmation. Every lookup is scoped to the landlord who owns the conversation.
const prisma = require('../../lib/prisma');

const ACTION_TTL_MS = 30 * 60 * 1000;

async function getConversation(landlordId, conversationId, db = prisma) {
  return db.assistantConversation.findFirst({ where: { id: conversationId, landlordId } });
}

async function createConversation(landlordId, db = prisma) {
  return db.assistantConversation.create({ data: { landlordId, context: {} } });
}

async function saveContext(conversationId, context, db = prisma) {
  return db.assistantConversation.update({ where: { id: conversationId }, data: { context } });
}

async function findUserMessage(conversationId, clientMessageId, db = prisma) {
  if (!clientMessageId) return null;
  return db.assistantMessage.findUnique({
    where: { conversationId_clientMessageId: { conversationId, clientMessageId } },
  });
}

async function findReply(userMessageId, db = prisma) {
  // The latest answer: a retried message can have an earlier "something went wrong".
  return db.assistantMessage.findFirst({ where: { replyToId: userMessageId, role: 'ASSISTANT' }, orderBy: { createdAt: 'desc' } });
}

async function addUserMessage(conversationId, content, clientMessageId, db = prisma) {
  try {
    return await db.assistantMessage.create({ data: { conversationId, role: 'USER', content, clientMessageId } });
  } catch (err) {
    // Two copies of the same send raced; the other one stored it.
    if (err.code === 'P2002') return findUserMessage(conversationId, clientMessageId, db);
    throw err;
  }
}

async function addAssistantMessage(conversationId, { text, payload, replyToId = null }, db = prisma) {
  const message = await db.assistantMessage.create({
    data: { conversationId, role: 'ASSISTANT', content: text, payload, replyToId },
  });
  await db.assistantConversation.update({ where: { id: conversationId }, data: { updatedAt: new Date() } });
  return message;
}

async function recentMessages(conversationId, limit = 8, db = prisma) {
  const rows = await db.assistantMessage.findMany({
    where: { conversationId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  return rows.reverse();
}

async function listMessages(conversationId, limit = 100, db = prisma) {
  const rows = await db.assistantMessage.findMany({
    where: { conversationId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  return rows.reverse();
}

async function createAction({ landlordId, conversationId, kind, command }, db = prisma) {
  return db.assistantAction.create({
    data: { landlordId, conversationId, kind, command, expiresAt: new Date(Date.now() + ACTION_TTL_MS) },
  });
}

async function getAction(landlordId, actionId, db = prisma) {
  return db.assistantAction.findFirst({ where: { id: actionId, landlordId } });
}

/** PENDING → status, only if still pending. Returns true when this call made the change. */
async function resolveAction(landlordId, actionId, status, { result = undefined, db = prisma } = {}) {
  const updated = await db.assistantAction.updateMany({
    where: { id: actionId, landlordId, status: 'PENDING' },
    data: { status, resolvedAt: new Date(), ...(result !== undefined ? { result } : {}) },
  });
  return updated.count === 1;
}

/** Claim a pending, unexpired action for execution inside the caller's transaction. */
async function claimActionForExecution(landlordId, actionId, tx) {
  const updated = await tx.assistantAction.updateMany({
    where: { id: actionId, landlordId, status: 'PENDING', expiresAt: { gt: new Date() } },
    data: { status: 'EXECUTED', resolvedAt: new Date() },
  });
  return updated.count === 1;
}

async function statusesFor(landlordId, { actionIds = [], receiptIds = [] }, db = prisma) {
  const [actions, receipts] = await Promise.all([
    actionIds.length ? db.assistantAction.findMany({ where: { landlordId, id: { in: actionIds } }, select: { id: true, status: true, expiresAt: true } }) : [],
    receiptIds.length ? db.rentReceipt.findMany({ where: { landlordId, id: { in: receiptIds } }, select: { id: true, status: true } }) : [],
  ]);
  return {
    actions: new Map(actions.map((a) => [a.id, a.status === 'PENDING' && a.expiresAt < new Date() ? 'EXPIRED' : a.status])),
    receipts: new Map(receipts.map((r) => [r.id, r.status])),
  };
}

module.exports = {
  ACTION_TTL_MS,
  getConversation,
  createConversation,
  saveContext,
  findUserMessage,
  findReply,
  addUserMessage,
  addAssistantMessage,
  recentMessages,
  listMessages,
  createAction,
  getAction,
  resolveAction,
  claimActionForExecution,
  statusesFor,
};
