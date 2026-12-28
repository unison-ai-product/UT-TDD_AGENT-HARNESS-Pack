import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  type CodexModelRecordStore,
  codexModelRecordRoot,
  createCodexModelRecordStore,
} from "../src/runtime/codex-model/record-store.ts";
import {
  type CodexModelListOutput,
  type CodexModelResolution,
  classifyCodexModelList,
  resolveCodexModel,
} from "../src/runtime/codex-model/resolution.ts";
import {
  CODEX_MODEL_SERIES_NAMES,
  type CodexModelSeries,
  parseCodexModelId,
  selectLatestCodexModel,
} from "../src/shared/codex-model-series.ts";
import {
  bundledOutput,
  cacheJson,
  DAY_MS,
  LIST_A,
  LIST_B,
  type ListedModel,
  listJson,
  memoryPorts,
  NOW,
  recordOf,
  refreshedOutput,
} from "./support/codex-model-fixture.ts";

const MINUTE = 60_000;
const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

const listed = (id: string, extra: Partial<{ visibility: string; retirementAt: string }> = {}) => ({
  id,
  visibility: "list",
  ...extra,
});

const reasonOf = (result: CodexModelResolution) => (result.ok ? undefined : result.reason);
const modelOf = (result: CodexModelResolution) => (result.ok ? result.model : undefined);

