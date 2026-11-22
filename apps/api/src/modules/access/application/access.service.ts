import { Inject, Injectable } from "@nestjs/common";
import type { RequestPrincipal } from "../../../shared/auth/authenticated-request";
import { AppErrors } from "../../../shared/errors/app-exception";
import { AccessResolverService } from "../../../shared/access/access-resolver.service";
import { CapabilityCache } from "../../../shared/access/capability-cache";
import { parseCompanyRoleKey } from "../../../shared/access/company-role-key";
import {
  PLATFORM_ADMIN_REPOSITORY,
  type PlatformAdminRepositoryPort,
} from "../../../shared/access/access-repository.port";
import { EVENT_BUS, type EventBusPort } from "../../../shared/events/event-bus.port";
import { CLOCK, type Clock } from "../../../shared/time/clock";
import { ACCESS_AUDIT, type AccessAuditPort } from "../domain/access-audit.port";
import {
  ACCESS_MANAGEMENT_REPOSITORY,
  type AccessManagementRepositoryPort,
} from "../domain/access-management.port";
import type {
  AvailablePermissionView,
  CapabilitiesView,
  CompanyRoleInput,
  FeatureView,
  MemberEffectivePermissionsView,
  MemberPermissionOverride,
  MemberPermissionsSnapshot,
  PermissionTemplateView,
} from "../domain/access.types";

/** What the caller may change on a member. Both parts optional; at least one required. */
export interface AssignMemberInput {
  readonly templateKey?: string;
  readonly overrides?: readonly MemberPermissionOverride[];
}

/**
 * The Owner template key. Called out separately for the same reason
 * `TenancyService.createInvitation` singles it out: the permission catalog has
 * no dedicated "manage owners" capability, so granting/changing Owner — the
 * one template that is a strict superset of every other permission, including
 * `access.manage` itself — needs its own rule rather than being gated by the
 * same `access.manage` check as every other template.
 */
const OWNER_TEMPLATE_KEY = "owner";

/**
 * Orchestrates the caller-facing access surface: reading effective capabilities
 * (delegating the triple-layer resolution to the shared {@link AccessResolverService}),
 * listing the company's features and the permission templates, and assigning a
 * member's template/overrides. Every mutation is audited and invalidates the
 * capability cache so the next request re-resolves.
 */
@Injectable()
export class AccessService {
  constructor(
    private readonly resolver: AccessResolverService,
    @Inject(PLATFORM_ADMIN_REPOSITORY)
    private readonly platformAdmins: PlatformAdminRepositoryPort,
    @Inject(ACCESS_MANAGEMENT_REPOSITORY)
    private readonly repo: AccessManagementRepositoryPort,
    @Inject(ACCESS_AUDIT) private readonly audit: AccessAuditPort,
    @Inject(EVENT_BUS) private readonly events: EventBusPort,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly cache: CapabilityCache,
  ) {}

  /** The caller's effective capabilities plus their platform/tenant context. */
  async getCapabilities(principal: RequestPrincipal): Promise<CapabilitiesView> {
    const [caps, isSuperAdmin] = await Promise.all([
      this.resolver.resolve(principal),
      this.platformAdmins.isPlatformAdmin(principal.userId),
    ]);
    return {
      features: caps.features,
      permissions: caps.permissions,
      isSuperAdmin,
      activeCompanyId: principal.companyId,
    };
  }

  /** The full feature catalog annotated with whether each is enabled for the company. */
  async listFeatures(principal: RequestPrincipal): Promise<FeatureView[]> {
    const [caps, catalog] = await Promise.all([
      this.resolver.resolve(principal),
      this.repo.listFeatureCatalog(),
    ]);
    const enabled = new Set(caps.features);
    return catalog.map((f) => ({
      key: f.key,
      name: f.name,
      category: f.category,
      enabled: enabled.has(f.key),
    }));
  }

  /** The system templates plus the caller's company's own roles, with their permission keys. */
  listPermissionTemplates(principal: RequestPrincipal): Promise<PermissionTemplateView[]> {
    return this.repo.listPermissionTemplates(this.requireTenant(principal));
  }

  /**
   * Create a role for the caller's company. The route is `access.manage`-gated;
   * on top of that every chosen key must be one the company's plan/features
   * actually make available (ADR-003) — the payload is never trusted as given.
   */
  async createRole(
    principal: RequestPrincipal,
    input: CompanyRoleInput,
  ): Promise<PermissionTemplateView> {
    const companyId = this.requireTenant(principal);
    const role = await this.normalizeRole(companyId, input);
    const result = await this.repo.createCompanyRole({
      companyId,
      actorId: principal.userId,
      role,
    });
    if (result.kind === "name_taken") {
      throw AppErrors.conflict("A role with this name already exists.");
    }
    await this.recordRoleChange(principal, companyId, result.role.key, null, result.role);
    return result.role;
  }

  /** Replace a company role's name, description and permissions. */
  async updateRole(
    principal: RequestPrincipal,
    roleId: string,
    input: CompanyRoleInput,
  ): Promise<PermissionTemplateView> {
    const companyId = this.requireTenant(principal);
    const role = await this.normalizeRole(companyId, input);
    const result = await this.repo.updateCompanyRole({
      companyId,
      actorId: principal.userId,
      roleId,
      role,
    });
    if (result.kind === "not_found") throw AppErrors.notFound("Role not found.");
    if (result.kind === "name_taken") {
      throw AppErrors.conflict("A role with this name already exists.");
    }
    await this.recordRoleChange(
      principal,
      companyId,
      result.after.key,
      result.before,
      result.after,
    );
    // Everyone holding the role resolves different permissions now.
    this.cache.invalidateCompany(companyId);
    return result.after;
  }

