import * as designProtection from "../../src/github/design-protection.ts";
import type { GitCommandPort } from "../../src/github/git-diff.ts";
import type {
  CheckResult,
  RestructureCodemodPort,
  RestructureMovePin,
} from "./design-protection-restructure-fixture.ts";

export interface GateApi {
  checkDesignProtection(input: {
    baseRef: string;
    headRef: string;
    git: GitCommandPort;
    paths?: { implementation: readonly string[]; protected: readonly string[] };
    pin?: RestructureMovePin | null;
    codemod?: RestructureCodemodPort;
  }): CheckResult;
}

export async function loadGate(): Promise<GateApi> {
  return designProtection as unknown as GateApi;
}