describe("Codex model series (Issue #2939)", () => {
  it("CANDIDATE-U-CXSER-001: 形と系列が合う ID だけを解析する", () => {
    expect(parseCodexModelId("gpt-6.2-sol")).toEqual({ series: "sol", version: [6, 2] });
    expect(parseCodexModelId("gpt-6-luna")).toEqual({ series: "luna", version: [6] });
    for (const id of [
      "gpt-reserve",
      "codex-auto-review",
      "gpt-6-sol-preview",
      "gpt-6-toString",
      "xgpt-6-sol",
      "gpt-6.-sol",
      "sol",
      "",
    ]) {
      expect(parseCodexModelId(id), id).toBeUndefined();
    }
  });

  it("CANDIDATE-U-CXSER-002: 版は数字の組として比べる", () => {
    const newestFirst = ["6.10", "6.9", "6.3", "6.2", "6"].map((v) => `gpt-${v}-sol`);
    const shuffled = [3, 0, 4, 1, 2].map((index) => newestFirst[index] as string);
    for (let removed = 0; removed < newestFirst.length; removed++) {
      const rest = shuffled.filter((id) => !newestFirst.slice(0, removed).includes(id));
      for (const order of [rest, [...rest].reverse()]) {
        expect(
          selectLatestCodexModel(
            order.map((id) => listed(id)),
            "sol",
            NOW,
          ),
        ).toBe(newestFirst[removed]);
      }
    }
  });

  it("CANDIDATE-U-CXSER-003: 4 系列を最新へ解決し、新しい世代にコードの変更は要らない", () => {
    const resolveAll = (models: readonly ListedModel[]) =>
      CODEX_MODEL_SERIES_NAMES.map((series) =>
        modelOf(resolveCodexModel(series, memoryPorts({ outputs: [refreshedOutput(models)] }))),
      );
    expect(resolveAll(LIST_A)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
    ]);
    expect(resolveAll([{ slug: "gpt-7-luna", visibility: "list" }, ...LIST_A]).at(-1)).toBe(
      "gpt-7-luna",
    );
  });

  it("CANDIDATE-U-CXSER-004: 非表示と提供終了は選ばない", () => {
    const select = (extra: object) =>
      selectLatestCodexModel([{ id: "gpt-6.2-sol", ...extra }, listed("gpt-6.1-sol")], "sol", NOW);
    const at = (offset: number) => new Date(NOW.getTime() + offset).toISOString();
    expect(select({ visibility: "hide" })).toBe("gpt-6.1-sol");
    expect(select({})).toBe("gpt-6.1-sol");
    expect(select({ visibility: "list", retirementAt: at(-1) })).toBe("gpt-6.1-sol");
    expect(select({ visibility: "list", retirementAt: at(0) })).toBe("gpt-6.1-sol");
    expect(select({ visibility: "list", retirementAt: at(1) })).toBe("gpt-6.2-sol");
  });

  it("CANDIDATE-U-CXSER-005: cache の時刻と集合が合う出力だけを refreshed とする", () => {
    const stateOf = (cacheText: string | undefined) =>
      classifyCodexModelList({ stdout: listJson(LIST_A), cacheText, endedAt: NOW }).state;
    const at = (offset: number) => new Date(NOW.getTime() + offset);
    expect(stateOf(cacheJson(LIST_A, at(-10 * MINUTE)))).toBe("refreshed");
    expect(stateOf(cacheJson([...LIST_A].reverse(), NOW))).toBe("refreshed");
    expect(stateOf(cacheJson(LIST_A, at(-10 * MINUTE - 1)))).toBe("unverified");
    expect(stateOf(cacheJson(LIST_A, at(MINUTE)))).toBe("unverified");
    expect(stateOf(cacheJson(LIST_A.slice(1), NOW))).toBe("unverified");
    expect(
      stateOf(cacheJson([{ slug: "gpt-6.3-astra", visibility: "hide" }, ...LIST_A.slice(1)], NOW)),
    ).toBe("unverified");
    expect(stateOf(undefined)).toBe("unverified");
    expect(stateOf("{")).toBe("unverified");
    expect(stateOf("null")).toBe("unverified");
  });

  it("CANDIDATE-U-CXSER-006: 確かめられないときは既知の最新で続け、記録が無ければ止まる", () => {
    const run = (model: string | undefined) => {
      const ports = memoryPorts({
        outputs: [bundledOutput(LIST_B)],
        gui: model ? { sol: recordOf(model, DAY_MS) } : {},
      });
      const before = structuredClone(ports.gui);
      const result = resolveCodexModel("sol", ports);
      expect(ports.gui).toEqual(before);
      return result;
    };
    expect(run("gpt-6.2-sol")).toEqual({
      ok: true,
      series: "sol",
      model: "gpt-6.2-sol",
      source: "unverified",
      resolvedAt: recordOf("gpt-6.2-sol", DAY_MS).resolvedAt,
    });
    expect(modelOf(run("gpt-6-sol"))).toBe("gpt-6.1-sol");
    expect(reasonOf(run(undefined))).toBe("codex_model_list_unavailable");
  });

  it("CANDIDATE-U-CXSER-007: 古い一覧が既知の最新を隠しても、下の版へ後退しない", () => {
    const run = (models: readonly ListedModel[], retirementAt: string | null = null) =>
      resolveCodexModel(
        "sol",
        memoryPorts({
          outputs: [bundledOutput(models)],
          gui: { sol: recordOf("gpt-6.2-sol", DAY_MS, retirementAt) },
        }),
      );
    const older: ListedModel = { slug: "gpt-6.1-sol", visibility: "list" };
    const past = new Date(NOW.getTime() - 1).toISOString();
    expect(modelOf(run([{ slug: "gpt-6.2-sol", visibility: "hide" }, older]))).toBe("gpt-6.2-sol");
    expect(modelOf(run([older]))).toBe("gpt-6.2-sol");
    expect(reasonOf(run([older], past))).toBe("codex_model_latest_unavailable");
    expect(
      reasonOf(
        run([{ slug: "gpt-6.2-sol", visibility: "list", upgrade: { retirement_at: past } }, older]),
      ),
    ).toBe("codex_model_latest_unavailable");
  });

  it("CANDIDATE-U-CXSER-008: 最新の一覧から消えた系列は止め、次の取得の失敗でも戻さない", () => {
    const ports = memoryPorts({
      outputs: [refreshedOutput(LIST_A.filter((entry) => !entry.slug.endsWith("-sol")))],
      gui: { sol: recordOf("gpt-6.2-sol", DAY_MS) },
    });
    expect(reasonOf(resolveCodexModel("sol", ports))).toBe("codex_model_series_not_listed");
    expect(ports.gui.sol?.model).toBeNull();
    expect(reasonOf(resolveCodexModel("sol", ports))).toBe("codex_model_series_not_listed");
  });

  it("CANDIDATE-U-CXSER-009: 取得できないときは、記録の有無と経過日数だけで決まる", () => {
    const broken: CodexModelListOutput = { stdout: "{", cacheText: undefined, endedAt: NOW };
    const run = (output: CodexModelListOutput | undefined, ageMs: number | undefined) =>
      resolveCodexModel(
        "sol",
        memoryPorts({
          outputs: [output],
          gui: ageMs === undefined ? {} : { sol: recordOf("gpt-6.2-sol", ageMs) },
        }),
      );
    for (const output of [undefined, broken]) {
      expect(run(output, 7 * DAY_MS)).toMatchObject({ model: "gpt-6.2-sol", source: "unverified" });
      expect(reasonOf(run(output, 7 * DAY_MS + 1))).toBe("codex_model_record_expired");
      expect(reasonOf(run(output, -DAY_MS))).toBe("codex_model_record_expired");
      expect(reasonOf(run(output, undefined))).toBe("codex_model_list_unavailable");
    }
  });
});

