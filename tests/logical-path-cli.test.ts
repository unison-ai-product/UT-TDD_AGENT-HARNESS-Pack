import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { buildRepoCatalog } from "../src/cli/roadmap.ts";
import { loadDocIndex } from "../src/context/doc-router.ts";
import { planRegenerate } from "../src/derive/regenerate.ts";
import {
  buildRegenerateInput,
  loadRegistry,
  REGISTRY_PATH,
} from "../src/derive/regenerate-io.ts";
import { ROADMAP_RELATIVE_PATH } from "../src/roadmap/schema.ts";
import { resolveLogicalRootDoc } from "../src/shared/dual-root-docs.ts";
import { singleLogicalRoot } from "../src/shared/logical-roots.ts";
import { scaffoldSkill } from "../src/skill-engine/scaffold.ts";
import { removeTestTree } from "./support/temp-tree.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root);
});
function put(root: string, path: string, text: string) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}
function fixture(source: boolean) {
  const root = mkdtempSync(join(tmpdir(), "logpath-cli-"));
  roots.push(root);
  put(root, "package.json", JSON.stringify(source ? { utTdd: { artifactProfile: "source" } } : {}));
  return root;
}
function runCli(root: string, args: string[]) {
  return spawnSync(process.execPath, [resolve("src/cli.ts"), ...args], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
}
const paths = [
  ROADMAP_RELATIVE_PATH,
  "docs/governance/candidates/ut-tdd-concept-v4-acceptance.md",
  "docs/governance/github-repository-policy.yaml",
  "docs/governance/topic.md",
  REGISTRY_PATH,
];
const registry = JSON.stringify({
  entries: [
    {
      id: "registry-index",
      output: "index.md",
      sources: [REGISTRY_PATH],
      generator: "registry-index@1",
      format: "markdown",
    },
  ],
});
it("CANDIDATE-U-LOGPATH-041: 同じ内容でも二重配置を拒否", () => {
  const root = fixture(true);
  for (const path of paths) {
    put(root, path, registry);
    put(root, "dev/" + path, registry);
    expect(() => loadDocIndex(root, path)).toThrow(/dual_root_file_ambiguous/);
  }
  expect(() => loadRegistry(root)).toThrow(/dual_root_file_ambiguous/);
});
it("CANDIDATE-U-LOGPATH-040/041: roadmap catalog は移動台帳を拾い二重配置を拒否", () => {
  const root = fixture(true);
  const ledger = "docs/governance/candidates/ut-tdd-concept-v4-acceptance.md";
  put(root, "dev/" + ledger, "| UTV4-AC-001 | sample |\n");
  expect(buildRepoCatalog(root, []).oracleIds.has("UTV4-AC-001")).toBe(true);
  put(root, ledger, "| UTV4-AC-001 | sample |\n");
  expect(() => buildRepoCatalog(root, [])).toThrow(/dual_root_file_ambiguous/);
});
it("CANDIDATE-U-LOGPATH-042: 本体の空のscriptsは拒否し導入先のdevは読まない", () => {
  const source = fixture(true);
  mkdirSync(join(source, "scripts"));
  expect(() => buildRegenerateInput(source, [])).toThrow(/logical_root_empty/);
  const consumer = fixture(false);
  put(consumer, "scripts/a.ts", "old");
  put(consumer, "dev/scripts/b.ts", "other");
  expect(buildRegenerateInput(consumer, []).commandSurface.scripts).toEqual([
    { path: "scripts/a.ts", text: "old" },
  ]);
});
it("CANDIDATE-U-LOGPATH-043: 登録簿から作る一覧のバイト列を維持", () => {
  const outputs: Buffer[] = [];
  for (const [source, prefix] of [
    [true, ""],
    [true, "dev/"],
    [false, ""],
  ] as const) {
    const root = fixture(source);
    for (const path of paths) {
      put(root, prefix + path, registry);
      expect(loadDocIndex(root, path)?.path).toBe(path);
    }
    const script = prefix + "scripts/tool.ts";
    put(root, script, "code");
    const input = buildRegenerateInput(root, []);
    expect(input.commandSurface.scripts).toEqual([{ path: script, text: "code" }]);
    expect(input.registry).toEqual(JSON.parse(registry).entries);
    const text = input.read(REGISTRY_PATH);
    expect(text).toBe(registry);
    const plan = planRegenerate(input);
    expect(plan.entries[0]?.expected).toContain("registry-index@1");
    outputs.push(Buffer.from(plan.entries[0]?.expected ?? ""));
  }
  expect(outputs[1]).toEqual(outputs[0]);
  expect(outputs[2]).toEqual(outputs[0]);
});

it.each([
  "old",
  "moved",
  "duplicate",
  "consumer",
])("CANDIDATE-U-LOGPATH-044: skill new %s", (mode) => {
  const root = fixture(mode !== "consumer");
  for (const dir of ["skills", "product/parts/skills"]) {
    if ((dir === "skills" && mode === "moved") || (dir !== "skills" && mode === "old")) continue;
    mkdirSync(join(root, dir), { recursive: true });
  }
  const result = runCli(root, [
    "skill",
    "new",
    "--name",
    "writing-style",
    "--category",
    "domain",
    "--domain-tags",
    "style",
    "--description",
    "style",
    "--json",
  ]);
  if (mode === "duplicate") {
    expect(result.stderr).toContain("logical_root_ambiguous");
    expect(result.status).not.toBe(0);
  } else expect(result.status).toBe(0);
  expect(existsSync(join(root, "skills/writing-style.md"))).toBe(
    mode === "old" || mode === "consumer",
  );
  expect(existsSync(join(root, "product/parts/skills/writing-style.md"))).toBe(mode === "moved");
});
it.each([
  "moved",
  "duplicate",
  "consumer",
])("CANDIDATE-U-LOGPATH-041: github policy diff %s", (mode) => {
  const root = fixture(mode !== "consumer");
  const path = "docs/governance/github-repository-policy.yaml";
  const policy = readFileSync(resolveLogicalRootDoc(process.cwd(), path), "utf8");
  put(root, "dev/" + path, mode === "consumer" ? "invalid" : policy);
  if (mode !== "moved") put(root, path, policy);
  put(root, "observed.json", "[]");
  const result = runCli(root, ["github", "policy", "diff", "--observed-file", "observed.json"]);
  expect(result.status).toBe(1);
  if (mode === "duplicate") expect(result.stderr).toContain("dual_root_file_ambiguous");
  else expect(result.stdout).toContain("DRIFT");
});
it.each([
  "old",
  "moved",
  "duplicate",
  "consumer",
])("CANDIDATE-U-LOGPATH-040/041: roadmap check offline %s", (mode) => {
  const root = fixture(mode !== "consumer");
  const roadmap = readFileSync(resolveLogicalRootDoc(process.cwd(), ROADMAP_RELATIVE_PATH), "utf8");
  // 正本が使う検査 ID をすべて宣言する。正しい配置の正本と台帳の両方を読んだときだけ違反が 0 件になる。
  const ids = [...roadmap.matchAll(/"id": "((?:AT-|UTV4-AC-)[A-Z0-9-]+)"/g)].map((m) => m[1]);
  expect(ids.length).toBeGreaterThan(0);
  const declared = ids.map((id) => `| ${id} | sample |\n`).join("");
  const ledger = "docs/governance/candidates/ut-tdd-concept-v4-acceptance.md";
  const placed = mode === "moved" || mode === "duplicate" ? "dev/" : "";
  put(root, placed + ROADMAP_RELATIVE_PATH, roadmap);
  put(root, placed + ledger, declared);
  if (mode === "duplicate") put(root, ROADMAP_RELATIVE_PATH, roadmap);
  if (mode === "consumer") {
    // 導入先の dev/ は読まない。読めば RM-SHAPE か RM-COND-UNKNOWN-ORACLE の違反 (終了符号 1) になる。
    put(root, `dev/${ROADMAP_RELATIVE_PATH}`, "invalid");
    put(root, `dev/${ledger}`, "invalid");
  }
  const result = runCli(root, ["roadmap", "check", "--offline", "--json"]);
  const exitCode = mode === "duplicate" ? 3 : 4;
  expect(JSON.parse(result.stdout)).toEqual({ exitCode, violations: [] });
  expect(result.status).toBe(exitCode);
});
it("CANDIDATE-U-LOGPATH-044: skill の作成先を一意に決め、重複時は書き込まない", () => {
  for (const [source, dir] of [
    [true, "skills"],
    [true, "product/parts/skills"],
    [false, "skills"],
  ] as const) {
    const root = fixture(source);
    mkdirSync(join(root, dir), { recursive: true });
    const run = () =>
      scaffoldSkill(
        {
          name: "Writing Style",
          category: "domain",
          domainTags: ["style"],
          description: "writing style guidance",
        },
        { productSkillRoot: singleLogicalRoot(root, "skills") },
      );
    expect(run().path).toBe(dir + "/writing-style.md");
    if (source) {
      mkdirSync(join(root, dir === "skills" ? "product/parts/skills" : "skills"), {
        recursive: true,
      });
      expect(run).toThrow(/logical_root_ambiguous/);
      expect(existsSync(join(root, dir, "writing-style.md"))).toBe(false);
    }
  }
});
