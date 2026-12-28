import {
  guardBootstrapHookArgs,
  hookTimeoutSeconds,
  previousGuardBootstrapHookArgs,
} from "../../src/lint/project-hook.ts";

type GuardEntry = { hooks: Array<Record<string, unknown>>; [key: string]: unknown };
export type GuardSettings = {
  hooks: { PreToolUse: GuardEntry[]; [key: string]: unknown };
  [key: string]: unknown;
};

export function changeFirstGuard<T extends GuardSettings>(
  settings: T,
  field: string,
  value: unknown,
): T {
  return {
    ...settings,
    hooks: {
      ...settings.hooks,
      PreToolUse: settings.hooks.PreToolUse.map((entry, index) =>
        index === 0 ? { ...entry, hooks: [{ ...entry.hooks[0], [field]: value }] } : entry,
      ),
    },
  } as T;
}

/** 現行の guard 登録を持つ consumer の settings。 */
export function currentGuardSettings() {
  return {
    acceptanceSeed: "kept",
    permissions: { allow: ["a"] },
    hooks: {
      PreToolUse: [
        {
          matcher: "Agent|Task",
          hooks: [
            {
              type: "command",
              command: "node",
              args: [...guardBootstrapHookArgs("agent-guard")],
              timeout: hookTimeoutSeconds("agent-guard"),
              onFailure: "block",
              statusMessage: "agent-guard: generic subagent type and model check",
            },
          ],
        },
        {
          matcher: "Edit|Write|MultiEdit",
          hooks: [
            {
              type: "command",
              command: "node",
              args: [...guardBootstrapHookArgs("work-guard")],
              timeout: hookTimeoutSeconds("work-guard"),
              onFailure: "block",
              statusMessage: "work-guard: foreign edit protection",
            },
          ],
        },
      ],
    },
  };
}

/** canary.14 が導入した guard 登録。版上げが現行の登録へ移す。 */
export function priorGuardSettings(): GuardSettings {
  const priorSettings = currentGuardSettings() as GuardSettings;
  priorSettings.hooks.PreToolUse = [
    {
      matcher: "Agent|Task",
      hooks: [
        {
          type: "command",
          command: "node",
          args: [...previousGuardBootstrapHookArgs("agent-guard")],
          timeout: 60,
          onFailure: "block",
          statusMessage: "agent-guard: generic subagent type and model check",
        },
      ],
    },
    {
      matcher: "Edit|Write|MultiEdit",
      hooks: [
        {
          type: "command",
          command: "node",
          args: [...previousGuardBootstrapHookArgs("work-guard")],
          timeout: 60,
          onFailure: "block",
          statusMessage: "work-guard: foreign edit protection",
        },
      ],
    },
  ];
  return priorSettings;
}

export type FreshInstall = { records: Map<string, string>; texts: Record<string, string> };

const BLOCK_START = "<!-- UT-TDD:managed:start -->";
const BLOCK_END = "<!-- UT-TDD:managed:end -->";
const IGNORE_START = "# UT-TDD:skill-assets:start";
const IGNORE_END = "# UT-TDD:skill-assets:end";
export const ADAPTER_DOCS = ["AGENTS.md", "CLAUDE.md", ".claude/CLAUDE.md"] as const;

/** managed block を持つ 4 file の本文。区間の外の利用者の行は、順序・重複・否定規則を含む。 */
export function blockTexts(managed: string, ignored: string, user = true): Record<string, string> {
  const doc = `${BLOCK_START}\n${managed}\n${BLOCK_END}\n`;
  const region = `${IGNORE_START}\n${ignored}\n${IGNORE_END}\n`;
  return {
    ...Object.fromEntries(
      ADAPTER_DOCS.map((rel) => [rel, user ? `# mine\n${doc}\nuser note for ${rel}\n` : doc]),
    ),
    ".gitignore": user ? `build/\n!build/keep\n${region}build/\n*.tmp\n` : region,
  };
}

const outputs = (tag: string): Array<[string, string]> => [
  ...ADAPTER_DOCS.map((rel): [string, string] => [rel, `644 ${tag}`]),
  [".gitignore", `644 ${tag}`],
  [".github/workflows/harness-check.yml", `644 workflow-${tag}`],
  [".ut-tdd/assets/skills/shared.md", `644 skill-${tag}`],
  [".codex/hooks.json", `644 codex-${tag}`],
  [".ut-tdd/harness.db", `644 db-${tag}`],
  [".ut-tdd/state/setup.json", `644 setup-${tag}`],
  ["ut-tdd.project.json", "644 project"],
];

/** 起点と更新先を、それぞれ空 consumer へ新規導入した出力。 */
export function freshInstalls(): { origin: FreshInstall; post: FreshInstall } {
  return {
    origin: {
      records: new Map([...outputs("origin"), [".ut-tdd/assets/skills/retired.md", "644 retired"]]),
      texts: blockTexts("origin rules", ".ut-tdd/assets/", false),
    },
    post: {
      records: new Map([
        ...outputs("post"),
        [".ut-tdd/assets/skills/collide.md", "644 post-collide"],
        [".ut-tdd/assets/skills/new.md", "644 new"],
      ]),
      texts: blockTexts("post rules", ".ut-tdd/", false),
    },
  };
}

