import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRelationGraphSourceSet } from "../src/graph/loader.ts";
import { loadCodingWorkflowDocs } from "../src/lint/coding-rules.ts";
import { loadGateIdFormatInput } from "../src/lint/gate-id-format.ts";
import { signalForPath } from "../src/lint/verification-profile-signals.ts";
import { dualRootDirs } from "../src/shared/dual-root-docs.ts";
import {
  type LogicalRoot,
  listLogicalRootFiles,
  logicalRootDirs,
  singleLogicalRoot,
  toLogicalPath,
} from "../src/shared/logical-roots.ts";
import { removeTestTree } from "./support/temp-tree.ts";

/** 再編の変換がこの file の文字列を書き換えても、論理名 (導入先の配置) を表せるようにする。 */
const logical = (path: string): string => path.replace(/^(?:dev|product\/parts)\//, "");
const TESTS = logical("tests") as LogicalRoot;
const SCRIPTS = logical("scripts") as LogicalRoot;
const SKILLS = logical("skills") as LogicalRoot;
const ROOTS = [TESTS, SCRIPTS, SKILLS] as const;
const MOVED: Readonly<Record<string, string>> = {
  [TESTS]: `dev/${TESTS}`,
  [SCRIPTS]: `dev/${SCRIPTS}`,
  [SKILLS]: `product/parts/${SKILLS}`,
};
const PROCESS = logical("dev/docs/process");
const GOVERNANCE = logical("docs/governance");

/**
 * 再編の変換が src の文字列を新配置へ書き換えた状態を再現する。on の間だけ、工程文書と governance の
 * 読み手が渡す旧配置の dir を、新配置の名前にして本来の関数へ渡す (CANDIDATE-U-LOGPATH-009)。
 */
const conversion = vi.hoisted(() => ({ on: false, rewritten: 0 }));
vi.mock("../src/shared/dual-root-docs.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/shared/dual-root-docs.ts")>();
  const converted = (rel: string): string => {
    if (!conversion.on || !/^docs\/(?:process|governance)$/.test(rel)) return rel;
    conversion.rewritten += 1;
    return `dev/${rel}`;
  };
  return {
    ...actual,
    dualRootDirs: (rel: string) => actual.dualRootDirs(converted(rel)),
    listDualRootFiles: (repoRoot: string, rel: string, ext: RegExp) =>
      actual.listDualRootFiles(repoRoot, converted(rel), ext),
  };
});

const created: string[] = [];
afterEach(() => {
  conversion.on = false;
  for (const root of created.splice(0)) removeTestTree(root);
});

type Files = Readonly<Record<string, string>>;

function write(root: string, files: Files): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text, "utf8");
  }
}

function repo(kind: "harness" | "consumer", files: Files = {}): string {
  const root = mkdtempSync(join(tmpdir(), "ut-logical-roots-"));
  created.push(root);
  const pkg = kind === "harness" ? { utTdd: { artifactProfile: "source" } } : {};
  write(root, { "package.json": JSON.stringify(pkg), ...files });
  return root;
}

const oldFiles: Files = Object.fromEntries(ROOTS.map((r) => [`${r}/a.ts`, "a\n"]));
const newFiles: Files = Object.fromEntries(ROOTS.map((r) => [`${MOVED[r]}/a.ts`, "a\n"]));
const strayFiles: Files = {
  [`${MOVED[TESTS]}/stray.ts`]: "stray\n",
  [`${MOVED[SCRIPTS]}/stray.ts`]: "stray\n",
};
const hOld = () => repo("harness", oldFiles);
const hNew = () => repo("harness", newFiles);
const hBoth = () => repo("harness", { ...oldFiles, ...newFiles });
const hEmpty = () => repo("harness");
const consumer = () => repo("consumer", oldFiles);
const consumerStray = () => repo("consumer", { ...oldFiles, ...strayFiles });

