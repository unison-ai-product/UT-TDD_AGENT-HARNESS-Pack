import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDoctorCheckDefinitionGroups } from "../src/doctor/check-definition-groups.ts";
import { runHMoveDoctor } from "../src/doctor/hmove-doctor-command.ts";
import { nodeDoctorDeps, runDoctorMeasured } from "../src/doctor/index.ts";
import { timingsInOutputOrder } from "../src/doctor/result.ts";
import {
  assertHMoveDelivered,
  checkG8IntegrationWorkflow,
  checkG9SystemWorkflow,
  checkG10UxWorkflow,
  checkRightLungDocGovernance,
} from "../src/doctor/workflow-quality.ts";
import {
  assertHMoveDoctorInput,
  type HMoveDoctorInput,
  hMoveContractSourceText,
} from "../src/restructure/hmove-contract-input.ts";
import { loadCompiledRightArmRegistry } from "../src/vmodel-contract/adapters/yaml-contract-loader.ts";
import {
  createHMoveStaticRouteFixture,
  type HMoveStaticRouteFixture,
} from "./support/hmove-static-route-fixture.ts";

const IDS = [
  "right-lung-doc-governance",
  "g8-integration-workflow",
  "g9-system-workflow",
  "g10-ux-workflow",
];
const MARKERS = [
  "test_strategy",
  "test_plan",
  "test_conditions",
  "coverage_items",
  "test_procedures",
  "execution_evidence",
  "exit_criteria",
  "defect_routing",
  "verification_design",
];
const sourceRoot = process.cwd();
const fixtures: HMoveStaticRouteFixture[] = [];

/** HEAD が H_move commit の一時 repo と、照合済みの入力。 */
function open(): { fixture: HMoveStaticRouteFixture; root: string; hMove: HMoveDoctorInput } {
  const fixture = createHMoveStaticRouteFixture({ repoRoot: sourceRoot });
  fixtures.push(fixture);
  const { repo, hMoveCheck, hMoveContext, hMoveCommit } = fixture;
  repo.git(["update-ref", "--no-deref", "HEAD", hMoveCommit]);
  return { fixture, root: repo.dir, hMove: { hMoveCheck, hMoveContext, delivered: new Set() } };
}

/** 指定した tree を持つ、親の無い新しい commit を HEAD にする。 */
function setHead({ repo }: HMoveStaticRouteFixture, tree: string): void {
  repo.git(["update-ref", "--no-deref", "HEAD", repo.commit(tree, [])]);
}

