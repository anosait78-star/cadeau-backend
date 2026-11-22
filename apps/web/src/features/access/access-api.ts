import { apiFetch } from "@/lib/api-client";

/** The caller's resolved capabilities (`GET /v1/access/capabilities`). */
export interface Capabilities {
  readonly features: string[];
  readonly permissions: string[];
  readonly isSuperAdmin: boolean;
  readonly activeCompanyId: string | null;
}

/** A feature in the catalog, annotated with whether it is enabled for the company. */
export interface FeatureView {
  readonly key: string;
  readonly name: string;
  readonly category: string;
  readonly enabled: boolean;
}

/** A permission template (role preset) with its granted permission keys. */
export interface PermissionTemplateView {
  readonly key: string;
  readonly name: string;
  readonly description: string | null;
  readonly permissions: string[];
  /** `true` for a role this company defined itself — the only kind that can be edited or deleted. */
  readonly custom: boolean;
}

/** `GET /v1/access/capabilities` — the caller's effective capabilities (cached server-side). */
export function getCapabilities(): Promise<Capabilities> {
  return apiFetch<Capabilities>("/access/capabilities");
}

/** `GET /v1/access/features` — the feature catalog annotated for the active company. */
export function getFeatures(): Promise<{ data: FeatureView[] }> {
  return apiFetch<{ data: FeatureView[] }>("/access/features");
}

/** `GET /v1/access/permission-templates` — the role templates. */
export function getPermissionTemplates(): Promise<{ data: PermissionTemplateView[] }> {
  return apiFetch<{ data: PermissionTemplateView[] }>("/access/permission-templates");
}

/** What the role form sends: a name, an optional description, and the permission keys. */
export interface RoleInput {
  readonly name: string;
  readonly description: string | null;
  readonly permissionKeys: readonly string[];
}

/** `POST /v1/access/roles` — create a role for the active company. */
export function createRole(input: RoleInput): Promise<PermissionTemplateView> {
  return apiFetch<PermissionTemplateView>("/access/roles", { method: "POST", body: input });
}

/** `PUT /v1/access/roles/{id}` — replace a company role (`id` is the key without its `role:` prefix). */
export function updateRole(roleId: string, input: RoleInput): Promise<PermissionTemplateView> {
  return apiFetch<PermissionTemplateView>(`/access/roles/${roleId}`, {
    method: "PUT",
    body: input,
  });
}

/** `DELETE /v1/access/roles/{id}` — delete a company role nobody holds. */
export function deleteRole(roleId: string): Promise<void> {
  return apiFetch<void>(`/access/roles/${roleId}`, { method: "DELETE" });
}

/** One active member's role and effective permission keys. */
export interface MemberPermissionsView {
  readonly memberId: string;
  readonly role: string;
  readonly permissions: string[];
}

/** `GET /v1/access/members/permissions` — every active member's effective permissions. */
export function listMemberPermissions(): Promise<{ data: MemberPermissionsView[] }> {
  return apiFetch<{ data: MemberPermissionsView[] }>("/access/members/permissions");
}

/** One per-member permission override. */
export interface MemberPermissionOverride {
  readonly key: string;
  readonly granted: boolean;
}

/** `PUT /v1/access/members/{id}/permissions` — assign a template and/or overrides. */
export function assignMemberPermissions(
  memberId: string,
  input: { templateKey?: string; permissions?: MemberPermissionOverride[] },
): Promise<{ role: string; overrides: MemberPermissionOverride[] }> {
  return apiFetch(`/access/members/${memberId}/permissions`, { method: "PUT", body: input });
}