/** 版上げ前の consumer。`collide.md` は更新先の出力と同じ path にある利用者の file。 */
export function consumerBefore(): FreshInstall {
  return {
    records: new Map([
      ["docs/a.md", "644 aa"],
      ["docs/b.md", "644 bb"],
      ...freshInstalls().origin.records,
      [".ut-tdd/harness.db", "644 db-consumer"],
      [".ut-tdd/state/setup.json", "644 setup-consumer"],
      [".ut-tdd/assets/skills/collide.md", "644 user-collide"],
    ]),
    texts: blockTexts("origin rules", ".ut-tdd/assets/"),
  };
}

/** 正しく版上げした consumer。rollback は pointer と settings だけを戻すので、rollback 後も同じ。 */
export function consumerUpgraded(): FreshInstall {
  return {
    records: new Map([
      ...consumerBefore().records,
      [".github/workflows/harness-check.yml", "644 workflow-post"],
      [".ut-tdd/assets/skills/shared.md", "644 skill-post"],
      [".ut-tdd/assets/skills/new.md", "644 new"],
    ]),
    texts: blockTexts("post rules", ".ut-tdd/"),
  };
}

type Damage = [name: string, damage: (state: FreshInstall) => void];
const setRecord =
  (rel: string, value: string) =>
  ({ records }: FreshInstall) =>
    void records.set(rel, value);
const dropRecord =
  (rel: string) =>
  ({ records }: FreshInstall) =>
    void records.delete(rel);
const rewrite =
  (rel: string, from: string, to: string) =>
  ({ texts }: FreshInstall) => {
    const next = texts[rel].replace(from, to);
    if (next === texts[rel]) throw new Error(`damage did not apply: ${rel}`);
    texts[rel] = next;
  };

/** 記録の判定が不合格にしなければならない壊し方。版上げ後と rollback 後の両方に使う。 */
export const RECORD_DAMAGES: Damage[] = [
  ["利用者の file の削除", dropRecord("docs/a.md")],
  ["利用者の file の 1 byte 変更", setRecord("docs/b.md", "644 bX")],
  ["利用者の file の mode 変更", setRecord("docs/b.md", "600 bb")],
  ["skill の内容が期待と違う", setRecord(".ut-tdd/assets/skills/shared.md", "644 skill-X")],
  ["skill が旧版のまま", setRecord(".ut-tdd/assets/skills/shared.md", "644 skill-origin")],
  ["skill の mode が期待と違う", setRecord(".ut-tdd/assets/skills/shared.md", "600 skill-post")],
  ["skill の欠落", dropRecord(".ut-tdd/assets/skills/shared.md")],
  ["新しい skill の欠落", dropRecord(".ut-tdd/assets/skills/new.md")],
  ["workflow の欠落", dropRecord(".github/workflows/harness-check.yml")],
  [
    "workflow が旧版のまま",
    setRecord(".github/workflows/harness-check.yml", "644 workflow-origin"),
  ],
  [
    "利用者の file を更新先の出力で上書き",
    setRecord(".ut-tdd/assets/skills/collide.md", "644 post-collide"),
  ],
  ["起点だけの出力の削除", dropRecord(".ut-tdd/assets/skills/retired.md")],
  ["project の状態の置換", setRecord("ut-tdd.project.json", "644 other-project")],
  ["setup の状態の置換", setRecord(".ut-tdd/state/setup.json", "644 setup-post")],
  ["書き換えない file の置換", setRecord(".codex/hooks.json", "644 codex-post")],
  ["記録の DB の置換", setRecord(".ut-tdd/harness.db", "644 db-post")],
  ["由来の分からない file の出現", setRecord("docs/extra.md", "644 cc")],
  ["adapter 文書の欠落", dropRecord("AGENTS.md")],
  ...ADAPTER_DOCS.flatMap((rel): Damage[] => [
    [`${rel} の利用者の行の変更`, rewrite(rel, "user note", "USER note")],
    [`${rel} の利用者の行の削除`, rewrite(rel, "# mine\n", "")],
    [`${rel} の managed block が旧版のまま`, rewrite(rel, "post rules", "origin rules")],
    [`${rel} の managed block の終わりの欠落`, rewrite(rel, BLOCK_END, "")],
  ]),
  [
    ".gitignore の順序の変更",
    rewrite(".gitignore", "build/\n!build/keep\n", "!build/keep\nbuild/\n"),
  ],
  [".gitignore の重複行の削除", rewrite(".gitignore", "build/\n*.tmp", "*.tmp")],
  [".gitignore の否定規則の削除", rewrite(".gitignore", "!build/keep\n", "")],
  [
    ".gitignore の管理区間が旧版のまま",
    rewrite(".gitignore", "\n.ut-tdd/\n", "\n.ut-tdd/assets/\n"),
  ],
];
