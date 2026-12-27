import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { config } from "@/lib/config";
import { roundQty } from "@/lib/quantity";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatDate(date: Date | string): string {
  return new Intl.DateTimeFormat("es-CO", {
    timeZone: config.timezone,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(date));
}

export function formatStock(value: number, unit: string): string {
  // Dos decimales como hasta ahora, y el tercero solo si existe (gramos): 1.5 → "1.50", 0.005 → "0.005".
  const v = roundQty(value);
  const decimals = Number.isInteger(v) ? 0 : roundQty(v * 100) % 1 === 0 ? 2 : 3;
  return `${v.toFixed(decimals)} ${unit}`;
}

export function getStockStatus(currentStock: number, minStock: number): "ok" | "low" | "empty" {
  if (currentStock <= 0) return "empty";
  if (minStock > 0 && currentStock <= minStock) return "low";
  return "ok";
}

/** Página pedida en la dirección. Lo que no sea un entero positivo es la 1; el techo evita desbordar `skip`. */
export function parsePage(value: string | null | undefined): number {
  const n = Math.floor(Number(value ?? "1"));
  return n >= 1 ? Math.min(n, 1_000_000) : 1;
}