/** 契約の原文と、それが指す移動後の path に right-lung の条件を満たす文書を置く。 */
function writeRightLungDocs(root: string, hMove: HMoveDoctorInput): void {
  const text = hMoveContractSourceText(hMove.hMoveCheck);
  const docs = new Map<string, string>([
    [hMove.hMoveCheck.contractPath, new TextDecoder().decode(hMove.hMoveCheck.sourceBytes)],
  ]);
  for (const entry of loadCompiledRightArmRegistry(root, text).obligations) {
    const body = [
      `## ${entry.gate}-WORKFLOW`,
      ...MARKERS.map((marker) => `${marker}: x`),
      `| ${entry.caseIdPrefix}01 |`,
    ].join("\n");
    docs.set(entry.governanceArtifact, `${docs.get(entry.governanceArtifact) ?? ""}${body}\n\n`);
  }
  for (const [path, body] of docs) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

describe("check 4 passes the verified H_move input through doctor", () => {
  it("reads the moved contract in right-lung only when the input is given", () => {
    const { root, hMove } = open();
    writeRightLungDocs(root, hMove);
    expect(checkRightLungDocGovernance(root, hMove)).toMatchObject({ ok: true });
    expect([...hMove.delivered]).toEqual([IDS[0]]);
    expect(checkRightLungDocGovernance(root).ok).toBe(false);
  });

  it("uses only the move table resolver for G8/G9/G10 evidence", () => {
    const { hMove } = open();
    // この tree には証跡が 1 件も無い。resolver が届いていれば、source に実在しても違反になる。
    for (const check of [checkG8IntegrationWorkflow, checkG9SystemWorkflow, checkG10UxWorkflow]) {
      expect(check(sourceRoot)).toMatchObject({ ok: true });
      expect(check(sourceRoot, hMove).ok).toBe(false);
    }
    expect([...hMove.delivered]).toEqual(IDS.slice(1));
  });

  it("delivers the input from the doctor options to all four check definitions", () => {
    const { hMove } = open();
    const definitions = buildDoctorCheckDefinitionGroups(nodeDoctorDeps(sourceRoot), {
      hMove,
    }).flatMap((group) => group.definitions);
    for (const id of IDS) {
      expect(() => assertHMoveDelivered(hMove)).toThrow(id);
      definitions.find((definition) => definition.id === id)?.run();
    }
    expect(() => assertHMoveDelivered(hMove)).not.toThrow();
  });
});

describe("doctor rejects an H_move input outside check 4", () => {
  const run = (root: string, hMove: HMoveDoctorInput, scope?: "toolchain") => () =>
    runDoctorMeasured(nodeDoctorDeps(root), { hMove, ...(scope ? { scope } : {}) });

  it("accepts the exact checkout and rejects an ordinary checkout or another head", () => {
    const { fixture, root, hMove } = open();
    expect(() => assertHMoveDoctorInput(root, hMove)).not.toThrow();
    expect(run(sourceRoot, hMove)).toThrow("h_move_input_not_for_this_checkout");
    setHead(fixture, fixture.repo.tree({ "other.txt": { content: "x\n" } }));
    expect(run(root, hMove)).toThrow("h_move_input_not_for_this_checkout");
  });

  it("rejects a partial scope, a missing side, a reused input and modified values", () => {
    const { root, hMove } = open();
    const { hMoveCheck, hMoveContext } = hMove;
    const rejected = "h_move_input_unverified_or_modified";
    expect(run(root, hMove, "toolchain")).toThrow("h_move_input_requires_full_doctor");
    const oneSided = { hMoveCheck, delivered: new Set() } as unknown as HMoveDoctorInput;
    expect(run(root, oneSided)).toThrow("h_move_input_pair_incomplete");
    expect(run(root, { ...hMove, delivered: new Set(["x"]) })).toThrow("h_move_input_reused");
    expect(run(root, { ...hMove, hMoveCheck: { ...hMoveCheck } })).toThrow(rejected);
    expect(run(root, { ...hMove, hMoveContext: { ...hMoveContext } })).toThrow(rejected);
    hMoveCheck.sourceBytes[0] ^= 1;
    expect(run(root, hMove)).toThrow(rejected);
  });

  it("re-verifies the request against the checkout before running doctor", () => {
    const { fixture, root, hMove } = open();
    const { t0Commit, moveTableDigest, hMoveTreeDigest, contractPath } = hMove.hMoveCheck;
    mkdirSync(dirname(join(root, contractPath)), { recursive: true });
    writeFileSync(join(root, contractPath), hMove.hMoveCheck.sourceBytes);
    const request = {
      t0Commit,
      codemodCommit: fixture.codemodCommit,
      moveTablePath: hMove.hMoveContext.moveTablePath,
      moveTableDigest,
      hMoveCommit: fixture.hMoveCommit,
      hMoveTreeDigest,
      contractPath,
    };
    expect(() => runHMoveDoctor(root, { ...request, hMoveCommit: t0Commit })).toThrow(
      "h_move_input_rejected: h_move_tree_mismatch",
    );
    // 正しい commit なら照合を通り、証跡の無いこの tree では次の G8 で止まる。
    expect(() => runHMoveDoctor(root, request)).toThrow("h_move_gate_failed: G8");
    setHead(fixture, hMoveTreeDigest);
    expect(() => runHMoveDoctor(root, request)).toThrow(
      "h_move_input_rejected: h_move_commit_not_checked_out",
    );
  });
});

describe("doctor timings follow the output lines", () => {
  const timing = (id: string, ok: boolean, count: number) => ({
    id,
    duration_ms: 1,
    ok,
    message_count: count,
  });

  it("maps each line to its own check when execution order differs or a result is missing", () => {
    const checks = [
      { ok: false, messages: ["b - violation: x", "b - violation: y"] },
      { ok: false, messages: ["doctor registry - violation: missing doctor check result (c)"] },
      { ok: true, messages: ["a - warning: z"] },
    ];
    const executed = [timing("a", true, 1), timing("b", false, 2)];
    expect(timingsInOutputOrder(["b", "c", "a"], checks, executed)).toEqual([
      timing("b", false, 2),
      { ...timing("c", false, 1), duration_ms: 0 },
      timing("a", true, 1),
    ]);
  });

  it("returns the real doctor timings in the order of its lines", () => {
    const { result, checkIds } = runDoctorMeasured(nodeDoctorDeps(sourceRoot), {
      profile: "source-doc-lane",
      timing: true,
    });
    expect(result.timings?.map(({ id }) => id)).toEqual(checkIds);
  });
});
