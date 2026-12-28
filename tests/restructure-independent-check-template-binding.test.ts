import { describe } from "vitest";
import { greenOracle } from "./support/red-pair.ts";
import {
  addSidecar,
  assertAdmitted,
  check6Batch,
  checkReason,
  fixtureFiles,
  makeHead,
  makeReport,
  noOpFiles,
  noOpSources,
  rootedTestPath,
} from "./support/restructure-independent-check-red-helpers.ts";
import {
  type Files,
  GitRepo,
  type Move,
  scenario,
} from "./support/restructure-tree-hash-fixture.ts";

const TEST_DIRECTORY = ["te", "sts"].join("");
const DESIGNATION = `/${TEST_DIRECTORY}/`;
const ownersPath = ["docs", "templates", "github", "team", "CODEOWNERS"].join("/");
const setupPath = ["src", "setup", "templates.ts"].join("/");
const ownersTarget = ["product", "parts", "templates", "github", "team", "CODEOWNERS"].join("/");
const setupTarget = ["product", "setup", "templates.ts"].join("/");
const owners = `* {{TL_TEAM}}\n/docs/ {{PO_TEAM}}\n/src/ {{TL_TEAM}}\n${DESIGNATION} {{QA_TEAM}}\n`;
const templates = [
  "// QA ルート指定を保持する fixture",
  "export const BUILTIN_GITHUB_TEMPLATES = {",
  '  "team/CODEOWNERS": [',
  '    "* {{TL_TEAM}}",',
  '    "/docs/ {{PO_TEAM}}",',
  '    "/src/ {{TL_TEAM}}",',
  `    "${DESIGNATION} {{QA_TEAM}}",`,
  '    "",',
  '  ].join("\\n"),',
  "};",
  "",
].join("\n");

const moves: Move[] = [
  { from: TEST_DIRECTORY, to: `dev/${TEST_DIRECTORY}`, kind: "dir" },
  { from: ownersPath, to: ownersTarget, kind: "file" },
  { from: setupPath, to: setupTarget, kind: "file" },
];

function makeFixture(inputMoves: Move[] = moves) {
  const repo = GitRepo.init();
  const fixture = scenario({
    repo,
    moves: inputMoves,
    rewrites: {},
    files: fixtureFiles({
      ...noOpFiles,
      [ownersPath]: { content: owners },
      [setupPath]: { content: templates },
    }),
  });
  addSidecar(fixture);
  return fixture;
}

function cloneFiles(files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([path, file]) => [path, { ...file }]));
}

function setText(files: Files, path: string, content: string): void {
  const current = files[path];
  if (!current) throw new Error(`missing fixture file: ${path}`);
  files[path] = { ...current, content };
}

function reportFor(fixture: ReturnType<typeof makeFixture>, head: string, effectiveTree?: string) {
  const report = makeReport(
    fixture,
    head,
    [
      ...noOpSources(fixture, rootedTestPath, rootedTestPath),
      ...noOpSources(fixture, "docs/paths.md", rootedTestPath),
    ],
    effectiveTree ? { effectiveTree: true } : {},
  );
  if (effectiveTree) report.effective_tree = effectiveTree;
  return report;
}

