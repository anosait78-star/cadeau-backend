import { describe, expect, it, vi } from "vitest";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import type { AccessService } from "../application/access.service";
import { REQUIRE_CAPABILITY_KEY } from "../../../shared/access/require-capability.decorator";
import { AccessController } from "./access.controller";

const PRINCIPAL: RequestPrincipal = { userId: "u1", sessionId: "s1", companyId: "c1" };

describe("AccessController", () => {
  it("maps capabilities to the DTO", async () => {
    const service = {
      getCapabilities: vi.fn().mockResolvedValue({
        features: ["orders"],
        permissions: ["orders.read"],
        isSuperAdmin: false,
        activeCompanyId: "c1",
      }),
    } as unknown as AccessService;
    const dto = await new AccessController(service).getCapabilities(PRINCIPAL);
    expect(dto).toEqual({
      features: ["orders"],
      permissions: ["orders.read"],
      isSuperAdmin: false,
      activeCompanyId: "c1",
    });
  });

  it("maps the features list to the envelope", async () => {
    const service = {
      listFeatures: vi
        .fn()
        .mockResolvedValue([{ key: "orders", name: "Orders", category: "ops", enabled: true }]),
    } as unknown as AccessService;
    const dto = await new AccessController(service).listFeatures(PRINCIPAL);
    expect(dto.data).toEqual([{ key: "orders", name: "Orders", category: "ops", enabled: true }]);
  });

  it("maps permission templates to the envelope", async () => {
    const service = {
      listPermissionTemplates: vi
        .fn()
        .mockResolvedValue([
          { key: "owner", name: "Owner", description: null, permissions: [], custom: false },
        ]),
    } as unknown as AccessService;
    const dto = await new AccessController(service).listPermissionTemplates(PRINCIPAL);
    expect(dto.data[0]?.key).toBe("owner");
    expect(dto.data[0]?.custom).toBe(false);
  });

  it("forwards role create/update/delete to the service under access.manage", async () => {
    const view = {
      key: "role:r1",
      name: "Night shift",
      description: null,
      permissions: ["orders.read"],
      custom: true,
    };
    const createRole = vi.fn().mockResolvedValue(view);
    const updateRole = vi.fn().mockResolvedValue(view);
    const deleteRole = vi.fn().mockResolvedValue(undefined);
    const controller = new AccessController({
      createRole,
      updateRole,
      deleteRole,
    } as unknown as AccessService);
    const body = { name: "Night shift", permissionKeys: ["orders.read"] };

    expect((await controller.createRole(PRINCIPAL, body)).key).toBe("role:r1");
    expect(createRole).toHaveBeenCalledWith(PRINCIPAL, {
      name: "Night shift",
      description: null,
      permissionKeys: ["orders.read"],
    });
    expect((await controller.updateRole(PRINCIPAL, "r1", body)).custom).toBe(true);
    await controller.deleteRole(PRINCIPAL, "r1");
    expect(deleteRole).toHaveBeenCalledWith(PRINCIPAL, "r1");

    for (const handler of ["createRole", "updateRole", "deleteRole"] as const) {
      expect(
        Reflect.getMetadata(REQUIRE_CAPABILITY_KEY, AccessController.prototype[handler]),
      ).toEqual({ permission: "access.manage" });
    }
  });

  it("maps available permissions to the envelope", async () => {
    const service = {
      listAvailablePermissions: vi
        .fn()
        .mockResolvedValue([
          { key: "orders.read", description: "View orders", featureKey: "orders", available: true },
        ]),
    } as unknown as AccessService;
    const dto = await new AccessController(service).listAvailablePermissions(PRINCIPAL);
    expect(dto.data).toEqual([
      { key: "orders.read", description: "View orders", featureKey: "orders", available: true },
    ]);
  });

  it("forwards a member assignment and maps the result", async () => {
    const assign = vi.fn().mockResolvedValue({
      role: "store_manager",
      overrides: [{ key: "orders.manage", granted: true }],
    });
    const service = { assignMemberPermissions: assign } as unknown as AccessService;
    const dto = await new AccessController(service).assignMemberPermissions(PRINCIPAL, "m1", {
      templateKey: "store_manager",
      permissions: [{ key: "orders.manage", granted: true }],
    });
    expect(assign).toHaveBeenCalledWith(PRINCIPAL, "m1", {
      templateKey: "store_manager",
      overrides: [{ key: "orders.manage", granted: true }],
    });
    expect(dto.role).toBe("store_manager");
    expect(dto.overrides).toEqual([{ key: "orders.manage", granted: true }]);
  });

  it("maps member permissions to the envelope, behind access.read", async () => {
    const service = {
      listMemberPermissions: vi
        .fn()
        .mockResolvedValue([{ memberId: "m1", role: "custom", permissions: ["orders.read"] }]),
    } as unknown as AccessService;
    const dto = await new AccessController(service).listMemberPermissions(PRINCIPAL);
    expect(dto.data).toEqual([{ memberId: "m1", role: "custom", permissions: ["orders.read"] }]);
    expect(
      Reflect.getMetadata(REQUIRE_CAPABILITY_KEY, AccessController.prototype.listMemberPermissions),
    ).toEqual({ permission: "access.read" });
  });

  it("omits absent assignment fields when forwarding", async () => {
    const assign = vi.fn().mockResolvedValue({ role: "owner", overrides: [] });
    const service = { assignMemberPermissions: assign } as unknown as AccessService;
    await new AccessController(service).assignMemberPermissions(PRINCIPAL, "m1", {
      templateKey: "owner",
    });
    expect(assign).toHaveBeenCalledWith(PRINCIPAL, "m1", { templateKey: "owner" });
  });
});
