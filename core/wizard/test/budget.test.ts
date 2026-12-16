import { describe, expect, test } from "bun:test";
import { admit, budgetFor, expired, parseMib, unitOf, type Budget } from "../../adapters/agent/omp/docker-ops/skills/docker-compose-ops/scripts/budget";

const budget: Budget = {
  reserve_mib: 2048,
  budgets: {
    observability: { memory_mib: 3072 },
    "ns/shop": { memory_mib: 6144, ttl_days: 2 },
    "ns/big": { memory_mib: 12288 },
    "ns/e2e-*": { memory_mib: 3500, ttl_days: 1 },
  },
};

describe("reading docker stats", () => {
  test("memory usage is converted to MiB whatever the unit", () => {
    expect(parseMib("1.5GiB / 11.73GiB")).toBe(1536);
    expect(parseMib("512MiB / 1GiB")).toBe(512);
    expect(parseMib("2048KiB / 1GiB")).toBe(2);
    expect(parseMib("0B / 0B")).toBe(0);
  });
});

describe("which stack a container belongs to", () => {
  test("a compose project, then a Kubernetes namespace, then the container itself", () => {
    expect(unitOf("observability-web-1", "observability", "")).toBe("observability");
    expect(unitOf("k8s_api_api-1_shop_x_0", "", "shop")).toBe("ns/shop");
    expect(unitOf("scratch-db", "", "")).toBe("ctr/scratch-db");
  });
});

describe("finding a stack's budget", () => {
  test("an exact key wins over a pattern; a pattern covers names that change every run", () => {
    expect(budgetFor(budget, "ns/shop")?.memory_mib).toBe(6144);
    expect(budgetFor(budget, "ns/e2e-t1-20261216-api")?.memory_mib).toBe(3500);
    expect(budgetFor(budget, "ns/other")).toBeUndefined();
  });
});

describe("admitting a stack into the VM", () => {
  const vm = 12288;

  test("a stack with no budget is refused", () => {
    const r = admit(budget, vm, [], ["newstack"]);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("no budget");
  });

  test("a stack that fits next to what runs is admitted", () => {
    const r = admit(budget, vm, [{ unit: "observability", memMib: 1000 }], ["ns/shop"]);
    // observability charged at its budget 3072, shop needs 6144: 9216 <= 12288 - 2048
    expect(r.committed).toBe(3072);
    expect(r.ok).toBe(true);
  });

  test("a stack whose limits would exhaust the VM is refused", () => {
    const r = admit(budget, vm, [{ unit: "observability", memMib: 1000 }], ["ns/big"]);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("does not fit");
  });

  test("stacks started together are checked together, not one at a time", () => {
    const r = admit(budget, vm, [{ unit: "ctr/scratch-db", memMib: 4000 }], ["ns/e2e-t1-a", "ns/e2e-t1-b"]);
    // 4000 + 3500 + 3500 = 11000 > 10240; each alone would fit
    expect(r.need).toBe(7000);
    expect(r.ok).toBe(false);
  });

  test("running stacks without a budget count at what they use now", () => {
    const r = admit(budget, vm, [{ unit: "ctr/scratch-db", memMib: 300 }, { unit: "ctr/scratch-db", memMib: 200 }], ["observability"]);
    expect(r.committed).toBe(500);
    expect(r.rows.find((x) => x.unit === "ctr/scratch-db")?.source).toBe("usage, no budget");
  });

  test("a stack using more than its budget counts at its usage", () => {
    const r = admit(budget, vm, [{ unit: "observability", memMib: 4000 }], ["ns/shop"]);
    expect(r.committed).toBe(4000);
  });

  test("restarting a stack that already runs does not count it twice", () => {
    const r = admit(budget, vm, [{ unit: "ns/shop", memMib: 5000 }, { unit: "observability", memMib: 100 }], ["ns/shop"]);
    expect(r.committed).toBe(3072);
    expect(r.ok).toBe(true);
  });
});

describe("stacks past their time to live", () => {
  const now = new Date("2026-12-16T12:00:00Z");

  test("a stack older than its ttl_days and a running stack with no budget are listed; no ttl never expires", () => {
    const rows = expired(budget, [
      { unit: "ns/shop", since: new Date("2026-12-11T12:00:00Z") },
      { unit: "observability", since: new Date("2026-01-01T00:00:00Z") },
      { unit: "ns/unknown", since: new Date("2026-12-16T11:00:00Z") },
      { unit: "ns/e2e-t1-old", since: new Date("2026-12-14T12:00:00Z") },
    ], now);
    expect(rows.map((r) => r.unit)).toEqual(["ns/shop", "ns/unknown", "ns/e2e-t1-old"]);
    expect(rows[0].why).toContain("ttl 2 days");
    expect(rows[1].why).toContain("no budget");
  });

  test("a stack younger than its ttl is not listed", () => {
    expect(expired(budget, [{ unit: "ns/shop", since: new Date("2026-12-15T12:00:00Z") }], now)).toEqual([]);
  });
});