describe("Issue #2238 independent Check 6 template binding", () => {
  greenOracle(
    "CANDIDATE-U-RCODEMOD-086: bind both producer template rows to T0, source, and exact H",
    (t) => {
      const fixture = makeFixture();
      try {
        const validHead = makeHead(fixture);
        const validReport = reportFor(fixture, validHead);
        const valid = check6Batch(t, fixture, [
          {
            head: validHead,
            reportData: validReport,
          },
        ])[0];
        if (!valid) throw new Error("missing valid template result");
        assertAdmitted(t, valid);

        const mutations: ((files: Files) => void)[] = [
          (files) => delete files[ownersTarget],
          (files) => delete files[setupTarget],
          (files) => setText(files, ownersTarget, owners.replace(`${DESIGNATION} {{QA_TEAM}}`, "")),
          (files) =>
            setText(
              files,
              setupTarget,
              templates.replace(`    "${DESIGNATION} {{QA_TEAM}}",\n`, ""),
            ),
          (files) => setText(files, ownersTarget, `${owners}# ${DESIGNATION} {{QA_TEAM}}\n`),
          (files) => setText(files, ownersTarget, owners.replace("{{QA_TEAM}}", "{{TL_TEAM}}")),
          (files) =>
            setText(
              files,
              ownersTarget,
              owners.replace(DESIGNATION, `/${TEST_DIRECTORY.slice(0, -1)}/`),
            ),
          (files) =>
            setText(
              files,
              ownersTarget,
              owners.replace(`${DESIGNATION} {{QA_TEAM}}`, `${DESIGNATION}  {{QA_TEAM}}`),
            ),
          (files) =>
            setText(
              files,
              setupTarget,
              `${templates}\nconst OTHER = ["${DESIGNATION} {{QA_TEAM}}"]\n`,
            ),
          (files) => {
            const row = `    "${DESIGNATION} {{QA_TEAM}}",\n`;
            setText(files, setupTarget, templates.replace(row, `${row}${row}`));
          },
          (files) => setText(files, setupTarget, templates.replace("{{QA_TEAM}}", "{{TL_TEAM}}")),
          (files) =>
            setText(
              files,
              setupTarget,
              templates.replace(DESIGNATION, `/${TEST_DIRECTORY.slice(0, -1)}/`),
            ),
          (files) =>
            setText(
              files,
              setupTarget,
              templates.replace(`${DESIGNATION} {{QA_TEAM}}`, `${DESIGNATION}  {{QA_TEAM}}`),
            ),
          (files) => {
            const row = `    "${DESIGNATION} {{QA_TEAM}}",\n`;
            setText(
              files,
              setupTarget,
              `${templates.replace(row, "")}\nconst OTHER = [\n${row}]\n`,
            );
          },
          (files) => {
            files[["docs", "another-file.md"].join("/")] = {
              content: `${DESIGNATION} {{QA_TEAM}}\n`,
            };
          },
        ];
        const cases = mutations.map((mutate) => {
          const files = cloneFiles(fixture.expectedFiles);
          mutate(files);
          const head = makeHead(fixture, files);
          return {
            head,
            reportData: reportFor(fixture, head),
          };
        });
        const results = check6Batch(t, fixture, cases);
        for (const result of results) {
          if (!result) throw new Error("missing mutated template result");
          t.expect(result.checks?.["8"]?.status).toBe("pass");
          t.expect(result.checks?.["6"]?.status).toBe("fail");
          checkReason(t, result, "6", "absolute_path_unresolved");
        }

        const effectiveFiles = cloneFiles(fixture.files);
        setText(effectiveFiles, setupPath, templates.replace("{{QA_TEAM}}", "{{TL_TEAM}}"));
        const effectiveCommit = fixture.repo.commit(
          fixture.repo.tree(effectiveFiles),
          [fixture.base],
          "effective source mutation",
        );
        const effectiveTree = fixture.repo.git(["rev-parse", `${effectiveCommit}^{tree}`]);
        const effectiveHead = makeHead(fixture);
        const effective = check6Batch(t, fixture, [
          {
            head: effectiveHead,
            reportData: reportFor(fixture, effectiveHead, effectiveTree),
            options: { effectiveTree },
          },
        ])[0];
        if (!effective) throw new Error("missing effective-source result");
        t.expect(effective.checks?.["8"]?.status).toBe("pass");
        t.expect(effective.checks?.["6"]?.status).toBe("fail");
        checkReason(t, effective, "6", "absolute_path_unresolved");
      } finally {
        fixture.repo.cleanup();
      }
    },
  );

  greenOracle("CANDIDATE-U-RCODEMOD-086: an ambiguous target mapping is not exempted", (t) => {
    const ambiguousMoves = [
      ...moves,
      { from: ownersPath, to: "product/other/CODEOWNERS", kind: "file" as const },
    ];
    const fixture = makeFixture(ambiguousMoves);
    try {
      const head = makeHead(fixture);
      const result = check6Batch(t, fixture, [
        {
          head,
          reportData: reportFor(fixture, head),
        },
      ])[0];
      if (!result) throw new Error("missing ambiguous-target result");
      t.expect(result.checks?.["8"]?.status).toBe("pass");
      t.expect(result.checks?.["6"]?.status).toBe("fail");
      checkReason(t, result, "6", "absolute_path_unresolved");
    } finally {
      fixture.repo.cleanup();
    }
  });

  greenOracle("CANDIDATE-U-RCODEMOD-086: a missing counterpart in T0 fails closed", (t) => {
    const repo = GitRepo.init();
    try {
      const fixture = scenario({
        repo,
        moves,
        rewrites: {},
        files: fixtureFiles({
          ...noOpFiles,
          [setupPath]: { content: templates },
        }),
      });
      addSidecar(fixture);
      const head = makeHead(fixture);
      const result = check6Batch(t, fixture, [{ head, reportData: reportFor(fixture, head) }])[0];
      if (!result) throw new Error("missing one-template result");
      t.expect(result.checks?.["8"]?.status).toBe("pass");
      t.expect(result.checks?.["6"]?.status).toBe("fail");
      checkReason(t, result, "6", "absolute_path_unresolved");
    } finally {
      repo.cleanup();
    }
  });

  greenOracle(
    "CANDIDATE-U-RCODEMOD-086: no designated templates keeps ordinary absolute-path behavior",
    (t) => {
      const repo = GitRepo.init();
      try {
        const fixture = scenario({
          repo,
          moves,
          rewrites: {},
          files: fixtureFiles({
            ...noOpFiles,
            "docs/paths.md": { content: `${rootedTestPath}\n` },
          }),
        });
        addSidecar(fixture);
        const head = makeHead(fixture);
        const result = check6Batch(t, fixture, [
          {
            head,
            reportData: reportFor(fixture, head),
          },
        ])[0];
        if (!result) throw new Error("missing template-free result");
        assertAdmitted(t, result);
      } finally {
        repo.cleanup();
      }
    },
  );
});
