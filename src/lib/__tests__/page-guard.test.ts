import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth }));
vi.mock("next/navigation", () => ({ redirect: (to: string) => { throw new Error(`redirect ${to}`); } }));

import { requirePageSession } from "@/lib/page-guard";

const session = (inventoryAccess: boolean, inventoryPermissions: string[] = []) => ({ user: { role: "ADMIN", inventoryAccess, inventoryPermissions } });

describe("requirePageSession", () => {
  it("deja pasar con acceso vigente", async () => {
    auth.mockResolvedValue(session(true, ["inventory:view"]));
    expect(await requirePageSession()).toBeTruthy();
  });
  it("[NEG] sin sesión ⇒ login; desactivado o sin acceso ⇒ unauthorized", async () => {
    auth.mockResolvedValue(null);
    await expect(requirePageSession()).rejects.toThrow("redirect /login");
    auth.mockResolvedValue(session(false));
    await expect(requirePageSession()).rejects.toThrow("redirect /unauthorized");
  });
  it("todas las páginas del panel lo llaman", () => {
    const dir = path.resolve(__dirname, "../../app/(dashboard)");
    const pages = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /(^|[\\/])(page|layout)\.tsx$/.test(f));
    expect(pages.length).toBeGreaterThanOrEqual(15);
    expect(pages.filter((f) => !readFileSync(path.join(dir, f), "utf8").includes("await requirePageSession()"))).toEqual([]);
  });
});