describe("CANDIDATE-U-CXSER-010: 最後の解決結果の保存", () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-record-"));
  temporary.push(directory);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
      cwd,
      stdio: "ignore",
      windowsHide: true,
    });

  it("git common dir の下に保存し、別の worktree から読める。GUI と CLI は混ざらない", () => {
    const main = join(directory, "main");
    const linked = join(directory, "linked");
    mkdirSync(main);
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "worktree", "add", "-q", linked);
    const cli = createCodexModelRecordStore(codexModelRecordRoot(main), "cli");
    cli.write("sol", recordOf("gpt-6.2-sol"));
    expect(
      existsSync(join(main, ".git", "ut-tdd-runtime", "codex-models", "cli", "sol.json")),
    ).toBe(true);
    const elsewhere = codexModelRecordRoot(linked);
    expect(createCodexModelRecordStore(elsewhere, "cli").read("sol")?.model).toBe("gpt-6.2-sol");
    expect(createCodexModelRecordStore(elsewhere, "gui").read("sol")).toBeUndefined();
    expect(codexModelRecordRoot(join(directory, "absent"))).toBeUndefined();
  });

  it("壊れた file と、系列の違う ID は無い扱いにする", () => {
    const root = join(directory, "broken");
    const store = createCodexModelRecordStore(root, "gui");
    mkdirSync(join(root, "gui"), { recursive: true });
    for (const text of [
      "{",
      "null",
      JSON.stringify({ ...recordOf("gpt-6.2-sol"), resolvedAt: "x" }),
      JSON.stringify(recordOf("gpt-6-luna")),
    ]) {
      writeFileSync(join(root, "gui", "sol.json"), text, "utf8");
      expect(store.read("sol"), text).toBeUndefined();
    }
  });

  it("書き込みに失敗しても解決は続く", () => {
    const ports = {
      ...memoryPorts({ outputs: [refreshedOutput(LIST_A)] }),
      writeRecord: () => {
        throw new Error("disk full");
      },
    };
    expect(modelOf(resolveCodexModel("sol", ports))).toBe("gpt-6.2-sol");
  });

  it("同じ系列の比較と rename の間に、別の書き込みは入れない", () => {
    const root = join(directory, "same-series");
    const plain = createCodexModelRecordStore(root, "gui");
    let between: string | null | undefined = "unset";
    createCodexModelRecordStore(root, "gui", {
      rename: (from, to) => {
        plain.write("sol", recordOf("gpt-6.3-sol"));
        between = plain.read("sol")?.model;
        renameSync(from, to);
      },
    }).write("sol", recordOf("gpt-6.2-sol", MINUTE));
    // 割り込んだ書き込みが成立すると、直後の rename で古い記録へ後退する。
    expect(between).toBeUndefined();
    plain.write("sol", recordOf("gpt-6.3-sol"));
    plain.write("sol", recordOf("gpt-6.2-sol", MINUTE));
    expect(plain.read("sol")?.model).toBe("gpt-6.3-sol");
    plain.write("sol", { ...recordOf("gpt-6.3-sol"), model: null });
    plain.write("sol", recordOf("gpt-6.2-sol", MINUTE));
    expect(plain.read("sol")?.model).toBeNull();
  });

  it("並行した Sol と Luna の保存は両方残り、古い fetchedAt は上書きしない", () => {
    const root = join(directory, "concurrent");
    const plain = createCodexModelRecordStore(root, "gui");
    // 一方の rename の直前に、もう一方の読み込みから rename までを割り込ませる。
    const interleaved = (other: CodexModelSeries, model: string): CodexModelRecordStore =>
      createCodexModelRecordStore(root, "gui", {
        rename: (from, to) => {
          plain.write(other, recordOf(model));
          renameSync(from, to);
        },
      });
    interleaved("luna", "gpt-6-luna").write("sol", recordOf("gpt-6.2-sol"));
    expect(plain.read("sol")?.model).toBe("gpt-6.2-sol");
    expect(plain.read("luna")?.model).toBe("gpt-6-luna");
    interleaved("sol", "gpt-6.3-sol").write("luna", recordOf("gpt-7-luna"));
    expect(plain.read("sol")?.model).toBe("gpt-6.3-sol");
    expect(plain.read("luna")?.model).toBe("gpt-7-luna");
    plain.write("sol", recordOf("gpt-6.1-sol", MINUTE));
    expect(plain.read("sol")?.model).toBe("gpt-6.3-sol");
    expect(readFileSync(join(root, "gui", "sol.json"), "utf8")).toContain("gpt-6.3-sol");
  });
});
