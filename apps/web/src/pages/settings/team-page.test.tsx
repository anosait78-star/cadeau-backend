import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/toast/toast";
import {
  CapabilitiesContext,
  type CapabilitiesContextValue,
  type CapabilityRequirement,
} from "@/features/access/capabilities-context";
import { I18nProvider } from "@/i18n/i18n-provider";
import { TeamPage } from "./team-page";

/**
 * The merged Team page: role cards (formerly the Roles page), member cards
 * with their effective permissions, and the manage-only invitations section —
 * split into two sections picked from a pair of cards, remembered in the URL.
 */

const auth = vi.hoisted(() => ({
  user: {
    id: "u1",
    email: "owner@example.com",
    name: "Owner",
    activeCompanyId: "c1",
    companies: [{ id: "c1", name: "Cadeau", role: "owner", status: "active" }],
  },
}));

vi.mock("@/auth/use-auth", () => ({ useAuth: () => auth }));

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const TEMPLATES = [
  {
    key: "owner",
    name: "Owner",
    description: "Full access to everything in the company.",
    permissions: ["orders.read", "orders.manage", "orders.vendor_groups.override"],
    custom: false,
  },
  {
    key: "store_manager",
    name: "Store Manager",
    description: null,
    permissions: [
      "orders.read",
      "orders.manage",
      "customers.read",
      "customers.manage",
      "products.read",
      "products.manage",
    ],
    custom: false,
  },
];

const MEMBERS = [
  {
    id: "m1",
    name: "Sara Ali",
    email: "sara@example.com",
    role: "store_manager",
    status: "active",
    joinedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "m2",
    name: "Omar",
    email: "omar@example.com",
    role: "store_manager",
    status: "active",
    joinedAt: "2026-01-02T00:00:00.000Z",
  },
  {
    id: "m3",
    name: "Mona",
    email: "mona@example.com",
    role: "custom",
    status: "active",
    joinedAt: "2026-01-03T00:00:00.000Z",
  },
  {
    id: "m4",
    name: "Karim Store",
    email: "karim@example.com",
    role: "vendor",
    status: "active",
    joinedAt: "2026-01-04T00:00:00.000Z",
  },
];

const CUSTOM_ID = "11111111-1111-4111-8111-111111111111";
const CUSTOM_TEMPLATE = {
  key: `role:${CUSTOM_ID}`,
  name: "Night shift",
  description: "After-hours orders",
  permissions: ["orders.read"],
  custom: true,
};

let fetchMock: ReturnType<typeof vi.fn>;
let memberPermissionsStatus = 200;
/** What the roles/templates and members endpoints return — reset for every test. */
let templates: unknown[] = [];
let members: unknown[] = [];
/** The status `POST/PUT /access/roles` answers with. */
let roleWriteStatus = 201;

