/**
 * issue #2114 Red tests 2/3 (CANDIDATE-U-DERIVE-014〜026)。
 * 続き: 001〜013 は derived-regeneration-red.test.ts、014〜026 は derived-regeneration-marker-red.test.ts、
 * 027〜029 は derived-regeneration-ci-red.test.ts。除外した oracle と理由は derived-regeneration-red.test.ts の先頭。
 */
import cp, { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  acCoverage,
  BODY,
  baseFiles,
  DIGEST,
  E0,
  E0_OUT,
  E1,
  type Entry,
  expectedDigest,
  expectedOutput,
  fakeRepo,
  loadIfPresent,
  MARKER,
  makeInput,
  markerOf,
  moduleLoadState,
  OUT,
  type Plan,
  type Result,
  SRC,
  SRC_TEXT,
  X,
} from "./support/derived-regeneration-fixture.ts";
import {
  api,
  check,
  cliApi,
  rules,
  withOut,
  write,
} from "./support/derived-regeneration-harness.ts";

const AUTOFIX_PATH = "src/lint/autofix.ts";
const loadAutofix = () => import(/* @vite-ignore */ ["..", "src", "lint", "autofix.ts"].join("/"));

// child_process の呼び出しを記録する (021: git の操作 0 回を観測する)。実際の呼び出しは通す。
const spawned = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const record =
    <K extends "spawn" | "spawnSync" | "exec" | "execSync" | "execFile" | "execFileSync" | "fork">(
      name: K,
    ) =>
    (...args: unknown[]) => {
      spawned.push(`${name} ${JSON.stringify(args.slice(0, 2))}`);
      return (actual[name] as (...a: unknown[]) => unknown)(...args);
    };
  const wrapped = {
    ...actual,
    spawn: record("spawn"),
    spawnSync: record("spawnSync"),
    exec: record("exec"),
    execSync: record("execSync"),
    execFile: record("execFile"),
    execFileSync: record("execFileSync"),
    fork: record("fork"),
  };
  // named import と default import (`import cp from "node:child_process"`) の両方の経路を記録する
  return { ...wrapped, default: wrapped };
});

const VARIANTS_015 = [
  X.replace(` | source_digest=sha256:${DIGEST}`, ""),
  X.replace("id=ac-coverage | ", ""),
  X.replace("generator=ac-coverage@1 | ", ""),
  X.replace(`sha256:${DIGEST}`, `sha256:${DIGEST.slice(0, 63)}`),
  X.replace("ut-tdd:derived v1", "ut-tdd:derived v2"),
];

describe("issue #2114 Red preconditions (marker): mutations differ from X", () => {
  it("the child_process recorder observes named and default import paths", () => {
    spawned.length = 0;
    spawnSync(process.execPath, ["-e", "0"]);
    cp.execFileSync(process.execPath, ["-e", "0"]);
    cp.spawnSync(process.execPath, ["-e", "0"]);
    expect(spawned.map((entry) => entry.split(" ")[0])).toEqual([
      "spawnSync",
      "execFileSync",
      "spawnSync",
    ]);
    spawned.length = 0;
  });

  it("existing implementation sources (regenerate and the FR-084 autofix) must load", async () => {
    expect(["absent", "loaded"]).toContain(await moduleLoadState(AUTOFIX_PATH, loadAutofix));
  });

  it("every 015 mutation differs from X and keeps a marker candidate with 編集禁止", () => {
    expect(new Set(VARIANTS_015).size).toBe(VARIANTS_015.length);
    for (const text of VARIANTS_015) {
      expect(text).not.toBe(X);
      expect(text.split("\n").slice(0, 5).join("\n")).toContain("ut-tdd:derived");
      expect(text.split("\n")[0]).toContain("編集禁止");
    }
  });
});

