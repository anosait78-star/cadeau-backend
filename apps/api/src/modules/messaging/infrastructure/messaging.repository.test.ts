import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@cadeau/database";
import { MessagingRepository } from "./messaging.repository";

/**
 * `message_reads` is RLS-scoped to the caller's OWN cursor
 * (`profile_id = app.current_user_id()`), so every read or write of it must
 * run with `app.user_id` set — a tenant-only transaction is refused on write
 * ("new row violates row-level security policy", 2026-11-28 production 500s)
 * and sees no rows on read (every thread looked fully unread).
 *
 * The context is cleared again right after: the rest of a thread read joins
 * `profiles`, whose RLS hides other members once a user is bound.
 */
const COMPANY = "11111111-1111-1111-1111-111111111111";
const USER = "22222222-2222-2222-2222-222222222222";
const THREAD = "33333333-3333-3333-3333-333333333333";

function sqlOf(call: unknown[]): string {
  const [strings, ...values] = call as [TemplateStringsArray, ...unknown[]];
  return strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ""), "");
}

function makeRepo() {
  const log: string[] = [];
  const queryRaw = vi.fn((...call: unknown[]) => {
    log.push(sqlOf(call));
    return Promise.resolve([]);
  });
  const messageRead = {
    upsert: vi.fn(() => {
      log.push("messageRead.upsert");
      return Promise.resolve({ lastReadAt: new Date("2026-11-29T10:00:00.000Z") });
    }),
    findMany: vi.fn(() => {
      log.push("messageRead.findMany");
      return Promise.resolve([]);
    }),
  };
  const tx = {
    $queryRaw: queryRaw,
    messageRead,
    message: { groupBy: vi.fn().mockResolvedValue([]) },
    messageThread: {
      findMany: vi.fn().mockResolvedValue([
        {
          id: THREAD,
          warehouseId: "w1",
          vendorMemberId: "m1",
          status: "open",
          lastMessageAt: null,
          lastMessagePreview: null,
          createdAt: new Date("2026-11-01T00:00:00.000Z"),
          warehouse: { name: "Vendor A" },
        },
      ]),
    },
  };
  const prisma = {
    $transaction: vi.fn((fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaClient;
  return { repo: new MessagingRepository(prisma), log };
}

const userContextSet = (line: string): boolean =>
  line.includes("app.user_id") && line.includes(USER);
const userContextCleared = (line: string): boolean =>
  line.includes("app.user_id") && !line.includes(USER);

describe("MessagingRepository — read cursor under RLS", () => {
  it("binds the reader's user id before marking a thread read", async () => {
    const { repo, log } = makeRepo();
    const result = await repo.markRead({ companyId: COMPANY, actorId: USER }, THREAD);
    expect(result).toEqual({ lastReadAt: "2026-11-29T10:00:00.000Z" });
    const bind = log.findIndex(userContextSet);
    expect(bind).toBeGreaterThanOrEqual(0);
    expect(bind).toBeLessThan(log.indexOf("messageRead.upsert"));
  });

  it("binds the viewer before reading their cursors, then clears it again", async () => {
    const { repo, log } = makeRepo();
    await repo.listThreads(COMPANY, USER, {});
    const bind = log.findIndex(userContextSet);
    const read = log.indexOf("messageRead.findMany");
    const clear = log.findIndex((line, i) => i > read && userContextCleared(line));
    expect(bind).toBeGreaterThanOrEqual(0);
    expect(bind).toBeLessThan(read);
    expect(clear).toBeGreaterThan(read);
  });
});