beforeEach(() => {
  memberPermissionsStatus = 200;
  templates = TEMPLATES;
  members = MEMBERS;
  roleWriteStatus = 201;
  localStorage.clear();
  localStorage.setItem("cadeau.locale", "en");
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/access/permission-templates")) {
      return Promise.resolve(json(200, { data: templates }));
    }
    if (url.includes("/access/roles")) {
      if (init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(
        roleWriteStatus < 300
          ? json(roleWriteStatus, CUSTOM_TEMPLATE)
          : json(roleWriteStatus, {
              error: {
                code: "CONFLICT",
                statusCode: roleWriteStatus,
                message: "A role with this name already exists.",
              },
            }),
      );
    }
    if (url.includes("/access/members/permissions")) {
      return memberPermissionsStatus === 200
        ? Promise.resolve(
            json(200, {
              data: [
                { memberId: "m1", role: "store_manager", permissions: ["orders.read"] },
                { memberId: "m2", role: "store_manager", permissions: [] },
                { memberId: "m3", role: "custom", permissions: ["customers.manage"] },
                { memberId: "m4", role: "vendor", permissions: ["inventory.read"] },
              ],
            }),
          )
        : Promise.resolve(json(500, { error: { code: "INTERNAL", statusCode: 500 } }));
    }
    if (url.includes("/access/available-permissions")) {
      return Promise.resolve(
        json(200, {
          data: [{ key: "orders.read", description: null, featureKey: "orders", available: true }],
        }),
      );
    }
    if (url.includes("/companies/c1/members")) return Promise.resolve(json(200, { data: members }));
    if (url.includes("/companies/c1/invitations")) {
      return Promise.resolve(
        json(200, {
          data: [
            {
              id: "i1",
              role: "finance",
              permissionKeys: [],
              status: "pending",
              expiresAt: "2999-01-01T00:00:00.000Z",
            },
          ],
        }),
      );
    }
    return Promise.resolve(json(404, { error: { code: "NOT_FOUND", statusCode: 404 } }));
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function caps(permissions: string[], children: ReactNode): ReactNode {
  const value: CapabilitiesContextValue = {
    status: "ready",
    features: [],
    permissions,
    isSuperAdmin: false,
    has: (req: CapabilityRequirement) =>
      req.permission === undefined || permissions.includes(req.permission),
    reload: () => Promise.resolve(),
  };
  return <CapabilitiesContext value={value}>{children}</CapabilitiesContext>;
}

/** Shows the current query string, so a test can see what the page wrote to the URL. */
function LocationProbe(): ReactNode {
  return <output data-testid="location">{useLocation().search}</output>;
}

function renderPage(permissions = ["access.read", "access.manage"], search = "") {
  return render(
    <MemoryRouter initialEntries={[`/settings/team${search}`]}>
      <I18nProvider>
        <ToastProvider>
          {caps(
            permissions,
            <Routes>
              <Route
                path="/settings/team"
                element={
                  <>
                    <TeamPage />
                    <LocationProbe />
                  </>
                }
              />
            </Routes>,
          )}
        </ToastProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

const MEMBERS_SECTION = "?section=members";
const VENDORS_SECTION = "?section=vendors";

describe("TeamPage", () => {
  it("renders role cards in Arabic, never the seed's English or raw keys", async () => {
    localStorage.setItem("cadeau.locale", "ar");
    renderPage();
    const owner = await screen.findByTestId("role-card-owner");
    expect(within(owner).getByText("مالك")).toBeInTheDocument();
    expect(within(owner).getByText("صلاحية كاملة على كل شيء في الشركة.")).toBeInTheDocument();
    expect(within(owner).getByText("عرض الطلبات")).toBeInTheDocument();
    expect(within(owner).getByText("إدارة الطلبات")).toBeInTheDocument();
    expect(within(owner).getByText("تجاوز حالة التاجر")).toBeInTheDocument();
    expect(screen.queryByText("Owner")).not.toBeInTheDocument();
    expect(screen.queryByText("orders.manage")).not.toBeInTheDocument();
    expect(screen.queryByText("orders.vendor_groups.override")).not.toBeInTheDocument();
  });

  it("counts each role's members and collapses the extra permissions into +N more", async () => {
    renderPage();
    const card = await screen.findByTestId("role-card-store_manager");
    await waitFor(() => expect(within(card).getByText("2 users")).toBeInTheDocument());
    expect(within(card).getByText("6 permissions")).toBeInTheDocument();
    expect(within(card).getByText("+2 more")).toBeInTheDocument();
    expect(within(screen.getByTestId("role-card-owner")).getByText("0 users")).toBeInTheDocument();
  });

  it("shows each member's effective permissions, including a custom member's", async () => {
    renderPage(undefined, MEMBERS_SECTION);
    const custom = await screen.findByTestId("member-card-m3");
    expect(within(custom).getByText("Custom")).toBeInTheDocument();
    await waitFor(() => expect(within(custom).getByText("Manage Customers")).toBeInTheDocument());
    expect(
      within(screen.getByTestId("member-card-m2")).getByText("No permissions assigned."),
    ).toBeInTheDocument();
  });

  it("still shows members when their permissions fail to load", async () => {
    memberPermissionsStatus = 500;
    renderPage(undefined, MEMBERS_SECTION);
    const card = await screen.findByTestId("member-card-m1");
    expect(within(card).getByText("Sara Ali")).toBeInTheDocument();
    await waitFor(() =>
      expect(within(card).getByText("Permissions could not be loaded.")).toBeInTheDocument(),
    );
  });

  it("filters roles by their translated name", async () => {
    localStorage.setItem("cadeau.locale", "ar");
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("role-card-store_manager");
    await user.type(screen.getByRole("searchbox"), "مالك");
    expect(screen.getByTestId("role-card-owner")).toBeInTheDocument();
    expect(screen.queryByTestId("role-card-store_manager")).not.toBeInTheDocument();
  });

  /** Every non-GET call the page made, as `[method, url, parsed body]`. */
  function writes(): [string, string, unknown][] {
    return fetchMock.mock.calls
      .map(([url, init]) => [String(url), init as RequestInit | undefined] as const)
      .filter(([, init]) => (init?.method ?? "GET") !== "GET")
      .map(([url, init]) => [
        init?.method ?? "GET",
        url,
        typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      ]);
  }

  async function fillNewRole(user: ReturnType<typeof userEvent.setup>, name: string) {
    await screen.findByTestId("role-card-owner");
    await user.click(screen.getByRole("button", { name: "Add new role" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Role name"), name);
    await user.click(await within(dialog).findByText("Select all in this section"));
    return dialog;
  }

  it("saves a new role through the API with the chosen permissions, then reloads the roles", async () => {
    const user = userEvent.setup();
    renderPage();
    const dialog = await fillNewRole(user, "Packer");
    await user.click(within(dialog).getByRole("button", { name: "Save role" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(writes()).toEqual([
      [
        "POST",
        expect.stringContaining("/access/roles"),
        { name: "Packer", description: null, permissionKeys: ["orders.read"] },
      ],
    ]);
    const templateReads = fetchMock.mock.calls.filter(([u]) =>
      String(u).includes("/access/permission-templates"),
    );
    expect(templateReads.length).toBeGreaterThanOrEqual(2);
  });

  it("keeps the dialog open and shows the server's reason when saving fails", async () => {
    roleWriteStatus = 409;
    const user = userEvent.setup();
    renderPage();
    const dialog = await fillNewRole(user, "Packer");
    await user.click(within(dialog).getByRole("button", { name: "Save role" }));

    expect(
      await within(dialog).findByText("A role with this name already exists."),
    ).toBeInTheDocument();
    expect(within(dialog).getByLabelText("Role name")).toHaveValue("Packer");
  });

  it("does not offer a role with no permissions for saving", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("role-card-owner");
    await user.click(screen.getByRole("button", { name: "Add new role" }));
    const dialog = await screen.findByRole("dialog");
    await user.type(within(dialog).getByLabelText("Role name"), "Packer");
    expect(within(dialog).getByRole("button", { name: "Save role" })).toBeDisabled();
  });

  it("lets only a company-defined role be edited or deleted, and deletes it through the API", async () => {
    templates = [...TEMPLATES, CUSTOM_TEMPLATE];
    const user = userEvent.setup();
    renderPage();
    const custom = await screen.findByTestId(`role-card-${CUSTOM_TEMPLATE.key}`);
    expect(within(custom).getByRole("button", { name: "Edit role" })).toBeInTheDocument();
    // System templates are read-only.
    expect(
      within(screen.getByTestId("role-card-owner")).queryByRole("button", { name: "Edit role" }),
    ).not.toBeInTheDocument();

    await user.click(within(custom).getByRole("button", { name: "Actions for Night shift" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete role" }));
    const confirm = await screen.findByRole("dialog", { name: "Delete this role?" });
    await user.click(within(confirm).getByRole("button", { name: "Delete role" }));

    await waitFor(() =>
      expect(writes()).toEqual([
        ["DELETE", expect.stringContaining(`/access/roles/${CUSTOM_ID}`), undefined],
      ]),
    );
  });

  it("offers a company-defined role in the invite dialog and shows its name on members", async () => {
    templates = [...TEMPLATES, CUSTOM_TEMPLATE];
    members = [
      ...MEMBERS,
      {
        id: "m5",
        name: "Nour",
        email: "nour@example.com",
        role: CUSTOM_TEMPLATE.key,
        status: "active",
        joinedAt: "2026-01-05T00:00:00.000Z",
      },
    ];
    const user = userEvent.setup();
    renderPage(undefined, MEMBERS_SECTION);
    const card = await screen.findByTestId("member-card-m5");
    await waitFor(() => expect(within(card).getByText("Night shift")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "Invite member" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("combobox"));
    expect(await screen.findByRole("option", { name: "Night shift" })).toBeInTheDocument();
  });

  it("shows invitations and the manage buttons only with access.manage", async () => {
    renderPage(undefined, MEMBERS_SECTION);
    expect(await screen.findByText("Pending invitations")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Invite member" })).toBeInTheDocument();
  });

  it("hides invitations and never asks for them without access.manage", async () => {
    renderPage(["access.read"], MEMBERS_SECTION);
    await screen.findByTestId("member-card-m1");
    expect(screen.queryByText("Pending invitations")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add new role" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("/invitations"))).toBe(false);
  });

  it("opens on roles, and switching to the team section shows members and records it", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("role-card-owner");
    expect(screen.queryByTestId("member-card-m1")).not.toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /^Roles & permissions/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await user.click(screen.getByRole("tab", { name: /^Team/ }));
    expect(await screen.findByTestId("member-card-m1")).toBeInTheDocument();
    expect(screen.queryByTestId("role-card-owner")).not.toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("section=members");
    // The invitations belong to the team section.
    expect(screen.getByText("Pending invitations")).toBeInTheDocument();
  });

  it("shows each section's counts on its card", async () => {
    renderPage();
    const roles = await screen.findByRole("tab", { name: /^Roles & permissions/ });
    await waitFor(() => expect(within(roles).getByText("2 roles")).toBeInTheDocument());
    const team = screen.getByRole("tab", { name: /^Team/ });
    await waitFor(() =>
      expect(within(team).getByText("3 members · 1 pending")).toBeInTheDocument(),
    );
    const vendors = screen.getByRole("tab", { name: /^Vendor accounts/ });
    await waitFor(() => expect(within(vendors).getByText("1 accounts")).toBeInTheDocument());
  });

  it("searches members by name, email or role in the team section, and resets on switch", async () => {
    const user = userEvent.setup();
    renderPage(undefined, MEMBERS_SECTION);
    await screen.findByTestId("member-card-m1");
    const search = screen.getByRole("searchbox", { name: "Search members…" });
    await user.type(search, "omar@");
    expect(screen.getByTestId("member-card-m2")).toBeInTheDocument();
    expect(screen.queryByTestId("member-card-m1")).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, "zzz");
    expect(screen.getAllByText("No members match your search.")).toHaveLength(1);

    await user.click(screen.getByRole("tab", { name: /^Roles & permissions/ }));
    expect(await screen.findByRole("searchbox", { name: "Search roles…" })).toHaveValue("");
    expect(screen.getByTestId("role-card-owner")).toBeInTheDocument();
  });

  it("offers each section's own action: add role on roles, invite on team", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("role-card-owner");
    expect(screen.getByRole("button", { name: "Add new role" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Invite member" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: /^Team/ }));
    expect(await screen.findByRole("button", { name: "Invite member" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add new role" })).not.toBeInTheDocument();
  });

  it("keeps vendor accounts out of the team section", async () => {
    renderPage(undefined, MEMBERS_SECTION);
    await screen.findByTestId("member-card-m1");
    expect(screen.queryByTestId("member-card-m4")).not.toBeInTheDocument();
  });

  it("lists vendor accounts on their own card, recorded in the URL, without invitations", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId("role-card-owner");
    await user.click(screen.getByRole("tab", { name: /^Vendor accounts/ }));
    expect(await screen.findByTestId("member-card-m4")).toBeInTheDocument();
    expect(screen.queryByTestId("member-card-m1")).not.toBeInTheDocument();
    expect(screen.getByTestId("location")).toHaveTextContent("section=vendors");
    expect(screen.queryByText("Pending invitations")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Invite member" })).not.toBeInTheDocument();
  });

  it("searches vendor accounts on the vendors card", async () => {
    const user = userEvent.setup();
    renderPage(undefined, VENDORS_SECTION);
    await screen.findByTestId("member-card-m4");
    const search = screen.getByRole("searchbox", { name: "Search vendor accounts…" });
    await user.type(search, "zzz");
    expect(screen.queryByTestId("member-card-m4")).not.toBeInTheDocument();
    expect(screen.getByText("No vendor accounts match your search.")).toBeInTheDocument();
  });
});
