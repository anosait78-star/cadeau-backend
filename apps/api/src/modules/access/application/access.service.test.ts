import { describe, expect, it, vi } from "vitest";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import { AppException } from "../../../shared/errors/app-exception";
import type { AccessResolverService } from "../../../shared/access/access-resolver.service";
import { CapabilityCache } from "../../../shared/access/capability-cache";
import type { PlatformAdminRepositoryPort } from "../../../shared/access/access-repository.port";
import type { EventBusPort } from "../../../shared/events/event-bus.port";
import type { AccessAuditPort } from "../domain/access-audit.port";
import type {
  AccessManagementRepositoryPort,
  AssignMemberPermissionsResult,
} from "../domain/access-management.port";
import { AccessService } from "./access.service";

const PRINCIPAL: RequestPrincipal = { userId: "u1", sessionId: "s1", companyId: "c1" };

function build(overrides: {
  resolve?: () => Promise<{ features: string[]; permissions: string[] }>;
  isSuperAdmin?: boolean;
  repo?: Partial<AccessManagementRepositoryPort>;
}): {
  service: AccessService;
  audit: AccessAuditPort;
  events: EventBusPort;
  cache: CapabilityCache;
} {
  const resolver = {
    resolve: vi.fn(overrides.resolve ?? (() => Promise.resolve({ features: [], permissions: [] }))),
  } as unknown as AccessResolverService;
  const platformAdmins: PlatformAdminRepositoryPort = {
    isPlatformAdmin: vi.fn().mockResolvedValue(overrides.isSuperAdmin ?? false),
  };
  const repo = {
    listFeatureCatalog: vi.fn().mockResolvedValue([]),
    listPermissionTemplates: vi.fn().mockResolvedValue([]),
    listAvailablePermissions: vi.fn().mockResolvedValue([]),
    listTemplateKeys: vi.fn().mockResolvedValue(["owner", "store_manager"]),
    findMember: vi.fn().mockResolvedValue({ id: "m1", userId: "u2", role: "member" }),
    findOwnRole: vi.fn().mockResolvedValue("owner"),
    hasOtherActiveOwner: vi.fn().mockResolvedValue(true),
    assignMemberPermissions: vi.fn(),
    ...overrides.repo,
  } as unknown as AccessManagementRepositoryPort;
  const audit: AccessAuditPort = { record: vi.fn().mockResolvedValue(undefined) };
  const events: EventBusPort = {
    publish: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn(),
  };
  const cache = new CapabilityCache({ now: () => 0 });
  return {
    service: new AccessService(
      resolver,
      platformAdmins,
      repo,
      audit,
      events,
      { now: () => 42 },
      cache,
    ),
    audit,
    events,
    cache,
  };
}

describe("AccessService.getCapabilities", () => {
  it("merges resolved capabilities with the super-admin flag and tenant", async () => {
    const { service } = build({
      resolve: () => Promise.resolve({ features: ["orders"], permissions: ["orders.read"] }),
      isSuperAdmin: true,
    });
    const view = await service.getCapabilities(PRINCIPAL);
    expect(view).toEqual({
      features: ["orders"],
      permissions: ["orders.read"],
      isSuperAdmin: true,
      activeCompanyId: "c1",
    });
  });
});

describe("AccessService.listFeatures", () => {
  it("annotates the catalog with the company's effective features", async () => {
    const { service } = build({
      resolve: () => Promise.resolve({ features: ["orders"], permissions: [] }),
      repo: {
        listFeatureCatalog: vi.fn().mockResolvedValue([
          { key: "orders", name: "Orders", category: "operations", isActive: true },
          { key: "finance", name: "Finance", category: "finance", isActive: true },
        ]),
      },
    });
    const features = await service.listFeatures(PRINCIPAL);
    expect(features).toEqual([
      { key: "orders", name: "Orders", category: "operations", enabled: true },
      { key: "finance", name: "Finance", category: "finance", enabled: false },
    ]);
  });
});

describe("AccessService.listAvailablePermissions", () => {
  it("delegates to the repo scoped to the caller's active company", async () => {
    const { service } = build({
      repo: {
        listAvailablePermissions: vi
          .fn()
          .mockResolvedValue([
            { key: "orders.read", description: null, featureKey: "orders", available: true },
          ]),
      },
    });
    const result = await service.listAvailablePermissions(PRINCIPAL);
    expect(result).toEqual([
      { key: "orders.read", description: null, featureKey: "orders", available: true },
    ]);
  });

  it("403s when the caller has no active company", async () => {
    const { service } = build({});
    await expect(
      service.listAvailablePermissions({ ...PRINCIPAL, companyId: null }),
    ).rejects.toBeInstanceOf(AppException);
  });
});

