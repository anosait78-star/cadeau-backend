/**
 * The EPIC-5 access catalog — the single source of truth for the system
 * reference data the access model resolves against: the feature catalog, the
 * permission catalog and its feature edges, the subscription plans, and the six
 * permission templates. The seeders in `./access-seeders.ts` upsert exactly
 * this, idempotently, so the catalog lives in code and ships to every
 * environment (ADR-004: adding a module = adding a key here, no core change).
 */

/** A feature in the catalog. `active: false` is a platform-wide kill switch. */
export interface FeatureDef {
  readonly key: string;
  readonly name: string;
  readonly category: string;
  readonly active: boolean;
}

/** A subscription plan and the feature keys it includes. */
export interface PlanDef {
  readonly code: string;
  readonly name: string;
  readonly description: string;
  readonly features: readonly string[];
}

/** A permission template (role preset) and the permission keys it grants. */
export interface TemplateDef {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly string[];
}

/**
 * Feature keys owned by later epics. `access` is deliberately NOT a feature —
 * access management is core (always on), so its permissions are
 * feature-independent. `ai` ships inactive (ADR-004: AI out by default).
 */
export const FEATURES: readonly FeatureDef[] = [
  { key: "master-data", name: "Master Data", category: "platform", active: true },
  { key: "products", name: "Products", category: "catalog", active: true },
  { key: "inventory", name: "Inventory & Warehouses", category: "operations", active: true },
  { key: "customers", name: "Customers", category: "operations", active: true },
  { key: "orders", name: "Orders", category: "operations", active: true },
  { key: "shipping", name: "Shipping", category: "operations", active: true },
  { key: "finance", name: "Finance & Compliance", category: "finance", active: true },
  { key: "analytics", name: "Analytics", category: "insights", active: true },
  { key: "notifications", name: "Notifications", category: "operations", active: true },
  { key: "messaging", name: "Vendor Messaging", category: "operations", active: true },
  { key: "vendor_payouts", name: "Vendor Payouts", category: "finance", active: true },
  {
    key: "storefront_integration",
    name: "Storefront Integration",
    category: "operations",
    active: true,
  },
  { key: "ai", name: "AI", category: "insights", active: false },
];

/** Feature keys that carry `read`/`manage` permissions gated by that feature. */
const PERMISSIONED_FEATURES: readonly string[] = [
  "master-data",
  "products",
  "inventory",
  "customers",
  "orders",
  "shipping",
  "finance",
  "analytics",
  "notifications",
  "messaging",
  // Vendor payouts (2026-11-17): `read` is warehouse-scoped like
  // `messaging.read` — a vendor reaches only their own ledger and payouts —
  // while `manage` (requesting a payout, cancelling it, forcing its
  // confirmation, manual adjustments) is a company-side power only.
  "vendor_payouts",
];

/** A catalog permission: its key, a human description, and its gating feature (if any). */
export interface PermissionDef {
  readonly key: string;
  readonly description: string;
  /** The feature that must be enabled for this permission to be effective; null ⇒ core. */
  readonly feature: string | null;
}

/**
 * The permission catalog: two feature-independent `access.*` permissions plus a
 * `read`/`manage` pair per permissioned feature (each gated by its feature).
 */
export const PERMISSIONS: readonly PermissionDef[] = [
  {
    key: "access.read",
    description: "View access, features, and permission templates",
    feature: null,
  },
  {
    key: "access.manage",
    description: "Assign permissions and templates to members",
    feature: null,
  },
  ...PERMISSIONED_FEATURES.flatMap((feature): PermissionDef[] => [
    { key: `${feature}.read`, description: `View ${feature}`, feature },
    { key: `${feature}.manage`, description: `Create, update, and delete ${feature}`, feature },
  ]),
  // Storefront integration has a single management permission (no separate
  // `.read`): the ingestion routes are API-key-gated, not permission-gated,
  // so there is nothing for a read-only permission to gate here.
  {
    key: "integrations.manage",
    description: "Create, rotate, and revoke storefront connections",
    feature: "storefront_integration",
  },
  // Assigning orders is split out from `orders.manage` (EPIC-15): it also
  // controls visibility — a caller without it only ever sees orders assigned
  // to them, regardless of `orders.read`/`orders.manage`.
  {
    key: "orders.assign",
    description: "Assign orders to team members; see every order in the company",
    feature: "orders",
  },
  // Correcting a vendor's own group status is split out from `orders.manage`
  // (Vendor Accounts): a vendor may only move their group forward, so undoing a
  // mistake — a group marked delivered that never shipped — needs an actor above
  // them. Seeded only into the Owner and Manager templates, but it is an
  // ordinary catalog key: an Owner may grant it to anyone else deliberately.
  {
    key: "orders.vendor_groups.override",
    description: "Set any vendor group's status, including moving it backward",
    feature: "orders",
  },
  // Seeing who keyed each order in (2026-11-28). Split out from `orders.read`
  // so a manager can audit their team without every agent seeing who took
  // which order. Owner/Manager get it through ALL_PERMISSION_KEYS; Store
  // Manager is granted it explicitly below.
  {
    key: "orders.view_creator",
    description: "See which team member entered each order",
    feature: "orders",
  },
  // Deleting a `test` order for good (2026-12-02). Irreversible, so split out
  // from `orders.manage`: an agent can mark an order a test, only a manager
  // can erase it. Owner/Manager get it through ALL_PERMISSION_KEYS; Store
  // Manager is granted it explicitly below.
  {
    key: "orders.delete_test",
    description: "Permanently delete an order marked as a test",
    feature: "orders",
  },
  // Posting is split out from `messaging.manage` (EPIC-17) because the two sides
  // of a vendor conversation need different powers. A vendor must be able to
  // write in their own thread, but `messaging.manage` also carries "every
  // thread in the company" — granting it to a vendor would expose the others.
  // So the vendor template gets `messaging.read` + `messaging.send`, whose
  // reach is bounded by `company_members.warehouse_id` (and by the RLS policy
  // on `message_threads`) to the single thread they belong to.
  {
    key: "messaging.send",
    description: "Post messages in a conversation you are a participant in",
    feature: "messaging",
  },
];

