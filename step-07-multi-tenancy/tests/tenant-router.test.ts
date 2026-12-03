import { describe, expect, it } from "vitest";
import { routeFromTenantRow, pickConnectionSource, type TenantRoute } from "../src/tenant-router";

// Both functions under test here are deliberately pure — no pg Client, no
// network, no Neon. This is the "unit tests using mocks or safe local test
// doubles" this step's own task asks for: a plain fake Env object stands in
// for real bindings, and a plain row object stands in for a real query
// result, so the routing *decision* is tested on its own, independent of
// whether a real database is reachable.

describe("routeFromTenantRow", () => {
  it("routes to shared when no row exists for this tenant", () => {
    expect(routeFromTenantRow(undefined)).toEqual({ tier: "shared" });
  });

  it("routes to shared when the row explicitly says shared", () => {
    expect(routeFromTenantRow({ tier: "shared", database_binding: null })).toEqual({ tier: "shared" });
  });

  it("routes to enterprise, naming its database binding, when the row says so", () => {
    expect(routeFromTenantRow({ tier: "enterprise", database_binding: "HYPERDRIVE_ACME" })).toEqual({
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ACME",
    });
  });

  it("throws rather than silently misrouting an enterprise row with no binding recorded", () => {
    expect(() => routeFromTenantRow({ tier: "enterprise", database_binding: null })).toThrow(
      /no database_binding recorded/,
    );
  });
});

describe("pickConnectionSource", () => {
  it("picks the shared Hyperdrive binding's connection string when one is configured", () => {
    const fakeEnv = {
      HYPERDRIVE: { connectionString: "postgresql://shared-via-hyperdrive" },
      DATABASE_URL: "postgresql://shared-fallback",
    } as unknown as Env;

    expect(pickConnectionSource(fakeEnv, { tier: "shared" })).toEqual({
      connectionString: "postgresql://shared-via-hyperdrive",
    });
  });

  it("falls back to DATABASE_URL for the shared tier when no Hyperdrive binding exists locally", () => {
    const fakeEnv = { DATABASE_URL: "postgresql://shared-fallback" } as unknown as Env;

    expect(pickConnectionSource(fakeEnv, { tier: "shared" })).toEqual({
      connectionString: "postgresql://shared-fallback",
    });
  });

  it("picks an enterprise tenant's own named binding, not the shared one", () => {
    const fakeEnv = {
      HYPERDRIVE: { connectionString: "postgresql://shared-via-hyperdrive" },
      DATABASE_URL: "postgresql://shared-fallback",
      HYPERDRIVE_ACME: { connectionString: "postgresql://acme-dedicated-db" },
    } as unknown as Env;
    const route: TenantRoute = { tier: "enterprise", databaseBinding: "HYPERDRIVE_ACME" };

    expect(pickConnectionSource(fakeEnv, route)).toEqual({ connectionString: "postgresql://acme-dedicated-db" });
  });

  it("fails clearly, not silently, when an enterprise tenant's named binding isn't actually configured on this Worker", () => {
    const fakeEnv = { DATABASE_URL: "postgresql://shared-fallback" } as unknown as Env;
    const route: TenantRoute = { tier: "enterprise", databaseBinding: "HYPERDRIVE_NOT_BOUND" };

    expect(() => pickConnectionSource(fakeEnv, route)).toThrow(/HYPERDRIVE_NOT_BOUND.*not configured/);
  });

  it("never falls back to the shared connection string for an enterprise tenant whose own binding is missing", () => {
    // The specific failure mode this test guards against: a bug that
    // silently reused env.DATABASE_URL/env.HYPERDRIVE when the named
    // enterprise binding wasn't found, which would put an enterprise
    // tenant's data in the shared database instead of failing loudly.
    const fakeEnv = {
      HYPERDRIVE: { connectionString: "postgresql://shared-via-hyperdrive" },
      DATABASE_URL: "postgresql://shared-fallback",
    } as unknown as Env;
    const route: TenantRoute = { tier: "enterprise", databaseBinding: "HYPERDRIVE_MISSING" };

    expect(() => pickConnectionSource(fakeEnv, route)).toThrow();
  });
});