describe("AccessService.listMemberPermissions", () => {
  it("403s when the caller has no active company", async () => {
    const { service } = build({});
    await expect(
      service.listMemberPermissions({ ...PRINCIPAL, companyId: null }),
    ).rejects.toBeInstanceOf(AppException);
  });
});

/** audit_log.entity_id is a uuid column, so the audit must carry the bare id, never "role:<id>". */
const ROLE_UUID = "11111111-1111-4111-8111-111111111111";

describe("AccessService — company roles", () => {
  const catalog = [
    { key: "orders.read", description: null, featureKey: "orders", available: true },
    { key: "orders.manage", description: null, featureKey: "orders", available: true },
    { key: "finance.read", description: null, featureKey: "finance", available: false },
  ];
  const view = {
    key: `role:${ROLE_UUID}`,
    name: "Night shift",
    description: null,
    permissions: ["orders.read"],
    custom: true,
  };
  const input = { name: "  Night shift ", description: " ", permissionKeys: ["orders.read"] };

  it("creates a role with trimmed text, audits it, and rejects a name already in use", async () => {
    const create = vi.fn().mockResolvedValue({ kind: "created", role: view });
    const { service, audit } = build({
      repo: {
        listAvailablePermissions: vi.fn().mockResolvedValue(catalog),
        createCompanyRole: create,
      },
    });
    expect(await service.createRole(PRINCIPAL, input)).toEqual(view);
    expect(create).toHaveBeenCalledWith({
      companyId: "c1",
      actorId: "u1",
      role: { name: "Night shift", description: null, permissionKeys: ["orders.read"] },
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: "company_role", entityId: ROLE_UUID }),
    );

    const taken = build({
      repo: {
        listAvailablePermissions: vi.fn().mockResolvedValue(catalog),
        createCompanyRole: vi.fn().mockResolvedValue({ kind: "name_taken" }),
      },
    });
    await expect(taken.service.createRole(PRINCIPAL, input)).rejects.toMatchObject({ status: 409 });
  });

  it("rejects an empty name, no permissions, or a permission the plan does not allow", async () => {
    const { service } = build({
      repo: { listAvailablePermissions: vi.fn().mockResolvedValue(catalog) },
    });
    await expect(service.createRole(PRINCIPAL, { ...input, name: "   " })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      service.createRole(PRINCIPAL, { ...input, permissionKeys: [] }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.createRole(PRINCIPAL, { ...input, permissionKeys: ["finance.read"] }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      service.createRole(PRINCIPAL, { ...input, permissionKeys: ["nope.read"] }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("403s with no active company", async () => {
    const { service } = build({});
    await expect(
      service.createRole({ ...PRINCIPAL, companyId: null }, input),
    ).rejects.toBeInstanceOf(AppException);
  });

  it("updates a role and invalidates the whole company's capability cache", async () => {
    const update = vi.fn().mockResolvedValue({ kind: "updated", before: view, after: view });
    const { service, cache } = build({
      repo: {
        listAvailablePermissions: vi.fn().mockResolvedValue(catalog),
        updateCompanyRole: update,
      },
    });
    const invalidate = vi.spyOn(cache, "invalidateCompany");
    expect(await service.updateRole(PRINCIPAL, "r1", input)).toEqual(view);
    expect(invalidate).toHaveBeenCalledWith("c1");
  });

  it("maps update/delete outcomes: 404 not found, 409 name taken or still in use", async () => {
    const mk = (updateKind: string, deleteKind: string) =>
      build({
        repo: {
          listAvailablePermissions: vi.fn().mockResolvedValue(catalog),
          updateCompanyRole: vi.fn().mockResolvedValue({ kind: updateKind }),
          deleteCompanyRole: vi.fn().mockResolvedValue({ kind: deleteKind }),
        },
      }).service;
    await expect(
      mk("not_found", "not_found").updateRole(PRINCIPAL, "r1", input),
    ).rejects.toMatchObject({ status: 404 });
    await expect(mk("name_taken", "x").updateRole(PRINCIPAL, "r1", input)).rejects.toMatchObject({
      status: 409,
    });
    await expect(mk("x", "not_found").deleteRole(PRINCIPAL, "r1")).rejects.toMatchObject({
      status: 404,
    });
    await expect(mk("x", "in_use").deleteRole(PRINCIPAL, "r1")).rejects.toMatchObject({
      status: 409,
    });
  });

  it("deletes an unused role and audits the removal", async () => {
    const { service, audit } = build({
      repo: { deleteCompanyRole: vi.fn().mockResolvedValue({ kind: "deleted", role: view }) },
    });
    await service.deleteRole(PRINCIPAL, "r1");
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: "company_role", entityId: ROLE_UUID }),
    );
  });
});

describe("AccessService.assignMemberPermissions", () => {
  const result: AssignMemberPermissionsResult = {
    before: { role: "member", overrides: [] },
    after: { role: "store_manager", overrides: [{ key: "orders.manage", granted: true }] },
    memberUserId: "u2",
  };

  it("rejects an empty assignment", async () => {
    const { service } = build({});
    await expect(service.assignMemberPermissions(PRINCIPAL, "m1", {})).rejects.toBeInstanceOf(
      AppException,
    );
  });

  it("rejects an unknown template", async () => {
    const { service } = build({});
    await expect(
      service.assignMemberPermissions(PRINCIPAL, "m1", { templateKey: "wizard" }),
    ).rejects.toBeInstanceOf(AppException);
  });

  it("404s when the member does not exist", async () => {
    const { service } = build({ repo: { findMember: vi.fn().mockResolvedValue(null) } });
    await expect(
      service.assignMemberPermissions(PRINCIPAL, "m1", { templateKey: "owner" }),
    ).rejects.toBeInstanceOf(AppException);
  });

  it("assigns, audits, and invalidates the member's cache", async () => {
    const assign = vi.fn().mockResolvedValue(result);
    const { service, audit, events, cache } = build({ repo: { assignMemberPermissions: assign } });
    const invalidate = vi.spyOn(cache, "invalidateMember");

    const after = await service.assignMemberPermissions(PRINCIPAL, "m1", {
      templateKey: "store_manager",
      overrides: [{ key: "orders.manage", granted: true }],
    });

    expect(after).toEqual(result.after);
    expect(assign).toHaveBeenCalledOnce();
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: "access.permissions_changed", companyId: "c1" }),
    );
    expect(invalidate).toHaveBeenCalledWith("c1", "u2");
    expect(events.publish).toHaveBeenCalledWith({
      type: "access.permissions_changed",
      companyId: "c1",
      actorId: "u1",
      occurredAt: 42,
      payload: { memberId: "m1", memberUserId: "u2", templateKey: "store_manager" },
    });
  });

  it("forbids assignment without an active tenant", async () => {
    const { service } = build({});
    await expect(
      service.assignMemberPermissions({ ...PRINCIPAL, companyId: null }, "m1", {
        templateKey: "owner",
      }),
    ).rejects.toBeInstanceOf(AppException);
  });

  it("forbids granting the owner template unless the caller is themselves an owner", async () => {
    const assign = vi.fn();
    const { service } = build({
      repo: {
        findOwnRole: vi.fn().mockResolvedValue("store_manager"),
        assignMemberPermissions: assign,
      },
    });
    await expect(
      service.assignMemberPermissions(PRINCIPAL, "m1", { templateKey: "owner" }),
    ).rejects.toBeInstanceOf(AppException);
    expect(assign).not.toHaveBeenCalled();
  });

  it("allows an owner to grant the owner template", async () => {
    const assign = vi.fn().mockResolvedValue(result);
    const { service } = build({
      repo: { findOwnRole: vi.fn().mockResolvedValue("owner"), assignMemberPermissions: assign },
    });
    await expect(
      service.assignMemberPermissions(PRINCIPAL, "m1", { templateKey: "owner" }),
    ).resolves.toEqual(result.after);
  });

  it("refuses to reassign the company's last owner away from the owner template", async () => {
    const assign = vi.fn();
    const { service } = build({
      repo: {
        findMember: vi.fn().mockResolvedValue({ id: "m1", userId: "u2", role: "owner" }),
        hasOtherActiveOwner: vi.fn().mockResolvedValue(false),
        assignMemberPermissions: assign,
      },
    });
    await expect(
      service.assignMemberPermissions(PRINCIPAL, "m1", { templateKey: "store_manager" }),
    ).rejects.toBeInstanceOf(AppException);
    expect(assign).not.toHaveBeenCalled();
  });

  it("allows reassigning an owner's role away from owner when another owner remains", async () => {
    const assign = vi.fn().mockResolvedValue(result);
    const { service } = build({
      repo: {
        findMember: vi.fn().mockResolvedValue({ id: "m1", userId: "u2", role: "owner" }),
        hasOtherActiveOwner: vi.fn().mockResolvedValue(true),
        assignMemberPermissions: assign,
      },
    });
    await expect(
      service.assignMemberPermissions(PRINCIPAL, "m1", { templateKey: "store_manager" }),
    ).resolves.toEqual(result.after);
  });
});
