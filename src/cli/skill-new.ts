import { existsSync } from "node:fs";
import { join } from "node:path";
import { singleLogicalRoot } from "../shared/logical-roots.ts";
import { type SkillCategory, scaffoldSkill } from "../skill-engine/scaffold.ts";

export interface SkillNewOptions {
  name: string;
  category: string;
  skillType?: string;
  layers?: string;
  driveModels?: string;
  domainTags?: string;
  industry?: string;
  description?: string;
  force?: boolean;
  json?: boolean;
}

export function scaffoldFromOptions(repoRoot: string, opts: SkillNewOptions) {
  const splitList = (value?: string): string[] =>
    (value ?? "")
      .split(",")
      .map((v) => v.trim())
      .filter(Boolean);
  return scaffoldSkill(
    {
      name: opts.name,
      category: opts.category as SkillCategory,
      skillType: opts.skillType,
      layers: splitList(opts.layers),
      driveModels: splitList(opts.driveModels),
      domainTags: splitList(opts.domainTags),
      industry: opts.industry,
      description: opts.description,
    },
    {
      exists: (rel) => existsSync(join(repoRoot, rel)),
      ...(opts.category === "project"
        ? {}
        : { productSkillRoot: singleLogicalRoot(repoRoot, "skills") }),
    },
  );
}
