-- CreateEnum
CREATE TYPE "PaymentMethod" AS ENUM ('E_TRANSFER', 'CASH', 'CHEQUE', 'BANK_TRANSFER', 'CREDIT_CARD', 'DEBIT_CARD', 'STRIPE', 'OTHER');

-- CreateEnum
CREATE TYPE "RentReceiptStatus" AS ENUM ('ACTIVE', 'REVERSED');

-- CreateEnum
CREATE TYPE "AssistantActionStatus" AS ENUM ('PENDING', 'EXECUTED', 'CANCELLED', 'EXPIRED');

-- AlterTable
ALTER TABLE "landlord_profiles" ADD COLUMN     "timezone" TEXT NOT NULL DEFAULT 'America/Regina';

-- AlterTable
ALTER TABLE "payments" ADD COLUMN     "amountPaid" DOUBLE PRECISION NOT NULL DEFAULT 0;

-- Backfill amountPaid for existing charges. Rows already marked PAID were paid in full.
UPDATE "payments" SET "amountPaid" = "amount" WHERE "status" = 'PAID';

-- Rows marked PARTIAL kept the amount received in "amount" (see prisma/seedData.js).
-- Move it to "amountPaid" and restore the lease rent as the amount due. A PARTIAL row
-- whose amount is not below the rent cannot be told apart from an amount due, so it
-- keeps amountPaid = 0 and the assistant treats its paid amount as unknown. The same
-- goes for a lease's first month, which may be prorated (less due, not less paid).
UPDATE "payments" AS p
SET "amountPaid" = p."amount", "amount" = l."monthlyRent"
FROM "leases" AS l
WHERE p."leaseId" = l."id" AND p."status" = 'PARTIAL' AND p."amount" < l."monthlyRent"
  AND date_trunc('month', p."dueDate") <> date_trunc('month', l."startDate");

-- CreateTable
CREATE TABLE "rent_receipts" (
    "id" TEXT NOT NULL,
    "landlordId" TEXT NOT NULL,
    "leaseId" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "receivedDate" TIMESTAMP(3) NOT NULL,
    "method" "PaymentMethod",
    "note" TEXT,
    "source" TEXT NOT NULL DEFAULT 'ASSISTANT',
    "status" "RentReceiptStatus" NOT NULL DEFAULT 'ACTIVE',
    "idempotencyKey" TEXT,
    "replacesReceiptId" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "reversedAt" TIMESTAMP(3),
    "reversedByUserId" TEXT,
    "reversalReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "rent_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payment_allocations" (
    "id" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "amount" DOUBLE PRECISION NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_allocations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_conversations" (
    "id" TEXT NOT NULL,
    "landlordId" TEXT NOT NULL,
    "context" JSONB NOT NULL DEFAULT '{}',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_conversations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_messages" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "payload" JSONB,
    "clientMessageId" TEXT,
    "replyToId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistant_messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_actions" (
    "id" TEXT NOT NULL,
    "landlordId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" "AssistantActionStatus" NOT NULL DEFAULT 'PENDING',
    "command" JSONB NOT NULL,
    "result" JSONB,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "assistant_actions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "rent_receipts_replacesReceiptId_key" ON "rent_receipts"("replacesReceiptId");

-- CreateIndex
CREATE INDEX "rent_receipts_leaseId_status_idx" ON "rent_receipts"("leaseId", "status");

-- CreateIndex
CREATE INDEX "rent_receipts_landlordId_createdAt_idx" ON "rent_receipts"("landlordId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "rent_receipts_landlordId_idempotencyKey_key" ON "rent_receipts"("landlordId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "payment_allocations_receiptId_idx" ON "payment_allocations"("receiptId");

-- CreateIndex
CREATE INDEX "payment_allocations_paymentId_idx" ON "payment_allocations"("paymentId");

-- CreateIndex
CREATE INDEX "assistant_conversations_landlordId_updatedAt_idx" ON "assistant_conversations"("landlordId", "updatedAt");

-- CreateIndex
CREATE INDEX "assistant_messages_conversationId_createdAt_idx" ON "assistant_messages"("conversationId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "assistant_messages_conversationId_clientMessageId_key" ON "assistant_messages"("conversationId", "clientMessageId");

-- CreateIndex
CREATE INDEX "assistant_actions_landlordId_status_idx" ON "assistant_actions"("landlordId", "status");

-- AddForeignKey
ALTER TABLE "rent_receipts" ADD CONSTRAINT "rent_receipts_landlordId_fkey" FOREIGN KEY ("landlordId") REFERENCES "landlord_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rent_receipts" ADD CONSTRAINT "rent_receipts_leaseId_fkey" FOREIGN KEY ("leaseId") REFERENCES "leases"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rent_receipts" ADD CONSTRAINT "rent_receipts_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenant_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rent_receipts" ADD CONSTRAINT "rent_receipts_replacesReceiptId_fkey" FOREIGN KEY ("replacesReceiptId") REFERENCES "rent_receipts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_receiptId_fkey" FOREIGN KEY ("receiptId") REFERENCES "rent_receipts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_allocations" ADD CONSTRAINT "payment_allocations_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_conversations" ADD CONSTRAINT "assistant_conversations_landlordId_fkey" FOREIGN KEY ("landlordId") REFERENCES "landlord_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_messages" ADD CONSTRAINT "assistant_messages_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "assistant_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_actions" ADD CONSTRAINT "assistant_actions_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "assistant_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

