/**
 * Company-defined roles are stored in `company_roles` and held by a member as
 * `company_members.role = "role:<uuid>"`. The prefix keeps them apart from the
 * seeded template keys ("owner", "manager", …) and the "custom" sentinel, so a
 * role name can never collide with — or impersonate — a system template.
 */
export const COMPANY_ROLE_PREFIX = "role:";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The member-role key for a company role id. */
export function companyRoleKey(id: string): string {
  return `${COMPANY_ROLE_PREFIX}${id}`;
}

/** The role id inside a member-role key, or `null` when the key is not a company role. */
export function parseCompanyRoleKey(key: string): string | null {
  if (!key.startsWith(COMPANY_ROLE_PREFIX)) return null;
  const id = key.slice(COMPANY_ROLE_PREFIX.length);
  return UUID_RE.test(id) ? id : null;
}
