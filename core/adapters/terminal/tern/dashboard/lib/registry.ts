import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/** What the board needs from `agents/<org>/<project>/<role>/agent.yml`. */
export interface RegistryAgent {
  key: string;
  cwd: string | undefined;
  launch: string | undefined;
  description: string;
  writes: boolean;
  tier: string;
  mustNot: string[];
}

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Reads one agent.yml (as the wizard writes it); undefined when it is not a mapping. */
export function parseAgent(key: string, text: string): RegistryAgent | undefined {
  let y: unknown;
  try {
    y = Bun.YAML.parse(text);
  } catch {
    return undefined;
  }
  if (!y || typeof y !== "object" || Array.isArray(y)) return undefined;
  const o = y as Record<string, unknown>;
  const must = Array.isArray(o.mustNot) ? o.mustNot.map(String) : [];
  const launch = o.launch && typeof o.launch === "object" ? str((o.launch as Record<string, unknown>).omp) : undefined;
  const model = o.model && typeof o.model === "object" ? str((o.model as Record<string, unknown>).tier) : undefined;
  return { key, cwd: str(o.cwd)?.trim(), launch, description: str(o.description) ?? "", writes: o.writes === true, tier: model ?? "", mustNot: must };
}

const dirs = (d: string) => (existsSync(d) ? readdirSync(d).filter((e) => statSync(join(d, e)).isDirectory()) : []);

/** Every generated agent. Walks directories only: `agents/routing.json` sits there once routing is on. */
export function readRegistry(agentsDir: string): RegistryAgent[] {
  return dirs(agentsDir).flatMap((org) =>
    dirs(join(agentsDir, org)).flatMap((proj) =>
      dirs(join(agentsDir, org, proj)).flatMap((role) => {
        const file = join(agentsDir, org, proj, role, "agent.yml");
        const agent = existsSync(file) ? parseAgent(`${org}/${proj}/${role}`, readFileSync(file, "utf8")) : undefined;
        return agent ? [agent] : [];
      }),
    ),
  );
}
