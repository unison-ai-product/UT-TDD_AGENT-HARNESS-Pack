import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type GateAssetPath, readGateAssetText } from "../src/lint/gate-confirm.ts";
import { canLoadRightLungDocGovernanceInput } from "../src/lint/right-lung-doc-governance.ts";
import { loadCompiledRightArmRegistry } from "../src/vmodel-contract/adapters/yaml-contract-loader.ts";
import { removeTestTree } from "./support/temp-tree.ts";

// 配布名は導入先との約束なので、再編の変換に掛からない形で組む (gate-asset-override-placement.md §4)。
const DOCS = "docs";
const CONTRACT = `${DOCS}/process/vmodel-contract.yaml`;
const ASSETS = [
  `${DOCS}/governance/gate-design.md`,
  `${DOCS}/process/gates.md`,
  CONTRACT,
] as GateAssetPath[];
const moved = (path: string): string => `dev/${path}`;
const AMBIGUOUS = /^dual_root_file_ambiguous/;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    const link = join(root, "node_modules");
    // junction の先 (実 repo の node_modules) を消さないよう、link だけを先に外す。
    if (existsSync(link)) process.platform === "win32" ? rmdirSync(link) : unlinkSync(link);
    removeTestTree(root);
  }
});

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}

function tempRepo(profile: "source" | "consumer"): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-gate-override-"));
  roots.push(root);
  if (profile === "source")
    put(root, "package.json", JSON.stringify({ utTdd: { artifactProfile: "source" } }));
  return root;
}

/** `src/` と `package.json` を写し、gate asset を移動先だけに置いた「移動後の code」。 */
function movedCode(): string {
  const root = tempRepo("consumer");
  for (const path of ["src", "package.json"]) cpSync(path, join(root, path), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"), "junction");
  for (const path of ASSETS) put(root, moved(path), `source:${path}`);
  return root;
}

const READ_ALL = `
import { readGateAssetText } from "./src/lint/gate-confirm.ts";
const [root, ...paths] = process.argv.slice(1);
console.log(JSON.stringify(paths.map((path) => readGateAssetText(root, path))));
`;

function runMoved(code: string, repoRoot: string) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", READ_ALL, repoRoot, ...ASSETS], {
    cwd: code,
    encoding: "utf8",
    windowsHide: true,
  });
}

function readMoved(code: string, repoRoot: string): string[] {
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", READ_ALL, repoRoot, ...ASSETS], {
      cwd: code,
      encoding: "utf8",
      windowsHide: true,
    }),
  ) as string[];
}

/**
 * compile が通る最小の contract (JSON は YAML として読める)。governance の文書も置く。
 * schema_version は compiler が受け付ける値に限られるので、どの contract を読んだかは marker で見分ける。
 */
function contractSource(root: string, marker: string): string {
  const layers = Array.from({ length: 15 }, (_, n) => {
    const layer = { layer: `L${n}`, gate: n === 0 ? "G0.5" : `G${n}`, pair_layers: ["L1"] };
    if (n < 8) return layer;
    const governance = `${DOCS}/fixture/L${n}.md`;
    put(root, governance, `# L${n}\n`);
    return {
      ...layer,
      required_artifacts: ["artifact"],
      evidence_families: ["family"],
      approval_role: "QA/TL",
      verification_issue: `https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/${1500 + n}`,
      governance_artifact: governance,
      case_id_prefix: "IT-",
      evidence_manifest: `.ut-tdd/evidence/${marker}/g${n}.json`,
    };
  });
  const exceptions = ["L11", "L13"].map((layer) => ({
    layer,
    reason: "fixture",
    allowed_pair_layers: ["L1"],
  }));
  return JSON.stringify({
    schema_version: "ut-tdd.vmodel-contract/v1",
    forward_workflow: { pair_reciprocity_exception_contracts: exceptions },
    layers,
  });
}

describe("gate asset override placement (#2868)", () => {
  it.each(ASSETS)("CANDIDATE-U-GAOVR-001: 本体は旧・新のうち実在する 1 か所を読む (%s)", (path) => {
    for (const place of [path, moved(path)]) {
      const root = tempRepo("source");
      put(root, place, `marker:${place}`);
      expect(readGateAssetText(root, path)).toBe(`marker:${place}`);
    }
  });

  it.each(ASSETS)("CANDIDATE-U-GAOVR-002: 本体の両方にあれば内容が同じでも止める (%s)", (path) => {
    for (const other of ["same", "different"]) {
      const root = tempRepo("source");
      put(root, path, "same");
      put(root, moved(path), other);
      expect(() => readGateAssetText(root, path)).toThrow(AMBIGUOUS);
    }
  });

  it("CANDIDATE-U-GAOVR-003: 移動後の code でも、導入先が配布名に置いた上書きを読む", () => {
    const consumer = tempRepo("consumer");
    for (const path of ASSETS) {
      put(consumer, path, `override:${path}`);
      put(consumer, moved(path), `decoy:${path}`);
    }
    expect(readMoved(movedCode(), consumer)).toEqual(ASSETS.map((path) => `override:${path}`));
  });

  it("CANDIDATE-U-GAOVR-004: 上書きが無ければ、移動後の code が属する repo の source を読む", () => {
    const code = movedCode();
    const empty = tempRepo("consumer");
    const decoy = tempRepo("consumer");
    for (const path of ASSETS) put(decoy, moved(path), `decoy:${path}`);
    for (const consumer of [empty, decoy])
      expect(readMoved(code, consumer)).toEqual(ASSETS.map((path) => `source:${path}`));
  });

  it("CANDIDATE-U-GAOVR-005: code が属する repo の両方にあれば止める", () => {
    const code = movedCode();
    for (const path of ASSETS) put(code, path, `source:${path}`);
    const result = runMoved(code, tempRepo("consumer"));
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("dual_root_file_ambiguous");
  });

  it("CANDIDATE-U-GAOVR-006: contract だけを読む経路も同じ配置を選ぶ", () => {
    const source = tempRepo("source");
    put(source, moved(CONTRACT), contractSource(source, "fixture-moved"));
    expect(canLoadRightLungDocGovernanceInput(source)).toBe(true);
    expect(
      loadCompiledRightArmRegistry(source).obligations.map((entry) => entry.evidenceManifest),
    ).toEqual(Array.from({ length: 7 }, (_, n) => `.ut-tdd/evidence/fixture-moved/g${n + 8}.json`));

    put(source, CONTRACT, contractSource(source, "fixture-moved"));
    expect(() => canLoadRightLungDocGovernanceInput(source)).toThrow(AMBIGUOUS);
    expect(() => loadCompiledRightArmRegistry(source)).toThrow(AMBIGUOUS);

    const consumer = tempRepo("consumer");
    put(consumer, moved(CONTRACT), contractSource(consumer, "fixture-decoy"));
    expect(canLoadRightLungDocGovernanceInput(consumer)).toBe(false);
    expect(() => loadCompiledRightArmRegistry(consumer)).toThrow(/ENOENT/);
  });
});
