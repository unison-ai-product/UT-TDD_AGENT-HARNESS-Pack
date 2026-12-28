import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildNodeGeneration, verifyNodeGeneration } from "../src/runtime/node-bootstrap.ts";
import {
  type GenerationInputName,
  selectGenerationInput,
} from "../src/runtime/node-generation-inputs.ts";

type Placement = "old" | "new";
type Layout = Readonly<Record<GenerationInputName, Placement>>;

/** 再編の変換がこの file の文字列を書き換えても、旧配置と新配置の両方を表せるようにする。 */
const placements = (path: string): Readonly<Record<Placement, string>> => {
  const old = path.replace(/^dev\//, "");
  return { old, new: `dev/${old}` };
};
const PATHS: Readonly<Record<GenerationInputName, Readonly<Record<Placement, string>>>> = {
  provenance: placements("dev/docs/governance/node-toolchain-provenance.json"),
  builder: placements("dev/scripts/build-node.mjs"),
};
const NAMES = ["provenance", "builder"] as const;
const OLD: Layout = { provenance: "old", builder: "old" };
const NEW: Layout = { provenance: "new", builder: "new" };
const MIXED: Layout = { provenance: "old", builder: "new" };
const LAYOUTS = [
  ["旧配置", OLD],
  ["新配置", NEW],
  ["builder だけ新配置", MIXED],
] as const;
const FIXTURE_TIMEOUT_MS = 120_000;

/** 自分の実体の path を repo 相対で出力 file に書く、小さな fixture builder。 */
const FIXTURE_BUILDER = `import { realpathSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
const [outfile, metafile] = process.argv.slice(2);
const self = relative(realpathSync.native("."), realpathSync.native(fileURLToPath(import.meta.url))).replaceAll("\\\\", "/");
writeFileSync(outfile, self);
writeFileSync(metafile, JSON.stringify({ inputs: { "src/cli.ts": {} } }));
`;

const provenanceText = (): string => {
  const actual = Object.values(PATHS.provenance).find((path) => existsSync(path));
  if (!actual) throw new Error("node-toolchain-provenance.json がどちらの配置にも無い");
  return readFileSync(actual, "utf8");
};
const contentOf = (name: GenerationInputName): string =>
  name === "builder" ? FIXTURE_BUILDER : provenanceText();
const sha256 = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

const roots: string[] = [];
function restoreWritable(target: string): void {
  if (statSync(target).isDirectory()) {
    chmodSync(target, 0o755);
    for (const entry of readdirSync(target)) restoreWritable(join(target, entry));
  } else chmodSync(target, 0o644);
}
afterEach(() => {
  for (const root of roots.splice(0)) {
    // 作成した generation は読み取り専用なので、消す前に書き込み権を戻す。
    if (existsSync(join(root, "dist"))) restoreWritable(join(root, "dist"));
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, FIXTURE_TIMEOUT_MS);

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text, "utf8");
}
function placedRoot(layout: Layout): string {
  const root = mkdtempSync(join(tmpdir(), "ut-tdd-generation-inputs-"));
  roots.push(root);
  for (const name of NAMES) write(root, PATHS[name][layout[name]], contentOf(name));
  return root;
}
function git(root: string, ...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}
function commitAll(root: string): string {
  git(root, "add", "-A");
  git(
    root,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  return git(root, "rev-parse", "HEAD");
}
function generationRepo(layout: Layout): { root: string; candidate: string } {
  const root = placedRoot(layout);
  git(root, "init", "-q");
  git(root, "config", "core.autocrlf", "false");
  write(root, ".gitignore", "dist/\n");
  write(root, "package.json", '{"name":"fixture","version":"1.0.0"}\n');
  write(root, "package-lock.json", "{}\n");
  write(root, "tsconfig.node.json", "{}\n");
  write(root, "src/cli.ts", "export {};\n");
  return { root, candidate: commitAll(root) };
}
/** compile を数える fake を注入して generation を作る。 */
function fakeBuild(root: string, candidate: string, calls: string[] = []) {
  return buildNodeGeneration({
    repoRoot: root,
    candidateRevision: candidate,
    compile: async (outfile) => {
      calls.push(outfile);
      writeFileSync(outfile, "export default 1;\n", "utf8");
      return { inputs: { "src/cli.ts": {} } };
    },
  });
}

describe("Node generation の入力の配置", () => {
  it.each(LAYOUTS)("CANDIDATE-U-NGINP-001 %s で実在する path を選ぶ", (_label, layout) => {
    const root = placedRoot(layout);
    for (const name of NAMES)
      expect(selectGenerationInput(root, name)).toEqual({
        ok: true,
        path: PATHS[name][layout[name]],
      });
  });

  it.each(NAMES)("CANDIDATE-U-NGINP-002 %s が両方にある・どちらにも無いとき選ばない", (name) => {
    const root = placedRoot(OLD);
    write(root, PATHS[name].new, contentOf(name));
    expect(selectGenerationInput(root, name)).toEqual({ ok: false, reason: "ambiguous" });
    write(root, PATHS[name].new, `${contentOf(name)}\n`);
    expect(selectGenerationInput(root, name)).toEqual({ ok: false, reason: "ambiguous" });
    rmSync(join(root, PATHS[name].old));
    rmSync(join(root, PATHS[name].new));
    expect(selectGenerationInput(root, name)).toEqual({ ok: false, reason: "missing" });
  });

  it.each(LAYOUTS)(
    "CANDIDATE-U-NGINP-003 %s で作成と再検査が同じ配置を使う",
    async (_label, layout) => {
      const { root, candidate } = generationRepo(layout);
      const built = await fakeBuild(root, candidate);
      const verified = verifyNodeGeneration(root, built.generationPath, candidate);
      const builder = PATHS.builder[layout.builder];
      const provenance = PATHS.provenance[layout.provenance];
      for (const { receipt } of [built, verified]) {
        expect(receipt.builder.path).toBe(builder);
        expect(receipt.builder.sha256).toBe(sha256(join(root, builder)));
        expect(receipt.toolchain_provenance_sha256).toBe(sha256(join(root, provenance)));
        expect(receipt.tsconfig_node.path).toBe("tsconfig.node.json");
      }
    },
    FIXTURE_TIMEOUT_MS,
  );

  it.each(NAMES)(
    "CANDIDATE-U-NGINP-004 %s を一意に選べないとき作成を始めない",
    async (name) => {
      for (const reason of ["ambiguous", "missing"] as const) {
        const { root } = generationRepo(OLD);
        if (reason === "ambiguous") write(root, PATHS[name].new, contentOf(name));
        else rmSync(join(root, PATHS[name].old));
        const calls: string[] = [];
        await expect(fakeBuild(root, commitAll(root), calls)).rejects.toMatchObject({
          code: `node-bootstrap-${name}-${reason}`,
        });
        expect(calls).toEqual([]);
        expect(existsSync(join(root, "dist"))).toBe(false);
      }
    },
    FIXTURE_TIMEOUT_MS,
  );

  it.each(NAMES)(
    "CANDIDATE-U-NGINP-005 作成後に %s の配置が崩れたら再検査で拒否する",
    async (name) => {
      const { root, candidate } = generationRepo(OLD);
      const { generationPath } = await fakeBuild(root, candidate);
      const verify = () => verifyNodeGeneration(root, generationPath, candidate);
      const old = join(root, PATHS[name].old);
      const moved = join(root, PATHS[name].new);
      const codeIs = (code: string) => expect.objectContaining({ code });

      write(root, PATHS[name].new, contentOf(name));
      expect(verify).toThrow(codeIs(`node-bootstrap-${name}-ambiguous`));
      rmSync(moved);
      expect(verify).not.toThrow();
      if (name === "builder") {
        renameSync(old, moved);
        expect(verify).toThrow(codeIs("node-bootstrap-builder-path-mismatch"));
        rmSync(moved);
      } else rmSync(old);
      expect(verify).toThrow(codeIs(`node-bootstrap-${name}-missing`));
    },
    FIXTURE_TIMEOUT_MS,
  );

  it.each([
    ["旧配置", OLD],
    ["新配置", NEW],
  ] as const)(
    "CANDIDATE-U-NGINP-006 %s で選んだ builder を実際に起動する",
    async (_label, layout) => {
      const { root, candidate } = generationRepo(layout);
      const built = await buildNodeGeneration({ repoRoot: root, candidateRevision: candidate });
      const expected = PATHS.builder[layout.builder];
      expect(readFileSync(built.compiledCliPath, "utf8")).toBe(expected);
      expect(built.receipt.builder.path).toBe(expected);
      const verified = verifyNodeGeneration(root, built.generationPath, candidate);
      expect(verified.receipt.builder.path).toBe(expected);
    },
    FIXTURE_TIMEOUT_MS,
  );
});
