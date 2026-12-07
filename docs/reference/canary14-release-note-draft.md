# v0.2.0-canary.14 リリースノート (下書き)

> 状態: **下書き (準備段階)**。公開する SHA (7b940008) の受入 (pack-release-runbook.md §2〜§6) の実測値を、#2220 のコメントから記入しました。公開は、PO 決定 (#530 の 2026-12-04 control コメント、#2220) の条件をすべて満たしてからです。まだ公開していません。構成は `canary11-release-note-draft.md` に合わせています (版ごとに 1 ファイル)。

- tag: `v0.2.0-canary.14` (prerelease。`latest` は変えません)
- 主題: guard 登録の移行修正と、canary.12 / 13 / 14 の主題の一部 (積み上げ式。canary.12 と canary.13 は公開しなかった版で、欠番です)
- 固定した source の SHA: 7b9400087131b194ade1bbb22e91e141089c0093
- C1 (Pack の commit) の SHA: 83ec08a3bc0408241aa7ebbd7a84a1c493f99b2c
- C2 (`release/` の manifest) の SHA: a303742f81408bd52cea82081df2bc6af46f34f9
- 直前の Pack main の SHA (`c2-manifest --previous`): 6e20b95bcb4b90023e44935af0ab6dd8459d2add
- ビルド入力の件数: 52 件 (`pack-release-runbook.md` §4.1 の照合で、全件 `ok` であったこと)

## 公開の条件 (PO 決定 2026-12-04、#530 / #2220)

次の 4 つをすべて満たさない場合、canary.14 は公開せず欠番にして、主題を canary.15 に積みます。

1. 公開する SHA から作った pack で、canary.11 からの in-place 更新の setup-smoke が 23/23 になること。22/23 以下なら公開しません。
2. 公開する head で harness-check が Green であること。
3. 部分合格の AC は、部分合格のとおりに記録すること (「合格」と書かない)。
4. この release note に、物理 E4 と CI での in-place 版上げが「未検証」であると明記すること (下の「未検証」)。

## 変更点

> **公開直前に作り直す (列車方式)**: 公開時には、canary.11 の source SHA から、固定した source の SHA までの `git log --first-parent --merges` で、同乗した変更の一覧をこの節の後ろに足します。以下は、`origin/main` (2026-12-04 時点、`d2ec070f4`) の merge 済み PR で確認できたものだけを書いています。issue の close は各 closing review の後なので、ここでは PR で示します。

### 版上げが、公開済みのすべての guard 登録を現行の登録へ書き換えます (#2091)

canary.11 の予行では、その場の版上げの後も、既存の環境の guard の timeout が 5 秒のまま残る問題がありました。canary.11 で標準の登録を移行しましたが、公開済みの登録の形はほかにもあったため、canary.14 では公開済みのすべての登録を対象にします。

- 版上げは、公開済みの guard 登録をすべて、現行の登録へ書き換えます。利用者が書いた entry と、その範囲の外の bytes は変わりません。実装: #2200 (merge commit: `58ce378ce`)。契約: #2203 (merge commit: `abae77d6c`)。
- canary.8 以降の agent-guard の `statusMessage` も、timeout の移行で認識します: #2140 (merge commit: `4bb867843`)。

### 人の操作なしの受入 (FR-085 / AC-101 の (b)(c)、#2067)

- (b) 登録どおりの timeout で hook を起動し、時間切れで process tree ごと終了させ、判定を `onFailure` から導きます (`src/acceptance/hook-host-runner.ts`)。
- (c) L12 の受入文書に、人の操作を前提にする手順を書くと、文書の検査が fail します (`src/lint/acceptance-human-step.ts`)。
- 実装 (Green): #2103 (merge commit: `8b9ef1a69`)。L12 の受入文書の是正と lint の登録: #2155 (merge commit: `d6f895e6f`)。
- **AC-101 は (b)(c) のみの部分合格です。(a) (物理 E4) は未検証です。**

### release harness による開発 (FR-071 / AC-084、動的検査のみ)

- 使い捨ての consumer で、hook・gate・guard の判定に release harness だけが使われ、開発中のコードが読まれないことを動的に検査します (U-RELDEV-002〜006)。launcher の終了符号 78 と spawn error は、guard で exit 2 (block) に写します。
- 実装 (slice A の Green): #2154 (merge commit: `433781863`)。
- **AC-084 は動的検査 (U-RELDEV-002〜006) のみの部分合格です。CI での canary.10 からの in-place 版上げ (slice B) は未検証で、canary.15 へ送りました。**

### 滞留の検出 (FR-083 / AC-099、#2093 / #2108)

- 滞留を、担当 lane と経過時間つきで検出します。実装 (Green): #2109 (merge commit: `318578cd5`)。滞留の読み込みと session 開始時の表示: #2157 (merge commit: `d020611d5`)。

### 落とす前の自動修正 (FR-084 / AC-100、#2074)

