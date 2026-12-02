# v0.2.0-canary.10 リリースノート (下書き)

> 状態: **下書き**。SHA・asset の sha256・consumer anchor は、pack-release-runbook.md §3〜§6 の手順で確定した値を記載しています (最終リハーサルは 2026-11-30 14:08 JST、source `11864cd3`)。AT-CANARY-UPGRADE-005 (実機の VS Code の session) は、公開後に PO が行うため、まだ実施していません。公開は PO の承認後です。まだ公開していません。

- tag: `v0.2.0-canary.10` (prerelease。`latest` は変えません)
- 固定した source の SHA: `11864cd3803203d3a04d1abd19affe29c08c3e45` (tree `9274e72131bf58a4c750a66af7db04211dc6f919`)
- C1 (Pack の commit) の SHA: `ae3dd0e7543ac887e1f9729b381ac17c02167ee9`
- C2 (`release/` の manifest) の SHA: `0add3fd28a32c4994a2ad2877bfc5e3e64922e39`
- ビルド入力の件数: 52 件 (`pack-release-runbook.md` §4.1 の照合で、52 件中 52 件が `ok` でした)

## 変更点

### 版上げを main root でその場で行えるようになりました (#930)

導入済みの runtime を、新しい版の asset で **main root の中で** 上げられるようになりました。新しい clone を作り直す必要はありません。

- 新しい版の asset 5 つで `setup --solo --consumer-runtime-release` を流し直すと、新しい版へ切り替わります。
- 切り替えは、新しい版の検証と bundle の検証がすべて通った後にだけ行われます。切り替えより前に失敗した場合は、旧版がそのまま動きます。切り替えの後の失敗と、復元できなかった失敗は `consumer_runtime_indeterminate` で止まり、どちらの版が動くかは保証しません (setup-guide.md §3)。
- launcher (`.ut-tdd/bin/ut-tdd.mjs`) は書き換えません。
- 版上げのとき、利用者の `.claude/settings.json` にある、canary.7 が生成した 2 つの guard 登録 (`agent-guard` と `work-guard`) だけを新しい形に書き換えます。利用者が書いた entry、ほかの bytes、ファイルの mode は変えません。更新の途中でこのファイルが別に書き換えられた場合は、`consumer_runtime_indeterminate` で止まり、利用者の bytes は保たれます。
- 旧版の bundle は消さずに残ります。
- 同じ版を指定した場合は `already-installed` で終わり、bundle、`active.json`、履歴は変わりません。ただし、まだ書き換えていない旧い guard 登録が `.claude/settings.json` に残っている場合は、その登録だけを書き換えます。この書き換えを確定できなかった場合は `consumer_runtime_indeterminate` で止まります (setup-guide.md §3)。

手順は `docs/reference/setup-guide.md` §3 の「その場で新しい版へ上げる手順」にあります。

### linked worktree からの導入を入口で拒否するようになりました (#2018)

linked worktree の中で `setup --solo --consumer-runtime-release` を実行すると、入口で拒否されます (`worktree_entry_options_invalid`、exit 1)。何も書き込まれません。main root で実行してください。worktree で使う場合は、拒否のメッセージが示す `setup --worktree <worktree の絶対パス>` を使います。

## 既知の制限