describe("logical roots (Issue #2868)", () => {
  it("CANDIDATE-U-LOGPATH-001: 旧配置と導入先は論理名、移動後の本体は移動先を返す", () => {
    for (const root of ROOTS) {
      expect(logicalRootDirs(hOld(), root)).toEqual([root]);
      expect(logicalRootDirs(consumer(), root)).toEqual([root]);
      expect(logicalRootDirs(hNew(), root)).toEqual([MOVED[root]]);
    }
  });

  it("CANDIDATE-U-LOGPATH-002: 導入先に偶然ある dev/ の下は混ぜない", () => {
    const root = consumerStray();
    for (const dir of [TESTS, SCRIPTS]) {
      expect(logicalRootDirs(root, dir)).toEqual([dir]);
      expect(listLogicalRootFiles(root, dir, /\.ts$/)).toEqual([`${dir}/a.ts`]);
    }
  });

  it("CANDIDATE-U-LOGPATH-003: 本体は旧・新の和集合を実際の path の昇順で返す", () => {
    for (const dir of ROOTS) {
      const root = repo("harness", { [`${dir}/z.ts`]: "z\n", [`${MOVED[dir]}/b.ts`]: "b\n" });
      expect(logicalRootDirs(root, dir)).toEqual([dir, MOVED[dir]]);
      expect(listLogicalRootFiles(root, dir, /\.ts$/)).toEqual(
        [`${dir}/z.ts`, `${MOVED[dir]}/b.ts`].sort(),
      );
    }
  });

  it("CANDIDATE-U-LOGPATH-004: 同じ論理名が両配置にあれば、内容によらず失敗する", () => {
    for (const dir of ROOTS) {
      for (const moved of ["a\n", "different\n"]) {
        const root = repo("harness", { [`${dir}/a.ts`]: "a\n", [`${MOVED[dir]}/a.ts`]: moved });
        expect(() => listLogicalRootFiles(root, dir, /\.ts$/)).toThrow(/^logical_root_duplicate/);
      }
    }
  });

  it("CANDIDATE-U-LOGPATH-005: 本体の 0 件は失敗し、導入先の 0 件は空の配列にする", () => {
    for (const dir of ROOTS) {
      const missing = hEmpty();
      expect(() => logicalRootDirs(missing, dir)).toThrow(/^logical_root_missing/);
      expect(() => listLogicalRootFiles(missing, dir, /\.ts$/)).toThrow(/^logical_root_missing/);
      const noMatch = repo("harness", { [`${MOVED[dir]}/a.md`]: "a\n" });
      expect(() => listLogicalRootFiles(noMatch, dir, /\.ts$/)).toThrow(/^logical_root_empty/);
      expect(listLogicalRootFiles(repo("consumer"), dir, /\.ts$/)).toEqual([]);
      const consumerNoMatch = repo("consumer", { [`${dir}/a.md`]: "a\n" });
      expect(listLogicalRootFiles(consumerNoMatch, dir, /\.ts$/)).toEqual([]);
    }
  });

  it("CANDIDATE-U-LOGPATH-005: root が directory でない読み取り失敗は空にしない", () => {
    const root = repo("consumer", { [TESTS]: "not a directory\n" });
    expect(() => listLogicalRootFiles(root, TESTS, /\.ts$/)).toThrow(/ENOTDIR/);
  });

  it("CANDIDATE-U-LOGPATH-006: 書き込み先は実在する 1 つに決め、両方にあれば失敗する", () => {
    for (const dir of ROOTS) {
      expect(singleLogicalRoot(hOld(), dir)).toBe(dir);
      expect(singleLogicalRoot(hNew(), dir)).toBe(MOVED[dir]);
      expect(() => singleLogicalRoot(hBoth(), dir)).toThrow(/^logical_root_ambiguous/);
      expect(() => singleLogicalRoot(hEmpty(), dir)).toThrow(/^logical_root_missing/);
      expect(singleLogicalRoot(consumerStray(), dir)).toBe(dir);
    }
  });

  it("CANDIDATE-U-LOGPATH-007: 移動先の root の下だけを本体で論理名に戻す", () => {
    const untouched = [
      "dev/other/x.ts",
      `dev/${TESTS}uite/x.ts`,
      `${TESTS}/x.ts`,
      `${SCRIPTS}/x.ts`,
      `${SKILLS}/x.md`,
    ];
    for (const dir of ROOTS) {
      const moved = `${MOVED[dir]}/nested/x.ts`;
      expect(toLogicalPath(moved, true)).toBe(`${dir}/nested/x.ts`);
      expect(toLogicalPath(toLogicalPath(moved, true), true)).toBe(`${dir}/nested/x.ts`);
      expect(toLogicalPath(`${MOVED[dir]}`, true)).toBe(dir);
      expect(toLogicalPath(moved, false)).toBe(moved);
    }
    for (const path of untouched) {
      expect(toLogicalPath(path, true)).toBe(path);
      expect(toLogicalPath(path, false)).toBe(path);
    }
  });

  it("CANDIDATE-U-LOGPATH-007: 移動表に無い dev/ の下を、移動前の path として分類しない", () => {
    for (const path of ["dev/src/a.ts", "dev/src/web/a.tsx", `dev/.github/a.yml`]) {
      expect(signalForPath(path), path).toEqual([]);
    }
    expect(signalForPath("src/a.ts")).toEqual(["source_change"]);
    expect(signalForPath(`dev/${TESTS}/a.test.ts`)).toEqual(["source_change"]);
  });

  it("CANDIDATE-U-LOGPATH-008: dualRootDirs は旧の形でも新の形でも同じ組を返す", () => {
    const expected = [PROCESS, `dev/${PROCESS}`];
    expect(dualRootDirs(PROCESS)).toEqual(expected);
    expect(dualRootDirs(`dev/${PROCESS}`)).toEqual(expected);
    expect(dualRootDirs(`dev/${PROCESS}/`)).toEqual([`${PROCESS}/`, `dev/${PROCESS}/`]);
  });

  it("CANDIDATE-U-LOGPATH-009: 書き換わった dir を渡す読み手が、旧配置と新配置で同じ件数を読む", () => {
    const docs = [
      `${GOVERNANCE}/gate-design.md`,
      `${GOVERNANCE}/coding-rules.md`,
      `${PROCESS}/gates.md`,
      `${PROCESS}/forward/L00-L06-design-phase.md`,
      `${PROCESS}/modes/add-feature.md`,
      `${PROCESS}/modes/README.md`,
    ];
    // relation graph は本体で tests・skills・scripts の root を必須にするので置いておく。
    const surface: Files = {
      [`${TESTS}/a.test.ts`]: "a\n",
      [`${SKILLS}/a.md`]: "# skill\n",
      [`${SCRIPTS}/ut-tdd`]: "#!/bin/sh\n",
    };
    const fixture = (prefix: string): string =>
      repo("harness", {
        ...surface,
        ...Object.fromEntries(docs.map((path) => [`${prefix}${path}`, "# doc\n"])),
      });
    const counts = (root: string) => ({
      gateIdFormat: loadGateIdFormatInput(root).markdownDocs.length,
      codingRules: loadCodingWorkflowDocs(root).filter((doc) => doc.exists).length,
      relationGraph: (loadRelationGraphSourceSet(root).designDocs ?? []).filter((doc) =>
        doc.path.includes(`${PROCESS}/`),
      ).length,
    });

    conversion.on = true;
    const before = counts(fixture(""));
    const after = counts(fixture("dev/"));

    expect(conversion.rewritten).toBeGreaterThan(0);
    expect(before).toEqual({ gateIdFormat: 2, codingRules: 4, relationGraph: 4 });
    expect(after).toEqual(before);
  });
});
