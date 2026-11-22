/**
 * The invitation role vocabulary (Team/Invitations, EPIC-15) — shared between
 * the presentation-layer DTO (request shape validation) and the application
 * service (business validation), so both stay in lockstep with a single
 * source of truth.
 */

/** The fixed permission-template keys a member may be invited under (EPIC-5 catalog). */
export const TEMPLATE_ROLES = [
  "owner",
  "manager",
  "store_manager",
  "call_center",
  "warehouse",
  "finance",
  "marketing",
] as const;

/**
 * The Owner template key. Called out separately because inviting a new Owner
 * carries its own authorization rule (see {@link TenancyService.createInvitation}) —
 * the permission catalog has no dedicated "manage owners" capability (EPIC-5
 * ships only `access.read`/`access.manage`), so that rule is enforced against
 * the caller's own membership role instead of a permission key.
 */
export const OWNER_ROLE = "owner" as const;

/**
 * The Manager template key. Full operational access like Owner, minus
 * `access.manage` by default — an inviter may optionally layer `access.manage`
 * (or other keys) on top via `permissionKeys`, same mechanism as the custom
 * role, so granting team-management power to a Manager is opt-in per invite.
 */
export const MANAGER_ROLE = "manager" as const;

/** Sentinel role for a one-off, hand-picked permission set (never a reusable role). */
export const CUSTOM_ROLE = "custom" as const;

/** Every role an invitation may carry. */
export const INVITABLE_ROLES = [...TEMPLATE_ROLES, CUSTOM_ROLE] as const;

export type InvitableRole = (typeof INVITABLE_ROLES)[number];

/**
 * Matches every role an invitation may carry: a fixed template, the `custom`
 * sentinel, or a company-defined role key (`role:<uuid>`). Whether a company
 * role actually exists for the inviting company is checked by the service.
 */
export const INVITABLE_ROLE_PATTERN = new RegExp(
  `^(?:${INVITABLE_ROLES.join("|")}|role:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$`,
);

/**
 * The Vendor template key (Vendor Accounts, Phase 1). Deliberately NOT part of
 * `TEMPLATE_ROLES`/`INVITABLE_ROLES` — a vendor membership always carries a
 * `warehouseId`, which the general `POST /companies/:id/invitations` endpoint
 * has no way to supply. A vendor membership is only ever created by accepting
 * a `WarehouseJoinCode` (see `TenancyService.joinWarehouseByCode`).
 */
export const VENDOR_ROLE = "vendor" as const;
