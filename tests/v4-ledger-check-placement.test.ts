import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { candidatesForLine } from "../src/restructure/reference-candidates.ts";
import { removeTestTree } from "./support/temp-tree.ts";
import {
  checkScriptSource,
  gitIn,
  LEDGER,
  ledgerRow,
  NEW_DIR,
  OLD_DIR,
  placeLedgerCheck,
  rewriteDefaults,
  routeArgs,
  runLedgerCheck,
} from "./support/v4-ledger-check-fixture.ts";

/**
 * 決定台帳の検査 script の基点 (#2868)。契約: harness-policy-guard.md §12。
 * oracle: CANDIDATE-U-HPG-056 (3 経路 × 2 配置)、CANDIDATE-U-HPG-057 (二重参照と root 無し)。
 */
const temps: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ut-ledger-check-"));
  temps.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of temps.splice(0)) removeTestTree(dir);
});

/** repo の dir 名が `dev` でも、名前から root を決めないことを同時に確かめる。 */
function repoNamedDev(): string {
  const root = join(tempDir(), "dev");
  mkdirSync(root);
  gitIn(root, "init", "-q");
  return root;
}

const PLACEMENTS = [
  ["旧配置", OLD_DIR, checkScriptSource],
  ["新配置 (既定 path の書き換えなし)", NEW_DIR, checkScriptSource],
  ["新配置 (既定 path を変換器が書き換え)", NEW_DIR, () => rewriteDefaults(checkScriptSource())],
] as const;

describe("3 経路 × 2 配置で同じ結果になる (CANDIDATE-U-HPG-056)", () => {
  it.each(
    PLACEMENTS,
  )("%s: 引数なし・相対・絶対がどれも成功し、出力が同じ", (_name, dir, script) => {
    const root = repoNamedDev();
    placeLedgerCheck({ root, dir, script: script() });
    for (const cwd of [root, tmpdir()])
      for (const [route, args] of Object.entries(routeArgs(root, dir))) {
        const run = runLedgerCheck({ root, dir, args, cwd });
        expect(run, `${route} cwd=${cwd}`).toMatchObject({ status: 0 });
        expect(run.output).toContain('"decisions":1,');
        expect(run.output).toContain('"requirements":1,');
      }
  });

  it(".git が file の worktree でも、同じ root に決まる", () => {
    const main = repoNamedDev();
    placeLedgerCheck({ root: main, dir: NEW_DIR });
    gitIn(main, "add", ".");
    gitIn(main, "commit", "-q", "-m", "base");
    const root = join(tempDir(), "linked");
    gitIn(main, "worktree", "add", "-q", "--detach", root);
    for (const args of Object.values(routeArgs(root, NEW_DIR)))
      expect(runLedgerCheck({ root, dir: NEW_DIR, args })).toMatchObject({ status: 0 });
  });

  it.each(PLACEMENTS)("%s: 台帳の誤りは、どの経路でも同じ失敗になる", (_name, dir, script) => {
    const root = repoNamedDev();
    const ledger = JSON.stringify([
      ledgerRow("V4D-001", [], {
        maps_to: ["UTV4-BR-001"],
        out_of_scope_reason: undefined,
        date: "x",
      }),
    ]);
    placeLedgerCheck({ root, dir, script: script(), ledger });
    const runs = Object.values(routeArgs(root, dir)).map((args) =>
      runLedgerCheck({ root, dir, args }),
    );
    expect(runs[0]?.status).toBe(1);
    expect(runs[0]?.output).toContain("V4D-001: date が YYYY-MM-DD でない");
    for (const run of runs) expect(run).toEqual(runs[0]);
  });
});

describe("二重参照と root の推測をしない (CANDIDATE-U-HPG-057)", () => {
  it("既定 path が dev/ 付きに書き換わっても dev/dev/ を読まない", () => {
    const root = repoNamedDev();
    const script = rewriteDefaults(checkScriptSource());
    expect(script).toContain(`"${NEW_DIR}/`);
    placeLedgerCheck({ root, dir: NEW_DIR, script });
    const run = runLedgerCheck({ root, dir: NEW_DIR });
    expect(run).toMatchObject({ status: 0 });
    expect(run.output).not.toContain("ENOENT");
  });

  it(".git が無ければ、相対の引数は失敗し、引数なしと絶対は成功する", () => {
    const root = tempDir();
    placeLedgerCheck({ root, dir: OLD_DIR });
    const routes = routeArgs(root, OLD_DIR);
    expect(runLedgerCheck({ root, dir: OLD_DIR, args: routes.none })).toMatchObject({ status: 0 });
    expect(runLedgerCheck({ root, dir: OLD_DIR, args: routes.absolute })).toMatchObject({
      status: 0,
    });
    const relative = runLedgerCheck({ root, dir: OLD_DIR, args: routes.relative });
    expect(relative.status).toBe(1);
    expect(relative.output).toContain("repo root");
  });

  it("既定 path は変換器が自動で書き換える分類だけになり、止める分類は 0 件", () => {
    const file = LEDGER.replace(/[^/]+$/u, "check.mjs");
    const names = [
      ...checkScriptSource().matchAll(/"((?:dev\/)?docs\/governance\/candidates\/[^"]+)"/gu),
    ].map((match) => String(match[1]));
    expect(names).toHaveLength(4);
    const moves = names.map((from) => ({ from, to: `dev/${from}`, kind: "file" as const }));
    const index = { moves, files: new Set(names), dirs: new Set<string>(["."]) };
    const kinds = checkScriptSource()
      .split("\n")
      .flatMap((line) => candidatesForLine(line, file, index).map((hit) => hit.kind));
    expect(kinds.length).toBeGreaterThanOrEqual(4);
    expect(new Set(kinds)).toEqual(new Set(["path"]));
  });
});
