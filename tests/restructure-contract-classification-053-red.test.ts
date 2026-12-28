import { describe, expect } from "vitest";
import { greenOracle } from "./support/red-pair.ts";
import {
  expectClassification,
  makeInput,
  markdownInput,
} from "./support/restructure-contract-classification-fixture.ts";

describe("L6 codemod contract classification: prose and comments", () => {
  greenOracle("CANDIDATE-U-RCODEMOD-053: prose_bare is limited to prose and comments", (t) => {
    const proseComments = [
      { file: "docs/notes.md", source: "Mention tests in prose.\n", target: "tests" },
      { file: "docs/notes.md", source: "- tests remain prose\n", target: "tests" },
      { file: "docs/notes.md", source: "> tests appear in a quotation.\n", target: "tests" },
      { file: "src/example.ts", source: "// tests\n", target: "tests" },
      { file: "src/example.ts", source: "/* tests */\n", target: "tests" },
      { file: "dev/scripts/run.sh", source: "# tests\n", target: "tests" },
      { file: "docs/notes.md", source: "<!-- tests -->\n", target: "tests" },
    ];
    for (const fixture of proseComments) {
      const input = makeInput({
        ...fixture,
        move: "tests",
        destination: "dev/checks",
        moveKind: "dir",
      });
      expectClassification(t, input, { action: "no-op", contract_class: "prose_bare" });
    }
    const configName = makeInput({
      file: "docs/notes.md",
      source: "Mention vitest.config.ts in prose.\n",
      target: "vitest.config.ts",
      move: "vitest.config.ts",
      destination: "dev/vitest-config.ts",
      moveKind: "file",
    });
    expectClassification(t, configName, { action: "no-op", contract_class: "prose_bare" });

    const structuredMarkdown = [
      "| reference |\n|---|\n| tests |",
      "# tests",
      "> # tests",
      "- # tests",
      "---\npath: tests\n---",
      "```text\ntests\n```",
    ];
    for (const source of structuredMarkdown) {
      const input = markdownInput({ file: "docs/notes.md", source, target: "tests" });
      expectClassification(t, input, { action: "stop", pending_reason: "unresolved" });
    }
    const pipeParagraphControl = markdownInput({
      file: "docs/notes.md",
      source: "| tests |\n",
      target: "tests",
    });
    expectClassification(t, pipeParagraphControl, {
      action: "no-op",
      contract_class: "prose_bare",
    });
    const proseThenInlineCode = "Mention tests, then `tests` in the same paragraph.\n";
    const firstRepeatedBareMention = markdownInput({
      file: "docs/notes.md",
      source: proseThenInlineCode,
      target: "tests",
      targetOccurrence: 0,
    });
    expectClassification(t, firstRepeatedBareMention, {
      action: "no-op",
      contract_class: "prose_bare",
    });
    const repeatedInlineCodeMention = markdownInput({
      file: "docs/notes.md",
      source: proseThenInlineCode,
      target: "tests",
      targetOccurrence: 1,
    });
    expectClassification(t, repeatedInlineCodeMention, {
      action: "stop",
      pending_reason: "unresolved",
    });
    const nestedListInlineCode = markdownInput({
      file: "docs/notes.md",
      source: "- tests is prose, while `tests` is inline code.\n",
      target: "tests",
      targetOccurrence: 1,
    });
    expectClassification(t, nestedListInlineCode, {
      action: "stop",
      pending_reason: "unresolved",
    });
    const inlineCodeWithChangedBasename = markdownInput({
      file: "docs/notes.md",
      source: "`tests`\n",
      target: "tests",
      destination: "dev/checks",
    });
    expectClassification(t, inlineCodeWithChangedBasename, {
      action: "stop",
      pending_reason: "unresolved",
    });
    const nestedFenceWithoutBlankLines = markdownInput({
      file: "docs/notes.md",
      source: "- ```\n  tests\n  ```\n  tests\n",
      target: "tests",
      targetOccurrence: 0,
    });
    expectClassification(t, nestedFenceWithoutBlankLines, {
      action: "stop",
      pending_reason: "unresolved",
    });
    const stringWithCommentMarker = makeInput({
      file: "src/example.ts",
      source: 'const example = "// tests";\n',
      target: "tests",
      move: "tests",
      destination: "dev/tests",
      moveKind: "dir",
    });
    expectClassification(t, stringWithCommentMarker, {
      action: "stop",
      pending_reason: "unresolved",
    });
    const catchLeadingComment = makeInput({
      file: "src/lint/tracked-canonical.ts",
      source: "try {\n  operation();\n} catch (error) {\n  // tests\n}\n",
      target: "tests",
      move: "tests",
      destination: "dev/checks",
      moveKind: "dir",
    });
    expectClassification(t, catchLeadingComment, {
      action: "no-op",
      contract_class: "prose_bare",
    });
    for (const source of [
      "const singleLineTemplate = `" + "$" + "{heading} // tests`;\n",
      "const multiLineTemplate = `" + "$" + "{heading}\n// tests\n`;\n",
      "const regex = /\\/\\//; tests\n",
    ]) {
      const codeWithNonCommentMarker = makeInput({
        file: "src/example.ts",
        source,
        target: "tests",
        move: "tests",
        destination: "dev/tests",
        moveKind: "dir",
      });
      expectClassification(t, codeWithNonCommentMarker, {
        action: "stop",
        pending_reason: "unresolved",
      });
    }
    const shellParameterRemoval = makeInput({
      file: "dev/scripts/run.sh",
      source: `value=\${value#tests}\n`,
      target: "tests",
      move: "tests",
      destination: "dev/checks",
      moveKind: "dir",
    });
    expectClassification(t, shellParameterRemoval, {
      action: "stop",
      pending_reason: "unresolved",
    });
    const yamlUnseparatedHash = makeInput({
      file: "dev/scripts/settings.yaml",
      source: "value: prefix#tests\n",
      target: "tests",
      move: "tests",
      destination: "dev/checks",
      moveKind: "dir",
    });
    expectClassification(t, yamlUnseparatedHash, {
      action: "stop",
      pending_reason: "unresolved",
    });
    const t0YamlComment = makeInput({
      file: "product/parts/templates/github/common/pack-harness-check.yml",
      source:
        "# Do not replace test:pack with raw `vitest run`; full source-regression tests intentionally require source-only governance artifacts.\n",
      target: "tests",
      move: "tests",
      destination: "dev/checks",
      moveKind: "dir",
    });
    expectClassification(t, t0YamlComment, {
      action: "no-op",
      contract_class: "prose_bare",
    });

    const adr004Line =
      "- `docs/skills/` 空問題は「生成基盤の欠如」でなく「curate 未着手 + drift lint 未実装」として扱える。";
    const adr004PrefixLength = 4351 - adr004Line.indexOf("skills");
    const adr004Occurrence = makeInput({
      file: "docs/adr/ADR-004-internal-asset-ts-control-boundary.md",
      source: `${"x".repeat(adr004PrefixLength - 1)}\n${adr004Line}\n`,
      target: "skills",
      move: "skills",
      destination: "dev/skills",
      moveKind: "dir",
    });
    expect(adr004Occurrence.context.lineOffset + adr004Occurrence.candidate.start).toBe(4351);
    expectClassification(t, adr004Occurrence, {
      action: "stop",
      pending_reason: "unresolved",
    });

    const consumerDocSplitLine =
      "- `classifyDoc` は、解決した root を引数に取る形 (`classifyDoc(path, roots)`) に替える。種別の規則は `doc-split-gate.md` §2 のまま、root の接頭辞だけを `roots` から作る。`l6-topic` は `<designRoot>/L6-function-design/` 配下、`l7-topic` は `<testDesignRoot>/` 配下で `L7-` で始まる `.md`、それ以外の対象は `layer-doc` とする。path だけから `docs/design/` 直下を対象にしない (本体で `docs/design/` 直下の `.md` が新たに対象へ入るのを防ぐ)。";
    const consumerDocSplitPrefixLength = 2986 - consumerDocSplitLine.indexOf("L6-function-design");
    const consumerDocSplitOccurrence = makeInput({
      file: "dev/docs/design/harness/L6-function-design/consumer-doc-split.md",
      source: `${"x".repeat(consumerDocSplitPrefixLength - 1)}\n${consumerDocSplitLine}\n`,
      target: "L6-function-design",
      move: "dev/docs/design/harness/L6-function-design",
      destination: "product/parts/L6-function-design",
      moveKind: "dir",
    });
    expect(
      consumerDocSplitOccurrence.context.lineOffset + consumerDocSplitOccurrence.candidate.start,
    ).toBe(2986);
    expectClassification(t, consumerDocSplitOccurrence, {
      action: "stop",
      pending_reason: "unresolved",
    });

    const resolvedE1 = markdownInput({
      file: "docs/notes.md",
      source: "Mention tests in prose.\n",
      target: "tests",
    });
    resolvedE1.resolutionRows = [
      {
        file: resolvedE1.context.file,
        blob: resolvedE1.context.blob,
        offset:
          resolvedE1.context.lineOffset +
          Buffer.byteLength(resolvedE1.context.line.slice(0, resolvedE1.candidate.start), "utf8"),
        text: resolvedE1.candidate.text,
        action: "keep",
      },
    ];
    expectClassification(t, resolvedE1, { action: "keep" });
  });
});
