import { describe, expect, it } from "vitest";
import { Prisma } from "@/generated/prisma/client";
import { isUniqueViolation } from "../http-error";

const known = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: "7" });

describe("isUniqueViolation", () => {
  it("reconoce el repetido de la SQLite local", () => {
    expect(isUniqueViolation(known("P2002", "Unique constraint failed on the fields: (`username`)"))).toBe(true);
  });

  // Turso no manda el código numérico de SQLite y Prisma responde el genérico P2039.
  it("reconoce el repetido de Turso", () => {
    const message =
      "Invalid `prisma.dailyInventory.create()` invocation:\n\n\nDatabase error. Code: `N/A`. Message: " +
      "`SQLITE_CONSTRAINT: SQLite error: UNIQUE constraint failed: DailyInventory.date, DailyInventory.categoryId`";
    expect(isUniqueViolation(known("P2039", message))).toBe(true);
  });

  it("no confunde otros errores", () => {
    expect(isUniqueViolation(known("P2039", "Database error. Message: `SQLITE_CONSTRAINT: FOREIGN KEY constraint failed`"))).toBe(false);
    expect(isUniqueViolation(known("P2025", "UNIQUE constraint failed"))).toBe(false);
    expect(isUniqueViolation(new Error("UNIQUE constraint failed"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});
