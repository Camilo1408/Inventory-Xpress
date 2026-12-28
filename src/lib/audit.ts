import { reportError } from "@/lib/error-report";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "./db";

/** Retención de auditoría: 6 meses. Lo más antiguo lo borra la tarea mensual `/api/cron/audit-purge`. */
export const AUDIT_RETENTION_DAYS = 180;

function retentionCutoff(): Date {
  return new Date(Date.now() - AUDIT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

interface AuditInput {
  action: string;
  entityType: string;
  entityId?: string | null;
  categoryId?: string | null;
  categoryName?: string | null;
  userId: string;
  userName: string;
  summary: string;
  result?: "success" | "denied";
}

const toRow = (input: AuditInput) => ({
  action: input.action,
  entityType: input.entityType,
  entityId: input.entityId ?? null,
  categoryId: input.categoryId ?? null,
  categoryName: input.categoryName ?? null,
  userId: input.userId,
  userName: input.userName,
  summary: input.summary,
  result: input.result ?? "success",
});

/**
 * Registra el evento en la misma transacción que la operación: o quedan los dos o ninguno.
 * A diferencia de `audit()`, si falla, la operación también se revierte.
 */
export async function auditInTx(tx: Prisma.TransactionClient, input: AuditInput): Promise<void> {
  await tx.auditLog.create({ data: toRow(input) });
}

/**
 * Registra un evento de auditoría liviano. Nunca lanza: la auditoría no debe
 * romper la operación principal.
 */
export async function audit(input: AuditInput): Promise<void> {
  try {
    await prisma.auditLog.create({ data: toRow(input) });
  } catch (e) {
    reportError("auditoría", e);
  }
}

/** Borra los registros vencidos y deja constancia en la misma transacción. Devuelve cuántos eliminó. */
export async function purgeOldAudit(): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const { count } = await tx.auditLog.deleteMany({ where: { createdAt: { lt: retentionCutoff() } } });
    if (count > 0) {
      await auditInTx(tx, {
        action: "audit.purge", entityType: "AuditLog", userId: "sistema", userName: "Sistema",
        summary: `Purga programada: ${count} ${count === 1 ? "registro" : "registros"} con más de ${AUDIT_RETENTION_DAYS} días`,
      });
    }
    return count;
  });
}
