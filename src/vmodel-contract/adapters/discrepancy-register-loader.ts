import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import YAML from "yaml";
import { logicalDocPath } from "../../shared/logical-scan.ts";

export const DISCREPANCY_REGISTER_PATH = "dev/docs/process/l8-discrepancy-register.yaml";

export class DiscrepancyRegisterUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiscrepancyRegisterUnreadable";
  }
}

// この 1 file 以外は読まない (L6 §5)。
export function loadDiscrepancyRegister(repoRoot: string): unknown {
  try {
    return YAML.parse(
      readFileSync(resolve(repoRoot, logicalDocPath(repoRoot, DISCREPANCY_REGISTER_PATH)), "utf8"),
    );
  } catch (error) {
    throw new DiscrepancyRegisterUnreadable(error instanceof Error ? error.message : String(error));
  }
}
