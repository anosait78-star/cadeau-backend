import type { PrismaClient } from "@cadeau/database";
import { describe, expect, it, vi } from "vitest";
import { AccessRepository, PlatformAdminRepository } from "./access.repository";

const USER = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";
const COMPANY = "9f1c8f00-0000-4000-8000-000000000001";

/** Configurable rows the fake transaction returns for each finder the repo calls. */
interface Fixtures {
  subscription: unknown;
  features: { key: string }[];
  flags: { featureKey: string; enabled: boolean }[];
  addOns: { featureKey: string }[];
  member: { id: string; role: string } | null;
  template: { permissions: { permissionKey: string }[] } | null;
  memberPermissions: { permissionKey: string; granted: boolean }[];
  featurePermissions: { featureKey: string; permissionKey: string }[];
  platformAdmin: { id: string } | null;
}

function makeDb(f: Partial<Fixtures> = {}): PrismaClient {
  const fx: Fixtures = {
    subscription: null,
    features: [],
    flags: [],
    addOns: [],
    member: null,
    template: null,
    memberPermissions: [],
    featurePermissions: [],
    platformAdmin: null,
    ...f,
  };
  const tx = {
    $queryRaw: vi.fn(() => Promise.resolve([])),
    subscription: { findUnique: () => Promise.resolve(fx.subscription) },
    feature: { findMany: () => Promise.resolve(fx.features) },
    companyFeatureFlag: { findMany: () => Promise.resolve(fx.flags) },
    addOn: { findMany: () => Promise.resolve(fx.addOns) },
    companyMember: { findFirst: () => Promise.resolve(fx.member) },
    permissionTemplate: { findUnique: () => Promise.resolve(fx.template) },
    memberPermission: { findMany: () => Promise.resolve(fx.memberPermissions) },
    featurePermission: { findMany: () => Promise.resolve(fx.featurePermissions) },
    platformAdmin: { findFirst: () => Promise.resolve(fx.platformAdmin) },
  };
  return {
    $transaction: <T>(fn: (t: unknown) => Promise<T>): Promise<T> => fn(tx),
  } as unknown as PrismaClient;
}

describe("AccessRepository.loadAccessData", () => {
  it("assembles access data from the plan, flags, membership, and edges", async () => {
    const db = makeDb({
      subscription: { plan: { features: [{ featureKey: "orders" }, { featureKey: "products" }] } },
      features: [{ key: "orders" }, { key: "products" }],
      flags: [{ featureKey: "products", enabled: false }],
      addOns: [{ featureKey: "inventory" }],
      member: { id: "m1", role: "owner" },
      template: { permissions: [{ permissionKey: "orders.read" }] },
      memberPermissions: [{ permissionKey: "orders.manage", granted: true }],
      featurePermissions: [{ featureKey: "orders", permissionKey: "orders.read" }],
    });
    const repo = new AccessRepository(db);
    const data = await repo.loadAccessData(USER, COMPANY);

    expect(data.planFeatureKeys).toEqual(["orders", "products"]);
    expect(data.activeFeatureKeys).toEqual(["orders", "products"]);
    expect(data.featureFlags).toEqual([{ featureKey: "products", enabled: false }]);
    expect(data.addOnFeatureKeys).toEqual(["inventory"]);
    expect(data.role).toBe("owner");
    expect(data.rolePermissionKeys).toEqual(["orders.read"]);
    expect(data.memberPermissions).toEqual([{ permissionKey: "orders.manage", granted: true }]);
    expect(data.featurePermissionEdges).toEqual([
      { featureKey: "orders", permissionKey: "orders.read" },
    ]);
  });

  it("reads a company-defined role's permissions from company_roles, not from the templates", async () => {
    const ROLE_ID = "11111111-1111-4111-8111-111111111111";
    const findFirst = vi.fn(() =>
      Promise.resolve({ permissionKeys: ["orders.read", "orders.manage"] }),
    );
    const templateLookup = vi.fn(() => Promise.resolve(null));
    const tx = {
      $queryRaw: vi.fn(() => Promise.resolve([])),
      subscription: { findUnique: () => Promise.resolve(null) },
      feature: { findMany: () => Promise.resolve([]) },
      companyFeatureFlag: { findMany: () => Promise.resolve([]) },
      addOn: { findMany: () => Promise.resolve([]) },
      companyMember: { findFirst: () => Promise.resolve({ id: "m1", role: `role:${ROLE_ID}` }) },
      permissionTemplate: { findUnique: templateLookup },
      companyRole: { findFirst },
      memberPermission: { findMany: () => Promise.resolve([]) },
      featurePermission: { findMany: () => Promise.resolve([]) },
    };
    const db = {
      $transaction: <T>(fn: (t: unknown) => Promise<T>): Promise<T> => fn(tx),
    } as unknown as PrismaClient;

    const data = await new AccessRepository(db).loadAccessData(USER, COMPANY);

    expect(data.role).toBe(`role:${ROLE_ID}`);
    expect(data.rolePermissionKeys).toEqual(["orders.read", "orders.manage"]);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: ROLE_ID, companyId: COMPANY },
      select: { permissionKeys: true },
    });
    expect(templateLookup).not.toHaveBeenCalled();
  });

  it("returns empty role facts when the caller is not an active member", async () => {
    const repo = new AccessRepository(makeDb({ member: null }));
    const data = await repo.loadAccessData(USER, COMPANY);
    expect(data.role).toBeNull();
    expect(data.rolePermissionKeys).toEqual([]);
    expect(data.memberPermissions).toEqual([]);
  });
});

