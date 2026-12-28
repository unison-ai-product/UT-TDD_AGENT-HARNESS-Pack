# UT-TDD Agent Harness Pack セットアップガイド

このガイドでは、「導入 → 動作確認 → 新しい版への対応 → 困ったとき」を順に説明します。
コマンドの一覧は [README](../../README.md) のコマンド早見表にあります。各版の変更点は
[Releases](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases) の release notes に書いています。

---

## 0. 前提条件

| 要件 | 確認コマンド | 備考 |
|---|---|---|
| **Node.js 24** | `node -v` | 必須。release asset はこの Node だけで動きます (`npm ci` は不要) |
| **git** | `git --version` | 必須 |
| 入れる先の git repository と **origin remote** | `git remote -v` | 必須。origin が無いと、setup は runtime を入れたうえで exit 2 (`identity_repository_unbound`) で終わります (§5) |
| Claude Code CLI / VS Code の Claude 拡張 | `claude --version` | 任意。Claude の hook と委譲を使う場合 |
| Codex CLI | `codex --version` | 任意。Codex の委譲と、Claude との相互 review を使う場合 |

- **動作保証環境は Windows です** (native で動き、WSL は要りません)。公開した release asset を使った受入を、版ごとに行っています。
- **Linux / WSL2 はベストエフォートです。** CI は Linux でも毎回走らせ、公開前のリハーサルでも動作を確かめています。ただし、版ごとの正式な受入は、利用の実績や必要が出てきた時点で行います ([#928](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/928))。Linux で動かない場合は、バグ報告で知らせてください。再現できたものは修理し、回帰テストを足します。
- macOS は検証していません。
- provider の API キーを、repository や設定ファイルに書く必要は**ありません**。認証は、各公式 CLI のログインがそのまま使われます。

> **Windows**: `node -v` が失敗する場合は、Node.js の公式インストーラーで PATH を有効にし、シェルを開き直してください。

## 1. 導入 (release asset から入れる)

1. [Releases](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases) から、使いたい版の asset を 5 つともダウンロードし、**新しく作った空のフォルダ**に置きます。そのフォルダには、この 5 つ以外のファイルを置かないでください (ほかのファイルがあると、setup が `consumer_runtime_asset_set_mismatch` で止まります)。

   | asset | 中身 |
   |---|---|
   | `<版>.ut-tdd.mjs` | setup を実行する入口 |
   | `<版>.consumer-runtime.json` | 封印した runtime |
   | `<版>.consumer.sha256` | runtime の SHA-256 |
   | `<版>.tar.gz` | Pack の配布物一式 |
   | `<版>.tar.gz.sha256` | 配布物一式の SHA-256 |

2. 入れたい repository で、次を実行します (Windows の PowerShell でもそのまま使えるように、1 行で書いています)。`<consumer anchor>` には、その版の release notes にある consumer anchor (`sha256:...`) を入れてください。

```sh
node <フォルダ>/<版>.ut-tdd.mjs setup --solo --consumer-runtime-release <フォルダ> --expected-consumer-digest <consumer anchor>
```

setup は、asset の SHA-256 が consumer anchor と一致することを最初に確かめます。一致しない場合は
`consumer_runtime_anchor_mismatch` を出して exit 1 で止まり、ファイルを 1 つも書きません。

setup が作るもの:

- `.ut-tdd/` — runtime と、ハーネスの状態 (setup が `.gitignore` に `.ut-tdd/*` を足すので、git の差分には出ません。導入先が書く差し替え `.ut-tdd/overrides/` と共有 memory `.ut-tdd/memory/` は除外しないので、commit して共有します)
- `.ut-tdd/bin/ut-tdd.mjs` — 以後の入口になる launcher
- `.claude/settings.json` / `.codex/hooks.json` — Claude / Codex の hook の配線
- `AGENTS.md` / `CLAUDE.md` — Codex / Claude 向けの規約 (managed block の中だけをハーネスが管理します)
- `.github/`、`.gitignore`、`.editorconfig`、`.gitattributes`、`commitlint.config.cjs`、`ut-tdd.project.json` — CI とテンプレート、設定 (既にあるファイルは上書きしません。既存の `.claude/settings.json` / `.codex/hooks.json` に harness の hook が 1 つも無いときは、あなたの設定を残したまま harness の hook だけを追記します)

作られたファイルは、確認してから commit してください。

`.github/ISSUE_TEMPLATE/` や `.editorconfig` のように使わないファイルは、人の判断で消して commit してかまいません。残りの生成物を commit してあれば、生成 CI の setup は消したファイルを作り直しません。ただし、`AGENTS.md`、`CLAUDE.md`、`.claude/CLAUDE.md`、`.claude/settings.json`、`.codex/`、`ut-tdd.project.json`、`.gitignore`、`.github/workflows/harness-check.yml` はハーネスが動くのに必要なので消さないでください。版上げと、同じ版の流し直しでは、無いファイルがもう一度作られます。使わないものは、消したまま commit してください。

release asset からの導入 (`--consumer-runtime-release`) は `--solo` だけに対応しています (`--team` や `--dry-run` と一緒に指定すると exit 1 で止まります)。
チーム開発で使う場合は、上の手順で導入したあとに、launcher で次を実行します。まず `--dry-run` を付けて書き込む内容を確かめ、問題なければ `--dry-run` を外して実行してください。

```sh
node .ut-tdd/bin/ut-tdd.mjs setup --dry-run --team --tl-team @org/tl --qa-team @org/qa --po-team @org/po
```

3 つのチームは必ずセットで指定してください。ブランチ保護は既定では出力するだけで、適用は人の手で行います。

## 2. 動作確認チェックリスト

導入した repository の中で、上から順に実行してください。期待値と一致すれば導入は完了です。

| # | コマンド | 期待値 |
|---|---|---|
| 1 | `node .ut-tdd/bin/ut-tdd.mjs --help` | usage が表示され、exit 0 |
| 2 | `node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke` | `doctor: setup-smoke - OK (checked=23, failed=0)` |
| 3 | `node .ut-tdd/bin/ut-tdd.mjs status` | 1 行目に `mode:` (`standalone` / `claude-only` / `codex-only` / `hybrid`) が表示される |
| 4 | VS Code で repository を開き、Claude 拡張で新しい chat を始める | 最初の応答の前に、`session-start digest` が読み込まれる |

> **`doctor` をフラグなしで実行すると赤になりますが、異常ではありません。**
> フラグなしの doctor は、設計文書・PLAN・テスト設計がそろってから使うガバナンスの一括検証です。
> 導入の判定には `--setup-smoke` を使ってください。

## 3. 新しい版への対応

新しい版は Pack の [Releases](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases) で公開します。
GitHub で Pack リポジトリを **Watch → Custom → Releases** に設定しておくと、公開したときに通知が届きます。

> **いまの canary 版の制約と版上げの前提**
> - release asset から入れた環境では、`ut-tdd status` の更新通知が動きません。`update: check skipped (no canonical remote (package.json repository missing and harness root has no .git))` と表示されます (`release_tag` を持たない旧い配布物、canary.14 / 15 などでは `update: check skipped (harness version unknown)`) ([#867](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/867))。新しい版は、上の Watch で知ってください。
> - **canary.10 から、入れた runtime を main root でその場の新しい版へ上げられます** ([#930](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/930))。手順は下の「その場で新しい版へ上げる手順」にあります。
> - **canary.7 より前の版から canary.10 へ上げるときは、launcher の互換が確認できていません。** launcher (`.ut-tdd/bin/ut-tdd.mjs`) は版上げで書き換えません。そのため、既存の launcher が新しい bundle と互換である必要があります。互換の条件は、bundle のファイル集合 (7 ファイル) と、launcher が検査する history の形式が変わらないことです。canary.8 と canary.9 の launcher は同一で、この条件を満たすことを確認しています。**canary.7 の launcher は、公開前の Windows のリハーサル (L12 の AT-CANARY-UPGRADE-001、2026-11-30、source `11864cd3`) で確かめました。** canary.7 の環境を、canary.7 の launcher を 1 byte も変えずに使って canary.10 へその場で上げられ、上げた後の `doctor --setup-smoke` は `checked=23, failed=0` でした。**canary.7 より前の版の launcher との互換は試していません。** canary.6 以前の環境では「新しい clone へ入れ直す手順」を使ってください。
> - **canary.15 以降への版上げで確かめる起点は canary.14 です** (2026-12-07 の決定。いま使われている最も古い版が canary.14 のため)。canary.14 より前の版から直接上げる経路は確かめていません。古い版から上げてきた canary.14 の環境に残る古い設定 (guard や記録用の hook の登録) の移行は、引き続き版上げが扱います。
> - main を上げても、linked worktree は旧版のまま動きます。main の版へ切り替えるには、この変更を含む版から、main root で `node .ut-tdd/bin/ut-tdd.mjs setup --worktree <worktree の絶対パス> --update` を実行します。linked worktree から `--consumer-runtime-release` を指定すると、setup は入口で拒否します (`worktree_entry_options_invalid`、[#2018](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/2018))。
> - canary.14 以前の runtime には記録の版互換性の検査がありません。setup でその版へ戻しても、戻り先のコードは記録を検査せず、新しい版で作られた記録が残っている場合の互換性は確認されません。専用の rollback command はありません。戻すときは下の「戻し方」の手順を使います。

### その場で新しい版へ上げる手順 (canary.10 以降)

導入済みの runtime を、main root の中で新しい版へ上げます。新しい clone は作りません。

**版上げの前に**、次の 2 つを行います。

- 作業中の変更を commit します。版上げで setup が書き換えた tracked なファイルを、後で見分けて戻せるようにするためです。
- `.ut-tdd/runtime/activation/active.json`、`.claude/settings.json`、`.ut-tdd/harness.db` を、repository の外に写して保存します (「戻し方」で使います)。

チームで使う場合は、1 人が版上げして結果を commit し、他の人はその commit を **pull してから** 同じ版の setup を流します。逆の順にすると、setup が tracked な `.claude/settings.json` などを書き換えて、pull が止まります。

版上げを行うのは、**新しい版の asset に入っている setup** です。canary.10 以降の asset で流したときだけ版上げになります。canary.9 以前の asset の setup は、main root でも `consumer_runtime_update_unsupported` で止まります (#930 より前の動き)。

1. 新しい版の asset 5 つだけを、**新しく作った空のフォルダ**に置きます (§1 の表と同じ 5 つです)。作業用のフォルダや、ほかのファイルがあるフォルダは指定しないでください。
2. **main root** で実行します。linked worktree では実行しないでください。`<consumer anchor>` には、**新しい版の** release notes にある consumer anchor を入れます。

   ```sh
   node <フォルダ>/<版>.ut-tdd.mjs setup --solo --consumer-runtime-release <フォルダ> --expected-consumer-digest <consumer anchor>
   ```

   成功すると exit 0 で終わり、`.ut-tdd/runtime/activation/active.json` が新しい版を指します。同じ版を指定した場合は `already-installed` で終わり、bundle、`active.json`、履歴は変わりません。ただし、版上げと同じく、まだ書き換えていない旧い hook の登録と生成物 (下の「setup は、次の順で進みます」の最後の 2 項) は書き直します。書いたファイルは `+` で表示されます。hook の登録の書き換えを確定できなかった場合は `consumer_runtime_indeterminate` で止まります (下の「Claude の guard 登録の書き換え」)。
3. §2 の動作確認チェックリストを実行します (最低限、`node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke` が `OK (checked=23, failed=0)` になること)。
4. setup が `+` で表示したファイルと `git status` の差分を確認し、版上げだけの 1 つの commit にします。commit しないと、生成 CI の差分検査で止まります。

setup は、次の順で進みます。

- asset を consumer anchor に対して検証します。
- 新しい版の bundle を、旧版とは別の場所に作り、検証します。
- 検証がすべて通った後にだけ、`active.json` を 1 回の rename で新しい版へ切り替えます。
- `.ut-tdd/bin/ut-tdd.mjs` は書き換えません。
- `active.json` の切り替えが成功した後に、`.claude/settings.json` の旧い guard 登録と、`.claude/settings.json` / `.codex/hooks.json` の記録用 hook の旧い timeout を書き換えます (下の「Claude の guard 登録の書き換え」)。
- 続けて、`AGENTS.md` / `CLAUDE.md` / `.claude/CLAUDE.md` の管理ブロックと `.gitignore` の管理範囲を新しい版の内容にし、無くなっている生成ファイルを作り直し、生成 CI の版の指定を合わせます。harness の hook が 1 つも無い `.claude/settings.json` / `.codex/hooks.json` には hook を追記します。管理ブロックの外と、既にあるほかのファイルは変えません。

`active.json` の切り替えより前に失敗した場合は、`active.json` は切り替わらず、旧版がそのまま動きます。切り替えの後に失敗した場合 (後始末や fsync の失敗など) と、旧版へ復元できなかった場合は、`consumer_runtime_indeterminate` で止まります。このとき `active.json` が新しい版を指したままのことがあり、どちらの版が動くかは保証しません。下の表のとおり、同じコマンドを繰り返さずに人に渡してください。

**Claude の guard 登録の書き換え**: 版上げのとき、`.claude/settings.json` の `hooks.PreToolUse` にある、canary.7 が生成した `agent-guard` と `work-guard` の登録 (旧版の標準の形と完全に一致するもの 2 つ) だけを、新しい形に書き換えます。利用者が書いた entry、その範囲の外の bytes (インデント、キーの順、改行を含む)、ファイルの mode は変わりません。設定がない場合、対象の登録がない場合、すでに新しい形の場合は、何も書き込みません。書き換えの前に元の内容を照合し、更新の途中でこのファイルが別に書き換えられたことを検出した場合は、利用者の変更を保ったまま `consumer_runtime_indeterminate` で止まります。記録用 hook は、旧版の標準の形と一致する登録の `timeout` の値だけを、同じ方法で書き換えます。初回の導入と、同じ版を指定して流し直したときも、まだ書き換えていない旧い登録があれば同じ処理を行います。

**旧版の残し方**: 切り替え後も、旧版の bundle は消さずに残ります。残す世代数の上限と、古い版の掃除はまだ決めていません ([#481](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/481))。

#### 戻し方

専用の rollback command はなく、手で戻します。切り替え後の起動確認と自動の rollback は [#481](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/481) で扱います。

1. **runtime を戻します。** どちらか一方を行います。
   - **標準**: 元の版の公開 asset 5 つを空のフォルダに置き、元の版の consumer anchor を指定して、main root で版上げと同じ `setup --solo` のコマンドを実行します。
   - **元の版の asset が手に入らないとき**: `.ut-tdd/runtime/activation/active.json` を削除してから (読み取り専用なので、上書きできません)、保存した `active.json` を置き、保存した `.claude/settings.json` を戻します。
2. **版上げで書き換わった tracked なファイルを戻します。** runtime を戻すだけでは、管理ブロック (`AGENTS.md` / `CLAUDE.md` / `.claude/CLAUDE.md`)、生成 CI の版の指定、hook の設定は新しい版のまま残ることがあります。版上げの commit を `git revert` で取り消します (commit の前なら `git status` で確かめて `git restore`)。ただし `.gitignore` の `.ut-tdd/` の行は残してください。消すと runtime が git の差分に出ます。
3. **DB を戻します (必要な場合)。** 版上げで `harness.db` の版が上がった場合、runtime を戻しても DB の版は戻りません。元の版に合わせるときは、保存した `harness.db` を戻します。
4. `node .ut-tdd/bin/ut-tdd.mjs status` と `node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke` で確かめます。

**もう一度新しい版へ上げるとき**は、新しい版の setup を上の手順のとおり流し直します。どちらの方法で戻した後でも同じです。


#### 版上げのエラーの意味

| 符号 | 意味と対処 |
|---|---|
| `consumer_runtime_asset_set_mismatch` | 指定したフォルダに 5 つの asset 以外のファイルがあります。5 つだけを入れた空のフォルダを使ってください (§5) |
| `worktree_entry_options_invalid` | linked worktree で `--consumer-runtime-release` を指定しました。何も書き込まれていません。main root で実行してください |
| `consumer_runtime_indeterminate` | 切り替えの後始末、復元、または `.claude/settings.json` の書き換えを確定できませんでした。同じコマンドを繰り返さず、標準エラー出力の全文を人に渡してください (§5.1) |
| `consumer_runtime_lock_busy` | 別の setup が動いているか、中断した setup の lock が残っています。表示された持ち主の process が動いていれば、終わるのを待ちます。`holder unknown` と出たときは、ほかに setup が動いていないことを確かめてから、表示された lock の directory だけを消して流し直します |

**導入先の folder を移動・改名・複製したとき**: launcher が `consumer_runtime_absent` などで止まります。移動先の main root で、入れていた版の asset を使って、最初の導入コマンドを流し直してください。検証済みの asset から runtime を作り直します。版上げの履歴は新しく始まり、古い bundle は消さずに残ります。

### 新しい clone へ入れ直す手順 (canary.6 以前からの移行、または版上げが失敗したとき)

その場での版上げを使えないときの代わりの手順です (canary.6 以前の版から移るとき、または「その場で新しい版へ上げる手順」が失敗したとき)。プロジェクトの新しい clone を作り、そこへ新しい版を入れ直します。

1. プロジェクトの新しい clone を作ります。commit 済みのファイル (設計文書など) は、clone にそのまま付いてきます (origin から clone する場合は、元の clone の commit を先に push してください)。origin remote が必要な点は §0 と同じです。
2. 新しい版の asset 5 つだけを、新しく作った専用のフォルダに置きます (§1 の手順 1 と同じ表の 5 つです)。
3. 新しい clone の中で、そのフォルダを指定して setup を実行します。`<consumer anchor>` は、**新しい版の** release notes にあるものを使ってください。

   ```sh
   node <フォルダ>/<版>.ut-tdd.mjs setup --solo --consumer-runtime-release <フォルダ> --expected-consumer-digest <consumer anchor>
   ```

4. §2 の動作確認チェックリストを実行します (最低限、`node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke` が `OK (checked=23, failed=0)` になること)。

動作確認が通るまで、元の clone は消さずに残してください。

**引き継がれるもの・引き継がれないもの**

- commit 済みのファイル (設計文書など) は、元の clone と同じ内容のままです。
- 元の clone の `.ut-tdd/` (activation と、手元の runtime 状態) は、新しい clone に引き継がれません。新しい clone では、setup が新しい activation を作ります。
- 元の clone の `.ut-tdd/` の状態を、新しい clone へ移す方法は検証していません。移すことは勧めません。

**つまずきやすい点**

asset を置いたフォルダに、5 つ以外のファイルやフォルダがあると、setup は `consumer_runtime_asset_set_mismatch` で止まります (§5)。作業用のフォルダを直接指定せず、5 つだけを入れた専用のフォルダを使ってください。

**この手順の検証の範囲**

この手順は、canary.7 から canary.8 への入れ直しを、Windows (Node v24.22.3) で 1 回流して確かめただけです。その実測では、新しい版の setup と `doctor --setup-smoke` はどちらも exit 0 で、setup は約 10 秒かかりました。この実測では、新しい clone を元の手元の clone から作り、そのあと origin をプロジェクトの origin に向け直しています。プロジェクトの origin から直接 clone する方法は確かめていません。その場合、元の clone の未 push の commit は付いてこないので、先に push してください。ほかの OS と、ほかの版の組み合わせは確かめていません ([#1879](https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/issues/1879))。

### 既存の設計文書の plan: を issue: に直す

既存の設計文書で `plan: docs/plans/PLAN-<id>.md` を使っている場合は、対応する GitHub Issue の番号を確かめ、frontmatter を `issue: <番号>` に変更してください。v0.2.0-canary.8 以降の文書所有者の検査は、旧 `plan:` を所有者として数えません。

## 4. setup を流し直したとき

同じ版で setup を流し直しても、壊れることはありません。

- あなたが所有するファイルは上書きしません。対話シェルでは、既存のファイルごとに `上書きしますか？ [y/N]` と確認します (既定は N)。**非対話シェルでは確認を出さず、常に既存のファイルを残します**。
- `AGENTS.md` / `CLAUDE.md` / `.claude/CLAUDE.md` は、`<!-- UT-TDD:managed:start/end -->` の中だけを更新します。マーカーの外に書いた内容は残ります。
- `.ut-tdd/` の runtime 状態 (harness.db など) は消しません。

## 5. 困ったとき

| 症状 | 原因と対処 |
|---|---|
| setup が `consumer_runtime_anchor_mismatch` で止まる | `--expected-consumer-digest` の値が、その版の release notes の consumer anchor と違います。asset が途中で壊れていないかも確認してください。ファイルは 1 つも書かれていません |
| setup が exit 2 で `identity_repository_unbound` と出る | origin remote がありません。runtime はすでに入っているので、最初の導入コマンドを流し直しても `already installed` で終わるだけです。`git remote add origin <url>` のあと、`node .ut-tdd/bin/ut-tdd.mjs setup --solo` を実行してください。案内が出たら、`ut-tdd.project.json` を commit します |
| setup が `consumer_runtime_asset_set_mismatch` で止まる | asset を置いたフォルダに、5 つの asset 以外のファイルがあります。5 つだけを入れた空のフォルダを使ってください |
| setup が `consumer_runtime_update_unsupported` で止まる | linked worktree で、main と違う版の runtime が入っています。main の版へ切り替えるには、`setup --worktree <path>` に `--update` を付けます (§3) |
| setup が `worktree_entry_options_invalid` で止まる | linked worktree で `--consumer-runtime-release` を指定しました。何も書き込まれていません。main root で実行してください (§3) |
| setup が `consumer_runtime_indeterminate` で止まる | 版上げの途中で、切り替えの後始末または復元を確定できませんでした。同じコマンドを繰り返さず、標準エラー出力の全文を人に渡してください (§3、§5.1) |
| setup が止まっているように見える | 対話シェルで、上書きの確認 (`[y/N]`) を待っています。Enter (=N) を押せば、既存のファイルを残したまま進みます |
| フラグなしの `doctor` が exit 1 | 異常ではありません (§2)。導入の判定は `doctor --setup-smoke` で行ってください |
| Windows で hook が Node を見つけられない | §0 の PATH の注記を見てください |

launcher (`.ut-tdd/bin/ut-tdd.mjs`) が参照するのは、`.ut-tdd/runtime/activation/active.json` (activation pointer) の 1 つだけです。
`node_modules`、source、global の `ut-tdd` には切り替えません。pointer が無い場合や、bundle の digest が一致しない場合は、
`consumer_runtime_absent` などで fail-close します。

上の表で解決しないときは、[README のバグ報告](../../README.md#-バグ報告) の手順で知らせてください。

### 5.1 エージェント向けの切り分け手順

導入に失敗した AI エージェントが、順に実行して原因を絞るための手順です。上から進み、止まる線引き (手順 4) に当たったら、そこで作業を止めて人に聞いてください。

**手順 1: `doctor --setup-smoke` の出力を読む**

```sh
node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke
```

- 1 行目が `doctor: setup-smoke - OK (checked=23, failed=0)` なら、導入は成り立っています。症状が別の所にあるので、手順 2 に進まず、症状を人に確認してください。
- 1 行目が `doctor: setup-smoke - violation (checked=N, failed=M)` なら、続く行に最大 12 件、`doctor: setup-smoke - missing <検査名>: <説明>` が出ます。`<検査名>` を下の「検査名の見方」で引いてください。
- コマンド自体が起動しない (`.ut-tdd/bin/ut-tdd.mjs` が無い、`consumer_runtime_*` で終わる) 場合は、setup が最後まで終わっていません。手順 2 でエラーコードを引いてください。
- `doctor` をフラグなしで実行した結果の赤は、導入の失敗ではありません (§2)。判定には使いません。

検査名の見方 (`src/doctor/setup-smoke.ts` の検査と同じ):

| 検査名 | 意味と次の確認 |
|---|---|
| `.ut-tdd/bin/ut-tdd.mjs`、`AGENTS.md`、`CLAUDE.md`、`.claude/CLAUDE.md`、`.claude/settings.json`、`.codex/config.toml`、`.codex/hooks.json` | そのファイルが repository の root に無い。setup が途中で止まったか、別の場所で実行しています。`pwd` と `git rev-parse --show-toplevel` が一致するか確かめ、一致するなら §4 のとおり `setup --solo` を流し直します (既存ファイルは上書きされません) |
| `wrapper-placeholder-free` | launcher にテンプレートの未置換が残っています。launcher を手で直さず、setup を流し直すか、人に聞きます |
| `wrapper-launcher-contract` | launcher の起動方法が契約と違います (shell 経由になっている等)。手で直さず、人に聞きます |
| `claude-hooks-json`、`codex-hooks-json` | hook 設定の JSON が読めません。ファイルの先頭と末尾を見て、壊れた箇所を人に示します。Windows では `>>` で書いた UTF-16 のファイルでないかも見ます (§1) |
| `claude-hook:<コマンド>`、`codex-hook:<コマンド>` | その hook が設定に無い、または形が違います。`.claude/settings.json` / `.codex/hooks.json` が setup の出力のままか、`git diff` で確かめます |
| `portable-hook-paths` | harness を呼ぶ hook が `.ut-tdd/bin/ut-tdd.mjs` 以外の場所を指しています (絶対パス、環境変数など)。手で直さず、人に聞きます |

**手順 2: エラーコードを表で引く**

setup や launcher の標準エラー出力に、`consumer_runtime_...` または `identity_repository_unbound` が出ていれば、次の表で引きます。§5 の表に同じコードがあるものは、そちらを優先します。

| コード | 主な原因 | 確かめること |
|---|---|---|
| `consumer_runtime_anchor_mismatch` | `--expected-consumer-digest` が `sha256:` + 64 桁の形でない、`<版>.consumer.sha256` が読めない、またはその SHA-256 が anchor と違う。`--consumer-runtime-release` と `--expected-consumer-digest` の片方だけを指定した場合にも出る | release notes の anchor を一字ずつ照合する。2 つのフラグを両方付けたか確かめる。anchor を asset 側に合わせて変えない |
| `consumer_runtime_asset_set_mismatch` | asset のフォルダが読めない、5 つの asset と名前が違う、またはサブフォルダがある | フォルダに 5 つだけがあるか `ls` で確かめる |
| `consumer_runtime_checksum_invalid` | `<版>.consumer.sha256` の形が違う (2 行 + 末尾の改行ではない) | ダウンロードが壊れていないか。取り直しは人に確認する |
| `consumer_runtime_digest_mismatch` | asset の中身が、checksum に書かれた SHA-256 と違う (ダウンロードの破損、または改ざん)。導入後の launcher が出す場合は、実行中の runtime の digest 不一致 | asset を取り直すかどうかは人に確認する。同じ asset で再試行しない |
| `consumer_runtime_schema_invalid` | `<版>.consumer-runtime.json` が JSON として読めない、または schema が違う | ファイルが途中で切れていないか |
| `consumer_runtime_identity_mismatch` | Release tag が `v<SemVer>` でない、またはファイル名の版と runtime 文書の版が一致しない | 異なる版の asset を混ぜていないか。Release tag に `v` 接頭辞があるか確認する |
| `consumer_runtime_self_digest_mismatch` | 実行した `<版>.ut-tdd.mjs` が、runtime 文書の digest と一致しない。ファイル名が `<版>.ut-tdd.mjs` の形でない場合にも出る | 入口のファイル名を変えていないか。asset を取り直すかは人に確認する |
| `consumer_runtime_update_unsupported` | linked worktree で、main と違う版の runtime が入っている (§3) | main の版へ切り替えるには、`setup --worktree <path>` に `--update` を付ける。既存の runtime を消さない |
| `consumer_runtime_receipt_mismatch` | 入っている runtime が、この repository・この版の記録と合わない | folder を移動・複製した場合は、同じ版の asset で導入コマンドを流し直す (§3)。それでも出るときは `.ut-tdd/` を手で触らず、人に聞く |
| `consumer_runtime_absent` | launcher が参照する activation pointer (`.ut-tdd/runtime/activation/active.json`) が無い | `.ut-tdd/runtime/` があるか。無ければ setup が終わっていないので、手順 3 に進む |
| `consumer_runtime_resolution_denied`、`consumer_runtime_external_path` | runtime の場所の解決が拒否された (repository の外を指している、またはリンク等) | `.ut-tdd/` の中にシンボリックリンクや junction が無いか見る。消さずに人に報告する |
| `consumer_runtime_permission` | runtime のファイルへの権限が足りない | 権限を変える前に、人に聞く (手順 4) |
| `consumer_runtime_indeterminate`、`consumer_runtime_install_failed`、`consumer_runtime_lock_cleanup_incomplete` | 導入・切り替えの途中で状態を確定できなかった | 同じコマンドを繰り返さず、標準エラー出力の全文を人に渡す |
| `identity_repository_unbound` | origin remote が無い | §5 の表のとおり。`git remote add origin <url>` の `<url>` は人に確認する |

**手順 3: 表に無いとき、何を確かめるか**

次を順に実行し、結果を控えます。どれも読み取りだけです。

1. `node -v` が 24 系か、`git --version` が通るか (§0)。
2. `git rev-parse --show-toplevel` と `git remote -v` — 導入先の repository で、origin があるか。
3. `ls .ut-tdd; ls .ut-tdd/bin; ls .ut-tdd/runtime` — setup がどこまで書いたか。bash と PowerShell のどちらでもこの形で実行できます。無いディレクトリがあっても次へ進むので、エラーになった行も控えます。
4. `node .ut-tdd/bin/ut-tdd.mjs status` — 先頭に `mode:` が出るか。
5. `git status --short` — setup が作ったファイル以外の変更が混ざっていないか。

出力のうち、エラーコード・標準エラー出力の全文・上のコマンドの結果を揃えて、[README のバグ報告](../../README.md#-バグ報告) の手順で知らせてください。

**手順 4: ここで止まって人に聞く線引き**

次に当たったら、回避せずに作業を止めて、状況を人に伝えます。

- **上書きの確認** (`上書きしますか？ [y/N]`) — 既存のファイルを失う操作です。`y` を自分で答えず、別の手段で上書きして押し切りません (§4)。
- **権限** — `consumer_runtime_permission`、書き込み拒否 (`EACCES` 等)。`chmod`・管理者権限での再実行・所有者の変更をしません。
- **secret・認証情報** — API キー、トークン、`gh` や provider のログインが要る場面。値を取得・入力・記録しません (§0)。
- **asset の検証不一致** — `consumer_runtime_anchor_mismatch`、`consumer_runtime_digest_mismatch`、`consumer_runtime_checksum_invalid`、`consumer_runtime_self_digest_mismatch`。anchor や checksum を asset に合わせて書き換えません。asset の取り直しも、人が anchor を確認してからにします。
- **`.ut-tdd/` と、setup が作ったファイルの手編集・削除** — runtime や状態が壊れる原因になります。
- **origin の URL と、チームの指定** (`--tl-team` など) — 値は人が決めます。推測で入れません。

## 6. 次の一歩

- `node .ut-tdd/bin/ut-tdd.mjs status` — いまの実行モードと、未完了の作業を確認する
- `node .ut-tdd/bin/ut-tdd.mjs task classify --text "..."` — 着手する前に、作業の難しさを分類する
- `node .ut-tdd/bin/ut-tdd.mjs handover` — セッション間の引き継ぎを作る
- ハーネス自体を開発・検証する場合は、Pack を clone して `npm ci` のあと、`node src/cli.ts <command>` を使います