- `ut-tdd autofix` を実装しました。整形だけの違いを自動で直し、直せない違反だけを fail にします。実装 (Green): #2110 (merge commit: `ea6575bcf`)。
- **CI 側 (`autofix --check --base`、L7 020(b)) の step は、`.github/workflows` に配線されていません (2026-12-04 時点)。** 配線する PR (#2224) は、公開する head (7b940008) に入りません。canary.14 では AC-100 を**部分合格**とします (純関数・CLI・pre-push までは合格で、CI の step (#2224) は canary.15 に回します)。

### CI の分割 (FR-064 / AC-077 の G1、#2072 / #2178)

- 純関数 (`deriveUnitSelection` ほか) と、実 workflow の構造の検査です。軽量単位 (`harness-check-pr-discipline`、`harness-check-static`) が失敗したときは、重い単位を起動しません (needs 方式)。`pull_request` 以外の event は、全単位を回します。選択の有効化はしていません (実行する単位は常に全 6 つです)。
- 実装 (Green): #2183 (merge commit: `b9394a0be`)。Linux の検査を責務ごとのジョブに分けた変更: #2019 (merge commit: `fbfb6c786`)。
- **AC-077 は G1 のみの部分合格です。実 CI での 021 / 022 (G2、#2179) は未検証で、canary.15 へ送りました。**

### ロードマップの正本 (FR-081 / AC-097、#2084)

- ロードマップの正本を読み込み、不正な正本を静的な検査が落とします。実装 (Green): #2153 (merge commit: `43e72e071`)。

### 派生一覧の再生成 (FR-080 / AC-096、#2159)

- `ut-tdd regenerate` を実装しました。`ut-tdd regenerate --check` は、派生物の手編集を再生成との差分として検出し、fail を返します。再生成のコマンドは 1 本です。CI での fail は、下の CI の step を配線するまで成立しません。実装 (Green): #2162 (merge commit: `d72dde9b9`)。
- **CI の step (`regenerate --check`) は、`.github/workflows` に配線されていません (2026-12-04 時点。#2162 で延期)。** そのため、「手編集で CI が fail」は未達です。canary.14 では AC-096 を部分合格とします (純関数・CLI・登録簿までは合格で、CI の step は canary.15)。L6 の文言どおりに配線すると、検査器が CI の分割 (FR-064) の正規の式も違反にするため、L6 の改訂が先に要ります (#2159 の control コメント)。

## 未検証

次の 2 つは、canary.14 では**検証していません**。合格とは読まないでください。

- **物理 E4 (AC-101 (a))**: 版の切り替えをまたいで同じ session が続き、人の操作なしで完了すること。runner の実装は merge 済みですが (#2185、merge commit `ee9cbc99c`)、公開した asset を使った実機での確認は、公開後の受入 (#2163) です。
- **CI の step の配線 (AC-096 の `regenerate --check`、AC-100 の `autofix --check --base`)**: 上の各節のとおり、配線 PR が merge されなければ未検証ではなく未達で、canary.15 で扱います。
- **CI での in-place 版上げ (AC-084 の slice B)**: CI で canary.10 から現行への in-place の版上げが成功すること。canary.15 で扱います (#2169 / #2172 / #2131)。

## canary.15 へ送ったもの (PO 決定 2026-12-04、README 版2.12)

- AC-084 のうち、CI での canary.10 からの in-place 版上げ (FR-071 slice B、#2169 / #2172 / #2131)
- AC-098 (FR-082、#2082 / #2151 / #2125): `ut-tdd roadmap next`
- AC-077 の G2 (実 CI での 021 / 022、#2179)

## 既知の制限

- release asset から入れた環境では、`ut-tdd status` の更新通知が動きません (#867)。新しい版は Pack の Releases を Watch して知ってください。
- **linked worktree は版上げの対象外です** (#2018)。main を上げても、linked worktree は旧版のまま動きます。
- canary.6 以前の環境は、「新しい clone へ入れ直す手順」を使ってください。canary.7 より前の launcher との互換は試していません。
- 動作保証は Windows だけです。macOS は検証していません。Linux / WSL2 はベストエフォートです (#928)。
- 上の「未検証」の 2 件。

## canary.11 から上げる手順 (その場の版上げ)

canary.11 は、main root でのその場の版上げに対応しています。canary.14 へは、次の手順で上げます (詳細は `docs/reference/setup-guide.md` §3)。

1. canary.14 の asset 5 つだけを、**新しく作った空のフォルダ**に置きます。
2. **main root** で、次を実行します (linked worktree では実行しないでください)。`<consumer anchor>` は、下の表の値です。

   ```sh
   node <フォルダ>/v0.2.0-canary.14.ut-tdd.mjs setup --solo --consumer-runtime-release <フォルダ> --expected-consumer-digest <consumer anchor>
   ```

3. `node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke` が `OK (checked=23, failed=0)` になることを確かめます。

launcher は書き換えません。canary.11 の launcher はそのまま使えます (公開する SHA の受入で、`.ut-tdd/bin/ut-tdd.mjs` の sha256 は更新の前後で同じ であることを確かめました)。

### リハーサルの結果 (#2220 のコメント)

**リハーサル**として、canary.11 の環境を `d2ec070f4` からの pack でその場で上げ、`doctor --setup-smoke` が 23/23、005B が PASS でした。その後、**公開する SHA (7b940008) の pack で同じ受入を再実測し**、公開の条件 1 と 2 を満たしました (#2220 の最新コメント。証跡は `C:/dev/ut-c14-work-20261204/pub-7b940008/`)。下の表は、その実測値です。

| 項目 | 結果 |
|---|---|
| `doctor --setup-smoke` (canary.11 から in-place) | **23/23** (`checked=23, failed=0`)。rollback 後も 23/23 (23/23 が条件。22/23 以下なら公開しない) |
| `.claude/settings.json` の差分 | PreToolUse の 2 hook (agent-guard / work-guard) の inline resolver の更新だけ。hook は 7 本のまま。rollback 後の settings は、更新前と `cmp` で一致 (guard 登録の移行だけであること) |
| 005B (in-place で上げた consumer) | ok (trials 16 件。forced timeout を全 guard で観測) |
| 公開する head の harness-check | main の harness-check は 7b940008 で **success** (Green が条件) |
| 旧 pointer への戻し | 旧 pointer に戻した後も `status` が動き、setup-smoke 23/23 |

## 戻す手順 (rollback)

戻す手順は、正式には定めていません (#481)。旧版の bundle は消えずに残るため、捨てる fixture では次のように戻せます (リハーサルで確かめる範囲です)。

1. 上げる前に、`.ut-tdd/runtime/activation/active.json` と `.claude/settings.json` を保存しておきます。
2. 戻すときは、`active.json` が read-only (0444) なので、`rm -f` で消してから、保存した bytes を戻します。

   ```sh
   rm -f .ut-tdd/runtime/activation/active.json && cp <保存した active.json> .ut-tdd/runtime/activation/active.json && cp <保存した settings.json> .claude/settings.json
   ```

3. 旧版の `node .ut-tdd/bin/ut-tdd.mjs status` と `doctor --setup-smoke` が動くことを確かめます。

公開した版を取り下げる場合は、Pack の release を prerelease のまま残し、`latest` を変えない運用で、新しい版 (canary.15) に積みます。

## リハーサルと公開の手順

手順は `canary11-release-note-draft.md` の A〜E と同じです (版の文字列と asset 名を canary.14 に読み替えます)。canary.14 で変わる点だけを書きます。コマンドは Git Bash で、1 つずつ実行します。`doctor` は実行しません。

- **A (前提の確認)**: 前提の merge は、上の「変更点」の PR です。公開する source の SHA の harness-check が Green であることを確かめます (A4 の `gh run list`)。Green でなければ止めます。
- **B (Pack を作る)**: 変更ありません。ビルド入力の照合 (B3) は、全件 `ok` が条件です。
- **C (公開前の受入)**: C1 (canary.11 から in-place で版上げ) の `doctor --setup-smoke` が `checked=23, failed=0`、C1b (005B) が PASS、C2 (旧 pointer への戻し) が動くことが条件です。C1 の fixture は、canary.11 を入れた git repository にします。**22/23 以下なら公開せず、canary.14 を欠番にします。**
- **D (公開)**: PO の公開の承認 (取り消せない操作のため、自動化しません)。承認後に、`--prerelease` かつ `--latest=false` で作り、ダウンロードし直して 5 asset の sha256 を照合します。
- **E (公開後の受入)**: Windows での新規導入で 23/23。物理 E4 (AC-101 (a)、#2163) は、公開後の受入として実施し、結果を記録します (実施するまで「未検証」のままです)。

## 5 つの asset と sha256

| asset | sha256 |
|---|---|
| `v0.2.0-canary.14.tar.gz` | `6354b9477f31b67bacdb5e0505941191c14b8154dfbf6ac8a8166ab293edf82b` |
| `v0.2.0-canary.14.tar.gz.sha256` | `f61ab8407947ad7f0ad8d0d0ac3c0b397870a8582d88734d886b2e8e3d630e72` |
| `v0.2.0-canary.14.ut-tdd.mjs` | `3a695ee91f2a57ba3b59aa4e333a21feaeb9d5bd49ff2ac5c65334c2e6e32a3e` |
| `v0.2.0-canary.14.consumer-runtime.json` | `8690d7ee9e27996b3210af45500a0bcde42ddb26d14fb1941e1e43ddecbf85ab` |
| `v0.2.0-canary.14.consumer.sha256` | `13303317072cd59efddada051cbdeb16aae19d0a89237eb2d475aed3726796b9` |

consumer anchor (`sha256:...`): `sha256:13303317072cd59efddada051cbdeb16aae19d0a89237eb2d475aed3726796b9` (`package` の JSON の `consumerAnchorDigest`。`sha256:` を付けた形で `--expected-consumer-digest` に渡す。`consumer.sha256` の sha256 と同じ値)