describe("issue #2114 Red: derived regeneration (FR-080 / AC-096) 2/3", () => {
  it.fails("CANDIDATE-U-DERIVE-014 (AC-096 c): files without a valid marker candidate are not accepted as derived", async () => {
    const noForbid = X.replace(" | 編集禁止: `ut-tdd regenerate` で再生成する", "");
    const late = `l1\nl2\nl3\nl4\nl5\n${MARKER}\n\n${BODY}`;
    for (const text of ["| AC | FR |\n", noForbid, late]) {
      const c = await check(withOut(text), [E1]);
      expect(c.result.findings).toEqual([{ rule: "derived-marker-missing", subject: OUT }]);
      expect(c.result.ok).toBe(false);
      expect(c.plan.entries[0]?.status).toBe("protected");
      const w = await write(withOut(text), [E1]);
      expect(w.repo.writes).toEqual([]);
    }
  });

  it.fails("CANDIDATE-U-DERIVE-015 (AC-096 c): an incomplete identity is repaired, not treated as marker-less", async () => {
    await api();
    for (const text of VARIANTS_015) {
      const c = await check(withOut(text), [E1]);
      expect(c.result.findings).toEqual([
        { rule: "derived-source-identity-missing", subject: OUT },
      ]);
      expect(c.result.ok).toBe(false);
      expect(c.exit).toBe(1);
      const w = await write(withOut(text), [E1]);
      expect(w.repo.writes).toEqual([{ path: OUT, text: X }]);
      expect(w.result.changed.map((entry) => entry.output)).toEqual([OUT]);
      expect(w.result.findings).toEqual([]);
      expect(w.result.ok).toBe(true);
    }
  });

  it.fails("CANDIDATE-U-DERIVE-016 (AC-096 c): a complete marker that disagrees with the registry is a mismatch", async () => {
    const flipped = DIGEST.replace(/^./, DIGEST.startsWith("0") ? "1" : "0");
    const variants = [
      X.replace("id=ac-coverage", "id=other"),
      X.replace("generator=ac-coverage@1", "generator=ac-coverage@2"),
      X.replace(DIGEST, flipped),
    ];
    for (const text of variants) {
      const c = await check(withOut(text), [E1]);
      expect(c.result.findings).toEqual([
        { rule: "derived-source-identity-mismatch", subject: OUT },
      ]);
      expect(c.result.ok).toBe(false);
      const w = await write(withOut(text), [E1]);
      expect(w.repo.writes).toEqual([{ path: OUT, text: X }]);
      expect(w.result.changed.map((entry) => entry.output)).toEqual([OUT]);
    }
  });

  it.fails("CANDIDATE-U-DERIVE-017: the written marker has the specified content and round-trips", async () => {
    const w = await write(baseFiles(), [E1]);
    const text = w.repo.files[OUT] ?? "";
    const head = text.split("\n").slice(0, 5);
    const line = head.find((l) => l.includes("ut-tdd:derived")) ?? "";
    expect(line).toBe(MARKER);
    for (const part of [
      "ut-tdd:derived v1",
      "id=ac-coverage",
      "generator=ac-coverage@1",
      `source_digest=sha256:${DIGEST}`,
      "編集禁止",
    ])
      expect(line).toContain(part);
    expect(line).not.toContain(SRC);
    // L6 §7 は MarkerParse の分類だけを定める。返却の構造は固定せず、分類 (complete / none) だけを見る。
    // 返された値のどこかの文字列が分類の名前と完全に一致し、他の分類の名前は含まない。
    const classes = ["none", "candidate-no-forbid", "identity-invalid", "complete"];
    const classOf = (value: unknown): string[] => {
      const strings: string[] = [];
      const walk = (v: unknown) => {
        if (typeof v === "string") strings.push(v);
        else if (v && typeof v === "object") Object.values(v).forEach(walk);
      };
      walk(value);
      return classes.filter((name) => strings.includes(name));
    };
    expect(classOf(w.a.parseDerivedMarker(head.join("\n")))).toEqual(["complete"]);
    expect(classOf(w.a.parseDerivedMarker("# plain\n"))).toEqual(["none"]);
    // FR-084 の現行の除外規則 (先頭 5 行以内で `編集禁止` と生成元 marker を持つ)
    expect(head.some((l) => l.includes("編集禁止") && l.includes("ut-tdd:derived"))).toBe(true);
  });

  it.fails("CANDIDATE-U-DERIVE-018: unregistered derived files are found, quoted markers are not", async () => {
    const found = await check(withOut(X), [E1], {
      scan: [{ path: "docs/x.md", head: `${X.split("\n").slice(0, 3).join("\n")}\n` }],
    });
    expect(found.result.findings).toEqual([{ rule: "derived-unregistered", subject: "docs/x.md" }]);
    expect(found.result.ok).toBe(false);
    const quoted = await check(withOut(X), [E1], {
      scan: [
        { path: "docs/y.md", head: "# 設計\n\n本文\n\n次の節\n" },
        { path: OUT, head: X.split("\n").slice(0, 5).join("\n") },
      ],
    });
    expect(quoted.result.findings).toEqual([]);
    expect(quoted.result.ok).toBe(true);
  });

  it.fails("CANDIDATE-U-DERIVE-019: output is independent of input order, line endings and locale", async () => {
    const a = await api();
    const plan = (files: Record<string, string>, registry: Entry[]) =>
      a.planRegenerate(makeInput(fakeRepo(files), registry));
    const once = plan(baseFiles(), [E1]);
    expect(once.entries[0]?.expected).toBe(X);
    expect(plan(baseFiles(), [E1])).toEqual(once);
    const crlf = plan({ [SRC]: SRC_TEXT.replace(/\n/g, "\r\n") }, [E1]);
    expect(crlf.entries[0]?.expected).toBe(X);
    const two: Entry = {
      ...E1,
      id: "b",
      output: "docs/trace/B.md",
      sources: [SRC, "docs/other.md"],
    };
    const files = { ...baseFiles(), "docs/other.md": "AC-5 FR-5\n" };
    const forward = plan(files, [E1, two]);
    const reversed = plan(files, [{ ...two, sources: [...two.sources].reverse() }, E1]);
    const byId = (p: Plan) => Object.fromEntries(p.entries.map((e) => [e.id, e.expected]));
    expect(byId(reversed)).toEqual(byId(forward));
    expect(byId(forward).b).toBe(
      expectedOutput(two, { [SRC]: SRC_TEXT, "docs/other.md": "AC-5 FR-5\n" }),
    );
    // (iv) source の path の並びは code point 順 (localeCompare では a < B < é になる)
    const paths = ["docs/B.md", "docs/a.md", "docs/é.md"];
    const sourceFiles = Object.fromEntries(paths.map((p, i) => [p, `AC-${i + 1} FR-${i + 1}\n`]));
    const multi: Entry = {
      ...E1,
      id: "multi",
      output: "docs/trace/MULTI.md",
      sources: [...paths].reverse(),
    };
    const multiPlan = plan({ ...baseFiles(), ...sourceFiles }, [multi]);
    expect(multiPlan.entries[0]?.expected).toBe(expectedOutput(multi, sourceFiles));
    const entries: Entry[] = [...paths]
      .reverse()
      .map((p, i) => ({ ...E1, id: `p${i}`, output: p, sources: [SRC] }));
    const c = await check(baseFiles(), entries);
    expect(c.result.findings.map((f) => f.subject)).toEqual(paths);
    const w = await write(baseFiles(), entries);
    expect(w.result.changed.map((e) => e.output)).toEqual(paths);
  });

  it.fails("CANDIDATE-U-DERIVE-020: a nondeterministic generator is rejected and nothing is written", async () => {
    let calls = 0;
    const unstable = () => `body ${calls++}\n`;
    // E0 は決定的な generator (stable@1) を使い、単独なら必ず書かれる。非決定なのは E1 だけ。
    const e0: Entry = { ...E0, generator: "stable@1" };
    const e0Stale = `${expectedOutput(e0, { [SRC]: SRC_TEXT }).split("\n\n")[0]}\n\n| stale |\n`;
    const solo = await write(withOut(X, { [E0_OUT]: e0Stale }), [e0], {
      generators: { "stable@1": acCoverage },
    });
    expect(solo.repo.writes.map((x) => x.path)).toEqual([E0_OUT]);
    const w = await write(withOut(X, { [E0_OUT]: e0Stale }), [e0, E1], {
      generators: { "stable@1": acCoverage, "ac-coverage@1": unstable },
    });
    expect(w.result.findings).toContainEqual({
      rule: "derived-nondeterministic",
      subject: "ac-coverage",
    });
    expect(w.plan.writable).toBe(false);
    expect(w.repo.writes).toEqual([]);
  });

  it.fails("CANDIDATE-U-DERIVE-021: write touches only the differing outputs, check touches nothing", async () => {
    const e2: Entry = { ...E1, id: "e2", output: "docs/trace/E2.md" };
    const files = {
      ...baseFiles(),
      [OUT]: X.replace("FR-1 |", "FR-8 |"),
      "docs/trace/E2.md": expectedOutput(e2, { [SRC]: SRC_TEXT }),
    };
    await api();
    spawned.length = 0;
    const w = await write(files, [E1, e2]);
    expect(w.repo.writes.map((x) => x.path)).toEqual([OUT]);
    expect(w.repo.files[SRC]).toBe(SRC_TEXT);
    const c = await check(files, [E1, e2]);
    expect(c.repo.writes).toEqual([]);
    expect(c.repo.files).toEqual(files);
    // git (add / commit / stash / checkout / reset ほか) を含め、子 process の起動は 0 回
    expect(spawned).toEqual([]);
  });

  it.fails("CANDIDATE-U-DERIVE-022: exit codes and the JSON result", async () => {
    const cli = await cliApi();
    const run = (files: Record<string, string>, registry: Entry[], argv: string[]) => {
      const repo = fakeRepo(files);
      return cli.runRegenerateCli(argv, { input: makeInput(repo, registry), io: repo.io });
    };
    expect(run(withOut(X), [E1], []).exitCode).toBe(0);
    expect(run(withOut(X.replace("FR-1 |", "FR-8 |")), [E1], ["--check"]).exitCode).toBe(1);
    expect(run(withOut(X), [{ ...E1, generator: "missing@1" }], ["--check"]).exitCode).toBe(1);
    expect(run(withOut(X), [E1], ["--bogus"]).exitCode).toBe(2);
    expect(run(withOut(X), [E1], ["--only", "no-such-id"]).exitCode).toBe(2);
    const json = run(withOut(X), [E1], ["--check", "--json"]);
    expect(json.exitCode).toBe(0);
    const parsed = JSON.parse(json.stdout) as Result;
    expect(parsed.schema_version).toBe("regenerate-result.v1");
    expect(parsed.mode).toBe("check");
    expect(parsed.changed).toEqual([]);
    expect(parsed.unchanged).toEqual([OUT]);
    expect(parsed.findings).toEqual([]);
    expect(parsed.ok).toBe(true);
    const stale = JSON.parse(
      run(withOut(X.replace("FR-1 |", "FR-8 |")), [E1], ["--json"]).stdout,
    ) as Result;
    expect(stale.mode).toBe("write");
    expect(stale.changed).toEqual([
      { id: "ac-coverage", output: OUT, overwrittenManualEdit: true },
    ]);
  });

  it.fails("CANDIDATE-U-DERIVE-023 (a)(b): the D verification and isDerivedFile truth table", async () => {
    const w = await write(baseFiles(), [E1]);
    const again = w.a.planRegenerate(makeInput(w.repo, [E1]));
    expect(again.entries.every((e) => e.status === "unchanged")).toBe(true);
    expect(again.findings).toEqual([]);
    const registry = [E1];
    const markerHead = X.split("\n").slice(0, 5).join("\n");
    expect(w.a.isDerivedFile(OUT, registry, "# no marker\n")).toBe(true);
    expect(w.a.isDerivedFile("docs/other.md", registry, markerHead)).toBe(true);
    expect(w.a.isDerivedFile("docs/plain.md", registry, "# plain\n\ntext\n")).toBe(false);
    expect(w.a.isDerivedFile("docs/late.md", registry, `a\nb\nc\nd\ne\nf\ng\n${MARKER}\n`)).toBe(
      false,
    );
  });

  it.fails("CANDIDATE-U-DERIVE-024: output always ends with exactly one newline", async () => {
    await api();
    // FR-084 のクラス A (`fixClassA`、L6 autofix-before-fail.md §公開関数、src/lint/autofix.ts)。
    // FR-084 が未実装の間は module が無く、ここで赤になる (Red の理由は実装の不在)。
    const autofix = await loadIfPresent<{
      fixClassA: (text: string, eol: "lf" | "crlf") => string;
    }>(AUTOFIX_PATH, loadAutofix);
    expect(autofix.fixClassA, `${AUTOFIX_PATH} must export fixClassA`).toBeTypeOf("function");
    for (const body of ["no newline", "two blank\n\n\n", "one\n"]) {
      const c = await check(baseFiles(), [E1], { generators: { "ac-coverage@1": () => body } });
      const expected = c.plan.entries[0]?.expected ?? "";
      expect(expected).toMatch(/[^\n]\n$/);
      expect(expected).toBe(
        `${markerOf(E1, expectedDigest("ac-coverage@1", { [SRC]: SRC_TEXT }))}\n\n${body.replace(/\n+$/, "")}\n`,
      );
      expect(autofix.fixClassA?.(expected, "lf")).toBe(expected);
    }
  });

  it.fails("CANDIDATE-U-DERIVE-026: --only narrows evaluation but not registry validation", async () => {
    const e2: Entry = { ...E1, id: "e2", output: "docs/trace/E2.md" };
    const files = {
      ...baseFiles(),
      [OUT]: X,
      "docs/trace/E2.md": `${expectedOutput(e2, { [SRC]: SRC_TEXT }).split("\n\n")[0]}\n\n| stale |\n`,
    };
    const one = await check(files, [E1, e2], { only: "ac-coverage" });
    expect(one.result.findings).toEqual([]);
    expect(one.result.ok).toBe(true);
    const two = await check(files, [E1, e2], { only: "e2" });
    expect(two.result.findings).toEqual([{ rule: "derived-stale", subject: "docs/trace/E2.md" }]);
    const dup: Entry = { ...E1, id: "e3" };
    const bad = await write(files, [E1, e2, dup], { only: "ac-coverage" });
    expect(rules(bad.result.findings)).toContain("derived-duplicate-output");
    expect(bad.plan.writable).toBe(false);
    expect(bad.repo.writes).toEqual([]);
    const staleBoth = { ...files, [OUT]: X.replace("FR-1 |", "FR-8 |") };
    const scoped = await write(staleBoth, [E1, e2], { only: "e2" });
    expect(scoped.repo.writes.map((x) => x.path)).toEqual(["docs/trace/E2.md"]);
  });
});