describe("AccessRepository.loadCompanyMembersAccessData", () => {
  function membersDb(): PrismaClient {
    const tx = {
      $queryRaw: vi.fn(() => Promise.resolve([])),
      subscription: {
        findUnique: () => Promise.resolve({ plan: { features: [{ featureKey: "orders" }] } }),
      },
      feature: { findMany: () => Promise.resolve([{ key: "orders" }]) },
      companyFeatureFlag: { findMany: () => Promise.resolve([]) },
      addOn: { findMany: () => Promise.resolve([]) },
      featurePermission: {
        findMany: () => Promise.resolve([{ featureKey: "orders", permissionKey: "orders.read" }]),
      },
      companyMember: {
        findMany: () =>
          Promise.resolve([
            { id: "m1", userId: "u1", role: "store_manager" },
            { id: "m2", userId: "u2", role: "custom" },
          ]),
      },
      permissionTemplate: {
        findMany: () =>
          Promise.resolve([
            { key: "store_manager", permissions: [{ permissionKey: "orders.read" }] },
          ]),
      },
      memberPermission: {
        findMany: () =>
          Promise.resolve([
            { memberId: "m2", permissionKey: "access.read", granted: true },
            { memberId: "m1", permissionKey: "orders.read", granted: false },
          ]),
      },
    };
    return {
      $transaction: <T>(fn: (t: unknown) => Promise<T>): Promise<T> => fn(tx),
    } as unknown as PrismaClient;
  }

  it("shares the company facts and splits templates and overrides per member", async () => {
    const rows = await new AccessRepository(membersDb()).loadCompanyMembersAccessData(COMPANY);
    expect(rows.map((r) => r.memberId)).toEqual(["m1", "m2"]);
    // The profile id rides along so a caller that targets a person (notification
    // recipients) does not need a second membership read.
    expect(rows.map((r) => r.userId)).toEqual(["u1", "u2"]);
    const [m1, m2] = rows;
    expect(m1?.data.planFeatureKeys).toEqual(["orders"]);
    expect(m1?.data.rolePermissionKeys).toEqual(["orders.read"]);
    expect(m1?.data.memberPermissions).toEqual([{ permissionKey: "orders.read", granted: false }]);
    // `custom` has no template row, so nothing comes from one.
    expect(m2?.data.role).toBe("custom");
    expect(m2?.data.rolePermissionKeys).toEqual([]);
    expect(m2?.data.memberPermissions).toEqual([{ permissionKey: "access.read", granted: true }]);
    expect(m2?.data.featurePermissionEdges).toEqual(m1?.data.featurePermissionEdges);
  });
});

describe("PlatformAdminRepository.isPlatformAdmin", () => {
  it("is true when a grant row exists", async () => {
    const repo = new PlatformAdminRepository(makeDb({ platformAdmin: { id: "pa1" } }));
    expect(await repo.isPlatformAdmin(USER)).toBe(true);
  });

  it("is false when there is no grant row", async () => {
    const repo = new PlatformAdminRepository(makeDb({ platformAdmin: null }));
    expect(await repo.isPlatformAdmin(USER)).toBe(false);
  });
});
