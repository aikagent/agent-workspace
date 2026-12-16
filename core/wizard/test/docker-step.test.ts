import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { budgetFile, budgetUnset, localContexts, seedBudgets, writeBudget } from "../src/docker";
import { STEPS } from "../src/progress";

const WIZARD = join(import.meta.dir, "..");
const TEMPLATE = join(WIZARD, "..", "adapters", "agent", "omp", "docker-ops", "budget.template.yml");

describe("local containers step", () => {
  test("sits right before verify, after data sources, and does not need omp", () => {
    expect(STEPS.indexOf("docker")).toBe(STEPS.indexOf("datasources") + 1);
    expect(STEPS.indexOf("verify")).toBe(STEPS.indexOf("docker") + 1);
    const tui = readFileSync(join(WIZARD, "src", "tui.ts"), "utf8");
    expect(tui.match(/const OMP_ONLY: Step\[\] = \[([^\]]*)\]/)?.[1]).not.toContain("docker");
  });
});

describe("which kubectl contexts are offered", () => {
  const kubeconfig = {
    clusters: [
      { name: "orb", cluster: { server: "https://127.0.0.1:26443" } },
      { name: "dd", cluster: { server: "https://kubernetes.docker.internal:6443" } },
      { name: "k3d", cluster: { server: "https://0.0.0.0:41234" } },
      { name: "v6", cluster: { server: "https://[::1]:6443" } },
      { name: "cloud", cluster: { server: "https://k8s.example.com:6443" } },
      { name: "lan", cluster: { server: "https://10.0.0.5:6443" } },
    ],
    contexts: [
      { name: "orbstack", context: { cluster: "orb" } },
      { name: "docker-desktop", context: { cluster: "dd" } },
      { name: "k3d-dev", context: { cluster: "k3d" } },
      { name: "ipv6", context: { cluster: "v6" } },
      { name: "prod", context: { cluster: "cloud" } },
      { name: "office", context: { cluster: "lan" } },
      { name: "dangling", context: { cluster: "gone" } },
    ],
  };

  test("only contexts whose server is on this machine; remote, LAN and dangling ones never", () => {
    expect(localContexts(kubeconfig)).toEqual(["orbstack", "docker-desktop", "k3d-dev", "ipv6"]);
  });

  test("an empty or missing kubeconfig offers nothing", () => {
    expect(localContexts({})).toEqual([]);
  });
});

describe("budgets seeded from what runs", () => {
  test("containers are grouped into stacks, summed and rounded up to 256 MiB", () => {
    const ps = ["web-1\tshop\t", "db-1\tshop\t", "k8s_api_api-0_dev_x_0\t\tdev", "scratch\t\t"];
    const stats = ["web-1\t300MiB / 8GiB", "db-1\t100MiB / 8GiB", "k8s_api_api-0_dev_x_0\t1.1GiB / 8GiB", "scratch\t2MiB / 8GiB"];
    expect(seedBudgets(ps, stats)).toEqual({ shop: 512, "ns/dev": 1280, "ctr/scratch": 256 });
  });
});

describe("the budget file the step writes", () => {
  let home: string;
  beforeEach(() => (home = mkdtempSync(join(tmpdir(), "aw-budget-"))));
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  test("keeps the template's comments and holds the chosen values", () => {
    writeBudget(home, TEMPLATE, { reserve_mib: 1536, kube_context: "orbstack", budgets: { shop: 512, "ns/dev": 1280 }, reaper: true });
    const text = readFileSync(budgetFile(home), "utf8");
    expect(text).toContain("# Memory budget of the local container VM");
    expect(Bun.YAML.parse(text)).toEqual({
      reserve_mib: 1536,
      kube_context: "orbstack",
      reaper: { enabled: true, grace_minutes: 10 },
      budgets: { shop: { memory_mib: 512 }, "ns/dev": { memory_mib: 1280 } },
    });
  });

  test("no context and no budgets stay empty, and the reaper stays off", () => {
    writeBudget(home, TEMPLATE, { reserve_mib: 2048, kube_context: "", budgets: {}, reaper: false });
    expect(Bun.YAML.parse(readFileSync(budgetFile(home), "utf8"))).toEqual({ reserve_mib: 2048, kube_context: "", reaper: { enabled: false, grace_minutes: 10 }, budgets: {} });
  });

  test("a missing or still-empty file counts as not set up; one with a context or a budget does not", () => {
    expect(budgetUnset(home)).toBe(true);
    mkdirSync(join(budgetFile(home), ".."), { recursive: true });
    writeFileSync(budgetFile(home), readFileSync(TEMPLATE, "utf8"));
    expect(budgetUnset(home)).toBe(true);
    writeFileSync(budgetFile(home), "reserve_mib: 2048\nkube_context: \"\"\nbudgets: { shop: { memory_mib: 512 } }\n");
    expect(budgetUnset(home)).toBe(false);
  });
});