/** Every permission key — the Owner template grants all of them. */
export const ALL_PERMISSION_KEYS: readonly string[] = PERMISSIONS.map((p) => p.key);

/** The `read`/`manage` permission keys for a set of features. */
function perms(features: readonly string[], levels: readonly ("read" | "manage")[]): string[] {
  return features.flatMap((f) => levels.map((l) => `${f}.${l}`));
}

export const PLANS: readonly PlanDef[] = [
  {
    code: "free",
    name: "Free",
    description: "Core operations for a single small store.",
    features: ["master-data", "products", "customers", "orders"],
  },
  {
    code: "standard",
    name: "Standard",
    description:
      "Growing stores: inventory, shipping, notifications, vendor messaging, and vendor payouts.",
    features: [
      "master-data",
      "products",
      "customers",
      "orders",
      "inventory",
      "shipping",
      "notifications",
      "messaging",
      "vendor_payouts",
    ],
  },
  {
    code: "pro",
    name: "Pro",
    description: "Everything: finance, compliance, and analytics.",
    features: [
      "master-data",
      "products",
      "customers",
      "orders",
      "inventory",
      "shipping",
      "notifications",
      "messaging",
      "vendor_payouts",
      "finance",
      "analytics",
      "storefront_integration",
    ],
  },
];

export const TEMPLATES: readonly TemplateDef[] = [
  {
    key: "owner",
    name: "Owner",
    description: "Full access to everything in the company.",
    permissions: ALL_PERMISSION_KEYS,
  },
  {
    key: "manager",
    name: "Manager",
    description:
      "Full operational access across the company, like Owner, but cannot manage team roles and permissions unless granted separately.",
    permissions: ALL_PERMISSION_KEYS.filter((key) => key !== "access.manage"),
  },
  {
    key: "store_manager",
    name: "Store Manager",
    description: "Runs day-to-day operations across the store.",
    permissions: [
      "access.read",
      "integrations.manage",
      "orders.view_creator",
      "orders.delete_test",
      ...perms(["orders", "products", "inventory", "customers", "shipping"], ["read", "manage"]),
      ...perms(["analytics", "finance", "vendor_payouts"], ["read"]),
      ...perms(["messaging"], ["read", "manage"]),
      "messaging.send",
    ],
  },
  {
    key: "call_center",
    name: "Call Center",
    description: "Handles orders and customer contact.",
    permissions: [
      ...perms(["orders", "customers"], ["read", "manage"]),
      // Taking an order means picking a product and telling the customer
      // whether it is in stock, so the order-taking role reads both
      // (2026-10-18). Without products.read the order form's picker returns
      // 403 and looks empty, as if the catalogue had no products at all.
      ...perms(["products", "inventory"], ["read"]),
      // The same form asks for a governorate (master data) and, for a new
      // customer, the carrier's own city list (shipping). Each one missing
      // empties a dropdown the order cannot be completed without, and
      // shipping.read also lets them answer "where is my order?" without
      // handing the question to someone else (2026-10-24).
      ...perms(["master-data", "shipping"], ["read"]),
    ],
  },
  {
    key: "warehouse",
    name: "Warehouse",
    description: "Manages stock, fulfilment, and shipping.",
    permissions: [
      ...perms(["inventory", "shipping"], ["read", "manage"]),
      ...perms(["products", "orders"], ["read"]),
    ],
  },
  {
    key: "finance",
    name: "Finance",
    description: "Owns finance, invoicing, and reconciliation.",
    permissions: [
      "access.read",
      ...perms(["finance", "vendor_payouts"], ["read", "manage"]),
      ...perms(["analytics", "orders"], ["read"]),
    ],
  },
  {
    key: "marketing",
    name: "Marketing",
    description: "Analytics and customer engagement.",
    permissions: [
      ...perms(["analytics", "customers"], ["read"]),
      ...perms(["notifications"], ["read", "manage"]),
    ],
  },
  // Vendor Accounts, Phase 1: a member scoped to exactly one warehouse
  // (company_members.warehouse_id), created only by accepting a
  // WarehouseJoinCode — never reachable from the general invitation endpoint
  // (not in TEMPLATE_ROLES). Deliberately minimal: `inventory.read` is the
  // only surface that is warehouse-scoped so far (InventoryService restricts
  // it to the member's own warehouse); no products/orders permissions yet —
  // those modules aren't warehouse-aware until a later phase, and granting
  // them now would leak every other vendor's data.
  //
  // EPIC-17 adds `messaging.read` + `messaging.send`: warehouse-scoped like
  // `inventory.read`, so they reach exactly one thread — the vendor's own. The
  // company-wide half of messaging lives in `messaging.manage`, which a vendor
  // never gets.
  //
  // Vendor payouts add `vendor_payouts.read`: the vendor's own balance,
  // statement and payouts — warehouse-scoped in the service and in RLS. The
  // vendor confirms receipt of their own payout through the same scope;
  // everything else about payouts is `vendor_payouts.manage`, never theirs.
  {
    key: "vendor",
    name: "Vendor",
    description:
      "Manages their own warehouse only — scoped automatically to the warehouse they joined.",
    permissions: ["inventory.read", "messaging.read", "messaging.send", "vendor_payouts.read"],
  },
];