- release asset から入れた環境では、`ut-tdd status` の更新通知が動きません (#867)。新しい版は Pack の Releases を Watch して知ってください。
- **linked worktree は版上げの対象外です。** main を上げても、linked worktree は旧版のまま動きます。linked worktree からは版上げできません。worktree の版を main に追従させる手段は、#2018 で扱います。対応の版は、まだ決めていません。
- **canary.7 より前の版から上げる場合は、launcher の互換が確認できていません。** canary.8 と canary.9 の launcher は同一で、互換の条件を満たすことを確認しています。canary.7 については、公開前の Windows のリハーサル (AT-CANARY-UPGRADE-001、2026-11-30 14:08 JST、source `11864cd3`) で、canary.7 の launcher を 1 byte も変えずに使って canary.10 へその場で上げられ、上げた後の `doctor --setup-smoke` が `checked=23, failed=0` になることを確かめました。canary.7 より前の版の launcher との互換は試していません。canary.6 以前の環境では、「新しい clone へ入れ直す手順」を使ってください。
- 動作保証は Windows だけです。macOS は検証していません。Linux / WSL2 はベストエフォートです (#928)。
- 新しい clone へ入れ直す手順は、canary.7 から canary.8 への 1 回の実測だけです (#1879)。

## 版上げの注意

- 版上げの手順、残す旧版、エラーの意味は `docs/reference/setup-guide.md` §3 と §5 を見てください。
- 旧版の bundle は消えません。残す世代数の上限と掃除は、まだ決めていません (#481)。
- 戻す手順は定めていません。切り替え後の起動確認と自動の rollback は #481 で扱います。

## 受け入れ手順

1 と 2 は公開前のリハーサルで確かめます。3 と 4 は公開後に確かめます (3 は公開した asset を使うため。4 は PO が実機で行います)。結果は公開 Issue のコメントに残します。

1. **既存の repository での版上げ (canary.7 から)**: canary.7 を入れた既存の repository で、main root の中で canary.10 の asset を使って版上げします。版上げの前後で launcher の bytes が変わらないこと、`status` と `doctor` が成功することを確かめます。
2. **旧 pointer への手動の戻し (受入担当が、受入専用に作って捨てる fixture の中だけで行う)**: 利用中の repository では行わないでください。L12 AT-CANARY-UPGRADE-002 の隔離 fixture の中で、切り替え後に、保存しておいた旧 `active.json` の bytes で pointer を手で戻し、旧版の `status` と `doctor` が動くことを確かめます。手動の戻し手順は設計で定めていないため、この確認は受入の項目として行います。
3. **Windows で新しい導入 (公開後)**: 新しい空の directory と、origin のある新しい git repository を作り、公開した asset だけで導入します。`setup-guide.md` §1〜§2 の手順で `setup` と `doctor --setup-smoke` を流し、どちらも exit 0 になることを確かめます。手順は `pack-release-runbook.md` §8 のとおりです。
4. **VS Code の session の確認 (公開後、PO)**: 切り替えをまたぐ session で、cold 1 回と warm 2 回の順で hook の判定を確かめます。計測の手順は、受入テスト設計 (AT-CANARY-UPGRADE-005) とセッション開始の順序の設計 (AT-835-008) に従います。

## 再導入の注意

- 版上げを使えないとき (canary.6 以前からの移行、または版上げが失敗したとき) は、`docs/reference/setup-guide.md` の「新しい clone へ入れ直す手順」を使ってください。
- 未 push の commit は、新しい clone を作る前に push してください。
- 古い clone の `.ut-tdd/` (`.ut-tdd/state/` や evidence) は、新しい clone に引き継がれません。新しい clone へ移す方法は検証していないので、移すことは勧めません (setup-guide.md §3)。古い clone は削除せず、別の directory へ移して残してください。

## 5 つの asset と sha256

| asset | sha256 |
|---|---|
| `v0.2.0-canary.10.tar.gz` | `5118399c451cc34f0b7210dc69b2d419d45b6c0cd91535437285b951d0f9d30b` |
| `v0.2.0-canary.10.tar.gz.sha256` | `d6fd517ea8200ce09e53bbf0e25997e71ecbf61b663fda7c324b4023612a0a22` |
| `v0.2.0-canary.10.ut-tdd.mjs` | `ad9976d121ad370f4e2170314f3e7ecb4a6f190f1abaacf7a06b1da99a38a5a5` |
| `v0.2.0-canary.10.consumer-runtime.json` | `1e4187e4826176de04e369da3b7a0a60b21559e55d30c11b58ef9f2d51f3eea4` |
| `v0.2.0-canary.10.consumer.sha256` | `c9976347bbe36376ea819dc514705efacdc7760a0734106dc0a6181c9153c09f` |

consumer anchor (`sha256:...`): `sha256:c9976347bbe36376ea819dc514705efacdc7760a0734106dc0a6181c9153c09f`
