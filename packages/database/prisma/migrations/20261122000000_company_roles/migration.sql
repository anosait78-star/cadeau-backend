-- Company-defined roles (Team → "Add new role").
--
-- The system permission templates (permission_templates / role_permissions) stay
-- global, seed-only reference data. A role a company builds for itself is tenant
-- data, so it lives in its own tenant-scoped table instead of widening the
-- catalog's RLS: a member holds it through `company_members.role = 'role:<id>'`,
-- and the access resolver reads `permission_keys` for such a role in the same
-- tenant transaction it already uses.
--
-- `permission_keys` is a plain text[] (same precedent as
-- invitations.custom_permission_keys): the plan/feature availability check
-- (ADR-0003) is enforced by the service on every write and again by the
-- resolver on every request, so the column never grants beyond the plan.
--
-- Forward-only. Rollback guidance: ../../../../docs/runbooks/rollback.md

CREATE TABLE public.company_roles (
  id              uuid        NOT NULL DEFAULT gen_random_uuid(),
  company_id      uuid        NOT NULL,
  name            text        NOT NULL,
  description     text,
  permission_keys text[]      NOT NULL DEFAULT '{}',
  created_by      uuid,
  updated_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_roles_pkey PRIMARY KEY (id),
  CONSTRAINT company_roles_company_name_key UNIQUE (company_id, name),
  CONSTRAINT company_roles_name_check CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT company_roles_company_fk FOREIGN KEY (company_id)
    REFERENCES public.companies (id) ON DELETE CASCADE
);

COMMENT ON TABLE public.company_roles IS
  'A role a company defined for itself (Team page). Tenant-scoped; held via company_members.role = ''role:<id>''.';

CREATE INDEX company_roles_company_idx ON public.company_roles (company_id);

CREATE TRIGGER company_roles_touch_updated_at
  BEFORE UPDATE ON public.company_roles
  FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

ALTER TABLE public.company_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_roles FORCE  ROW LEVEL SECURITY;

CREATE POLICY company_roles_tenant ON public.company_roles
  USING (company_id = app.current_company_id())
  WITH CHECK (company_id = app.current_company_id());