  /** Delete a company role nobody holds. */
  async deleteRole(principal: RequestPrincipal, roleId: string): Promise<void> {
    const companyId = this.requireTenant(principal);
    const result = await this.repo.deleteCompanyRole({ companyId, roleId });
    if (result.kind === "not_found") throw AppErrors.notFound("Role not found.");
    if (result.kind === "in_use") {
      throw AppErrors.conflict(
        "This role is still assigned to members or pending invitations. Reassign them first.",
      );
    }
    await this.recordRoleChange(principal, companyId, result.role.key, result.role, null);
  }

  /** Trim the text fields and refuse empty names or permissions the company cannot grant. */
  private async normalizeRole(
    companyId: string,
    input: CompanyRoleInput,
  ): Promise<CompanyRoleInput> {
    const name = input.name.trim();
    if (name.length === 0 || name.length > 80) {
      throw AppErrors.validation("Role name must be between 1 and 80 characters.");
    }
    const permissionKeys = [...new Set(input.permissionKeys)];
    if (permissionKeys.length === 0) {
      throw AppErrors.validation("Choose at least one permission for the role.");
    }
    const catalog = await this.repo.listAvailablePermissions(companyId);
    const grantable = new Set(catalog.filter((p) => p.available).map((p) => p.key));
    const invalid = permissionKeys.filter((key) => !grantable.has(key));
    if (invalid.length > 0) {
      throw AppErrors.validation(
        `These permissions are not available to your company: ${invalid.join(", ")}.`,
        { invalidPermissionKeys: invalid },
      );
    }
    const description = input.description?.trim() ?? "";
    return { name, description: description.length > 0 ? description : null, permissionKeys };
  }

  private async recordRoleChange(
    principal: RequestPrincipal,
    companyId: string,
    roleKey: string,
    before: PermissionTemplateView | null,
    after: PermissionTemplateView | null,
  ): Promise<void> {
    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "access.permissions_changed",
      entityType: "company_role",
      // audit_log.entity_id is a uuid column: record the role's id, not its
      // "role:<id>" member-role key.
      entityId: parseCompanyRoleKey(roleKey) ?? roleKey,
      changes: { before, after },
    });
  }

  /** Permissions available to the caller's active company right now (custom-role picker). */
  async listAvailablePermissions(principal: RequestPrincipal): Promise<AvailablePermissionView[]> {
    const companyId = this.requireTenant(principal);
    return this.repo.listAvailablePermissions(companyId);
  }

  /** Every active member of the caller's company with their effective permissions (Team page). */
  async listMemberPermissions(
    principal: RequestPrincipal,
  ): Promise<MemberEffectivePermissionsView[]> {
    const companyId = this.requireTenant(principal);
    return this.resolver.resolveCompanyMembers(companyId);
  }

  /** Assign a template and/or per-member overrides to a member; audited + cache-invalidating. */
  async assignMemberPermissions(
    principal: RequestPrincipal,
    memberId: string,
    input: AssignMemberInput,
  ): Promise<MemberPermissionsSnapshot> {
    const companyId = this.requireTenant(principal);
    if (input.templateKey === undefined && input.overrides === undefined) {
      throw AppErrors.validation("Provide a templateKey and/or permissions to assign.");
    }
    if (input.templateKey !== undefined) {
      const known = await this.repo.listTemplateKeys(companyId);
      if (!known.includes(input.templateKey)) {
        throw AppErrors.validation(`Unknown permission template: ${input.templateKey}.`);
      }
      // Only an Owner may grant Owner — mirrors the invite-side rule, since
      // holding `access.manage` (this route's only gate) is not itself proof
      // the caller is an Owner.
      if (input.templateKey === OWNER_TEMPLATE_KEY) {
        const actorRole = await this.repo.findOwnRole(companyId, principal.userId);
        if (actorRole !== OWNER_TEMPLATE_KEY) {
          throw AppErrors.forbidden("Only an existing Owner can grant the Owner role.");
        }
      }
    }

    const member = await this.repo.findMember(companyId, memberId);
    if (member === null) {
      throw AppErrors.notFound("Member not found.");
    }

    // Reassigning the company's last Owner away from "owner" would leave it
    // with none — the same invariant `TenancyService.removeMember` protects.
    if (
      input.templateKey !== undefined &&
      input.templateKey !== member.role &&
      member.role === OWNER_TEMPLATE_KEY &&
      !(await this.repo.hasOtherActiveOwner(companyId, memberId))
    ) {
      throw AppErrors.conflict("Cannot change the company's last owner's role.");
    }

    const result = await this.repo.assignMemberPermissions({
      companyId,
      memberId,
      actorId: principal.userId,
      ...(input.templateKey !== undefined ? { templateKey: input.templateKey } : {}),
      ...(input.overrides !== undefined ? { overrides: input.overrides } : {}),
    });

    await this.audit.record({
      companyId,
      actorId: principal.userId,
      action: "access.permissions_changed",
      entityType: "company_member",
      entityId: memberId,
      changes: { before: result.before, after: result.after },
    });
    this.cache.invalidateMember(companyId, result.memberUserId);
    await this.events.publish({
      type: "access.permissions_changed",
      companyId,
      actorId: principal.userId,
      occurredAt: this.clock.now(),
      payload: {
        memberId,
        memberUserId: result.memberUserId,
        ...(input.templateKey !== undefined ? { templateKey: input.templateKey } : {}),
      },
    });

    return result.after;
  }

  private requireTenant(principal: RequestPrincipal): string {
    if (principal.companyId === null) {
      throw AppErrors.forbidden("Select an active company first.");
    }
    return principal.companyId;
  }
}
