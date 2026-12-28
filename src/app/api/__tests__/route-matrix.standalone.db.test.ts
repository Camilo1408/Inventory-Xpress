import "@/test/db-standalone"; // primero: fija la base y el modo
import type { testUser } from "@/test/db";
import { vi } from "vitest";

let session: ReturnType<typeof testUser> | null = null;
vi.mock("@/lib/auth", () => ({ auth: vi.fn(async () => session) }));
vi.mock("@vercel/blob", () => ({ put: vi.fn(async () => ({ url: "https://blob.test/x" })) }));

import { runRouteMatrix } from "@/test/route-matrix";

runRouteMatrix("standalone", (s) => { session = s; });
