# v0.2.0-canary.11 リリースノート (下書き)

> 状態: **下書き (準備段階)**。`<PH-...>` は、依存する PR (005B の runner の PR、#2091 の契約 #2104 と実装 #2101) の merge 後に SHA と番号を入れるだけのプレースホルダです。`<TBD:...>` は、リハーサル (pack-release-runbook.md §2〜§6) の実施後に埋める値です。公開の承認は #530 のコメント 7276064829 に記録済みで、canary.11 の 1 回に限り、同コメントの 4 条件をすべて満たすまで公開しません。まだ公開していません。構成は `canary10-release-note-draft.md` に合わせています (版ごとに 1 ファイル)。

- tag: `v0.2.0-canary.11` (prerelease。`latest` は変えません)
- 主題: guard hook の安定化
- 固定した source の SHA: `<TBD:source-sha>`
- C1 (Pack の commit) の SHA: `<TBD:c1-sha>`
- C2 (`release/` の manifest) の SHA: `<TBD:c2-sha>`
- 直前の Pack main の SHA (`c2-manifest --previous`): `<TBD:pack-main-sha>` (canary.10 の C2 は `0add3fd28a32c4994a2ad2877bfc5e3e64922e39`)
- ビルド入力の件数: `<TBD:build-input-count>` 件 (`pack-release-runbook.md` §4.1 の照合で、全件 `ok` であったこと。canary.10 は 52 件)

## 変更点

> **公開直前に作り直す (列車方式、control の決定 2026-12-01)**: canary.11 は、公開条件がそろった時点の main をそのまま出します。以下の節 (#1909、#1057、#2091) は主題の変更で、公開時には、canary.10 の source SHA (`11864cd3803203d3a04d1abd19affe29c08c3e45`) から、固定した source の SHA までの `git log --first-parent --merges` で、同乗した変更の一覧をこの節の後ろに足します。同乗した変更のうち、受入が間に合わないものは「同梱、受入は次の canary」と明記します。


### hook の read-only な git 呼び出しが `.git/index.lock` を残さなくなりました (#1909)

canary.10 の実機受入 (AT-CANARY-UPGRADE-005、cold 1 回目) で、`work-guard` が timeout で打ち切られたときに `.git/index.lock` が残りました。read-only の git 呼び出しが index を更新しようとして lock を取り、その最中に hook が kill されたためです。

- hook の read-only な git 呼び出しは、共通の helper を通し、`GIT_OPTIONAL_LOCKS=0` を付けて実行します。timeout で kill されても lock を残しません。
- 契約と Red: #2059 (merge commit: `eedde34b77f8fba48d728d3505f62159c6bad19d`)。実装 (Green): #2086 (merge commit: `027af459622b646ab8e800fec2079164c61d4ba9`)。
- 出口の確認 (v4 の梯子): 「hook を timeout で打ち切っても lock が残らない」回帰試験と、「helper の外での git の spawn を拒否する」検査が、どちらも Green であること。

### guard の timeout を 5 秒から、同期的に記録する hook の timeout を 30 秒から、それぞれ 60 秒にしました (#1057)

canary.10 では、負荷のある環境で cold の最初の `Edit` が `work-guard` の 5 秒 timeout に当たりました。guard と、同期的に記録する hook の予算を 60 秒にしました。実装: #2071 (merge commit: `bcd3eaf2f0a6acd85b72e7b4251f4d988ac48351`)。

- 対象: agent-guard と work-guard (5 → 60 秒)、post-tool-use・session summary・SessionStart (30 → 60 秒)。claude-memory-wake (930 秒) と SubagentStop (5 秒) は変えていません。source の開発 repo の SessionStart も 60 秒にしました。
- 実機確認 (Claude Code 同梱の `claude.exe -p`、使い捨て repo): 10 秒止まってから exit 0 する guard は通過し、70 秒止まる guard は約 60 秒で打ち切られて拒否されました (`timed out; blocking because onFailure is "block"`)。

- timeout は fail-close です (guard を素通りする方向の失敗ではありません)。60 秒は、素通りさせずに、遅い環境でも判定を返せるようにするための値です。
- **その場の版上げは、既存の環境の guard の timeout も 60 秒に移行します (#2091 で修正済み。契約 #2104、merge commit `f360ca389a55b0f0fbf7614da5f587eea970eeb8`。実装 #2101、merge commit `c285d44120edc58809da8d7a196176d7ec7e3b19`)。** canary.10 以前に作った環境の `.claude/settings.json` で、版上げが書き換える対象は、旧い標準の guard 登録です。利用者が書いた entry と、その範囲の外の bytes は変わりません。移行の範囲と、移行しない登録の扱いは、契約 #2104 に従います。この修正の前に起きていた、版上げの後も timeout が 5 秒のまま残る問題は、予行 (2026-12-01) で確かめたものです。

## 既知の制限

- release asset から入れた環境では、`ut-tdd status` の更新通知が動きません (#867)。新しい版は Pack の Releases を Watch して知ってください。
- **linked worktree は版上げの対象外です** (#2018)。main を上げても、linked worktree は旧版のまま動きます。
- canary.6 以前の環境は、「新しい clone へ入れ直す手順」を使ってください。canary.7 より前の launcher との互換は試していません。
- 動作保証は Windows だけです。macOS は検証していません。Linux / WSL2 はベストエフォートです (#928)。
- 戻す手順は定めていません (#481)。旧版の bundle は消えずに残ります。

## canary.10 から上げる手順 (その場の版上げ)

canary.10 は、main root でのその場の版上げに対応しています。canary.11 へは、次の手順で上げます (詳細は `docs/reference/setup-guide.md` §3)。

1. canary.11 の asset 5 つだけを、**新しく作った空のフォルダ**に置きます。
2. **main root** で、次を実行します (linked worktree では実行しないでください)。`<consumer anchor>` は、下の表の値です。

   ```sh
   node <フォルダ>/v0.2.0-canary.11.ut-tdd.mjs setup --solo --consumer-runtime-release <フォルダ> --expected-consumer-digest <consumer anchor>
   ```

3. `node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke` が `OK (checked=23, failed=0)` になることを確かめます。

launcher は書き換えません。canary.10 の launcher はそのまま使えます (`<TBD:launcher-check>`: リハーサルで launcher の bytes が変わらないことを確かめた結果を記入)。

## canary.11 より前に使い始めた利用者へ (`.git/index.lock` が残っている場合)

canary.10 以前では、hook が timeout で打ち切られたときに `.git/index.lock` が残ることがありました。git の操作が `Unable to create '.git/index.lock': File exists` で失敗する場合は、次の順で対処してください。

1. **git の process が動いていないことを確かめます。** VS Code の git 拡張、別の端末、ほかのエージェントの作業も含みます。
   - Git Bash: `ps -W | grep -i git`
   - PowerShell: `Get-Process git -ErrorAction SilentlyContinue`
2. git の process が 1 つでも動いている場合は、**lock を消さず**、その処理が終わるのを待ってください。
3. 動いていないことを確かめてから、その repository の lock だけを消します (`git rev-parse --git-dir` は、main root では `.git`、linked worktree ではその worktree 専用の directory を返します。linked worktree の `.git` はファイルなので、`rm .git/index.lock` では消せません)。

   ```sh
   rm "$(git rev-parse --git-dir)/index.lock"
   ```

4. `git status` が成功することを確かめます。

canary.11 に上げた後は、hook の timeout が原因で lock が残ることはありません。上げた後にまた lock が残る場合は、#1909 に報告してください。

## リハーサルと公開の手順 (明朝)

目標は、人の作業が 0 であることです。人が必要な手順には **[人]** を付け、理由を書きます。コマンドは Git Bash で、1 つずつ実行します (負荷の高い環境のため)。`doctor` は実行しません。

共通の変数 (空の作業 directory は、毎回新しく作ります。home の外 (`C:\dev\` の下) に置きます):

```bash
SRC_DIR=/c/dev/ut-canary11-src-<日付>      # 手順 A1 で作る新しい clone
PACK_DIR=/c/dev/ut-canary11-pack-<日付>    # 手順 A1 で作る新しい clone
TAG=v0.2.0-canary.11
OUT=/c/dev/ut-canary11-out-<日付>          # 空の directory
WORK=/c/dev/ut-canary11-work-<日付>        # 空の directory (Pack の外)
```

### A. 前提の確認 (runbook §0〜§2)

1. **前提の merge を確かめます**: #2071 (#1057、merge 済み `bcd3eaf2f`)、#2059 (#1909 の契約と Red)、#1909 の Green PR (#2086)、005B の runner の PR (#2095)、#2091 の契約 (#2104) と実装 (#2101) が、非著者の closing review の PASS の後に merge 済みであること (#2059 は merge 済み)。出口の 2 つ (lock が残らない回帰試験、helper の外の git spawn を拒否する検査) が main で Green であること。未 merge なら、ここで止めます。
   ```bash
   for n in 2071 2059 2086 2095 2104 2101; do gh pr view $n --repo unison-ai-product/UT-TDD_AGENT-HARNESS --json number,state,mergeCommit --jq '"#\(.number) \(.state) \(.mergeCommit.oid)"'; done
   ```
2. **Node と denylist**: `node -v` が `.node-version` と一致すること、`which -a node npm` が home の外であること、`~/.ut-tdd/privacy-denylist.txt` が在って空でないこと (サイズだけ。`cat` しない)。
   ```bash
   node -v; cat .node-version; which -a node npm; test -s ~/.ut-tdd/privacy-denylist.txt && echo denylist-present
   ```
3. **新しい clone** (runbook §1。既存の checkout を使い回さない):
   ```bash
   git clone https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS.git "$SRC_DIR"
   git clone https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack.git "$PACK_DIR"
   cd "$SRC_DIR" && npm ci --ignore-scripts
   mkdir -p "$OUT" "$WORK"   # どちらも Pack の外。§4.1 と C の保存先として、最初の書き込みの前に作る
   git -C "$PACK_DIR" status --short   # 空であること
   ```
4. **source の SHA を固定** (runbook §2)。この 40 桁を全手順で使い、release note の `<TBD>` に書きます。
   ```bash
   git -C "$SRC_DIR" rev-parse HEAD; git -C "$SRC_DIR" status --short
   gh run list --repo unison-ai-product/UT-TDD_AGENT-HARNESS --commit "$(git -C "$SRC_DIR" rev-parse HEAD)" --workflow harness-check --json conclusion,status
   ```

### B. Pack を作る (runbook §3〜§6)

1. **`sync-pack`** (§3): 
   ```bash
   cd "$SRC_DIR" && node src/cli.ts distribution sync-pack --repo-dir "$PACK_DIR" --tag "$TAG" --prune-local --json
   ```
   `ok` が true で、`privacyScan` / `secretScan` の該当が 0 件であること。`--prune-local` が消したのは `release/manifest.yaml` だけです。ビルド入力 (52 件、`pack.buildInputs.count`) は、`sync-pack` が自分で Pack の checkout へコピーします (`src/cli/distribution-pack-sync.ts` の `buildInputPaths`。`copyPlan` には出ません)。手動のコピーは不要で、コピーが bytes を変えていないことは B3 の照合 (全件 `ok`) で確かめます (予行 2026-12-01、runbook §3 の「人が行う」の記述より先に実装されていました)。
   実行 bit は `git add` の後に `git update-index --chmod=+x -- dev/scripts/ut-tdd dev/scripts/git-hooks/pre-push`。
   **コピー後の検査 (runbook §3、予行で手段を固定)**: **B2 の C1 の commit の後、B3 の照合と同じ時点で**実行します (C1 の前は、旧い Pack の HEAD を見るだけで、コピーした候補を検査しません)。次の 2 つがどちらも該当 0 件でなければ、B4 (C2) 以降へ進みません。denylist の照合は `sync-pack` の `privacyScan` が行います (入力に build input を含みます)。
   ```bash
   # (1) 既存の検査 (email の形。denylist は読まない)。cwd は Pack の checkout
   cd "$PACK_DIR" && node "$SRC_DIR/src/cli.ts" privacy-scan check --mode tree --rev HEAD --fail-close     # email=0 であること
   # (2) 固定パターン。一致した行は出さず、件数だけを見る。実在の値はパターンに入れない
   cd "$PACK_DIR" && while IFS= read -r f; do git show "HEAD:$f"; done < "$WORK/build-inputs.txt" | grep -c -i -E 'C:\\Users\\|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|^[A-Z][A-Z0-9_]*(TOKEN|SECRET|PASSWORD|API_KEY)[A-Z0-9_]*=|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}'   # 0 であること (grep の exit 1 が正常)
   ```
2. **C1** (§4): Pack で作業 branch を切り、`nextCommands` の `git add` と `git rm` を実行し (JSON の `pack.nextCommands` から、`add` と `rm` の行だけを取り出して流せます)、実行 bit を付けて commit します。message の末尾に `Source-Commit: <40 桁>` の trailer を書きます。
3. **§4.1 の照合**: runbook §4.1 のコマンドをそのまま実行し、`build-input-oids.txt` の全行と最後の `OK` を記録します。runbook の block の先頭 4 行はプレースホルダの代入なので、`SRC_DIR` `PACK_DIR` `WORK` `C1` を export してから、その 4 行を除いて流します。
4. **C2** (§4): Pack の checkout を cwd にして実行し、`release/manifest.yaml` だけを commit します。
   ```bash
   cd "$PACK_DIR" && node "$SRC_DIR/src/cli.ts" distribution c2-manifest --c1 <C1 の SHA> --tag "$TAG" --previous <Pack main の SHA> --json
   ```
5. **Pack の Draft PR** を出し、Pack の CI を green にします。**公開用の tag は push しません** が、`package` は Pack の checkout の `refs/tags/$TAG` を読む (`resolveTagRevision`、`src/cli/distribution.ts`) ため、**C2 に local の tag を付けてから** B6 を実行します (予行で `tag source revision unavailable` で止まりました)。
   ```bash
   git -C "$PACK_DIR" tag "$TAG" <C2 の SHA>   # local のみ。push しない
   ```
6. **`package`** (§5): 空の出力先で、cwd を Pack の checkout にして実行します。
   ```bash
   cd "$PACK_DIR" && node "$SRC_DIR/src/cli.ts" distribution package --tag "$TAG" --out "$OUT" --json
   ```
7. **sha256 の独立検証** (§6): 別の道具で 5 asset を計算し、producer の JSON と照合します。
   ```bash
   cd "$OUT" && sha256sum v0.2.0-canary.11.* ; cat v0.2.0-canary.11.tar.gz.sha256 v0.2.0-canary.11.consumer.sha256
   ```
   再現性は、別の Pack の checkout (同じ C1 / C2) で `package` を再実行し、5 asset の sha256 が一致することで確かめます (同じ PC なので 5 つとも一致するはずです)。

### C. 公開前の受け入れ (1〜2 は canary.10 と同じ順、3 は 005B)

結果は公開 Issue (#2023 と同じ系列) のコメントに残します。fixture は、受入専用に作って捨てるものだけを使います。

1. **canary.10 の環境から canary.11 へその場で版上げ**: 公開前の asset (`$OUT`) を使います。`$FIX` は新しい空の directory に、canary.10 を入れた git repository (origin に GitHub 形式の URL を付ける。ローカルの bare repository を origin にすると `identity_repository_unbound` で止まります) です。
   ```bash
   cd "$FIX" && sha256sum .ut-tdd/bin/ut-tdd.mjs > "$WORK/launcher-before.txt" && cp .claude/settings.json "$WORK/settings-before.json" && cp .ut-tdd/runtime/activation/active.json "$WORK/active-before.json"
   node "$OUT/v0.2.0-canary.11.ut-tdd.mjs" setup --solo --consumer-runtime-release "$OUT" --expected-consumer-digest <consumer anchor>
   sha256sum .ut-tdd/bin/ut-tdd.mjs | diff - "$WORK/launcher-before.txt" && echo launcher-unchanged
   node .ut-tdd/bin/ut-tdd.mjs status && node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke
   ```
   launcher の bytes が変わらず、`doctor --setup-smoke` が `checked=23, failed=0` であること。`.claude/settings.json` の差分は、**guard の timeout の移行 (5 → 60) だけ**であること (`diff "$WORK/settings-before.json" .claude/settings.json`)。上げた後に `grep -n timeout .claude/settings.json` で、agent-guard と work-guard の timeout が 60 になっていることを確かめます。必要なら canary.7 を入れた fixture でも同じことを行います (canary.10 の AT-CANARY-UPGRADE-001 と同じ)。
1b. **in-place で上げた consumer への 005B (C の 2 の戻しの前に実行する)**: C の 1 の fixture (`$FIX`。tracked な README.md が必要。canary.11 へ上げた直後で、timeout が移行された登録) に対して、次を実行し、PASS であること。戻した後 (canary.10 の登録、timeout 5) の fixture では実行しません。公開の完了条件です (control の決定 2026-12-01、#2091 を canary.11 に取り込んだため)。コマンドは C の 3 と同じです。
   ```bash
   node "$SRC_DIR/dev/scripts/at-canary-upgrade-005b.mjs" --consumer "$FIX" --host "<claude.exe の絶対 path>" --evidence "$WORK/005b-inplace.json"   # 終了コード 0 が PASS
   ```
   (限界は C の 3 に記載のとおりです。)
2. **旧 pointer への手動の戻し (捨てる fixture の中だけ)**: `active.json` は read-only (0444) なので、`cp` の前に `rm -f` で消します (予行で `Permission denied` になりました)。1 の後に、保存した `active-before.json` と `settings-before.json` の bytes で戻し、旧版の `status` と `doctor --setup-smoke` が動くことを確かめます。
   ```bash
   rm -f .ut-tdd/runtime/activation/active.json && cp "$WORK/active-before.json" .ut-tdd/runtime/activation/active.json && cp "$WORK/settings-before.json" .claude/settings.json
   node .ut-tdd/bin/ut-tdd.mjs status && node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke
   ```

3. **`AT-CANARY-UPGRADE-005B` (公開前、control の決定 2026-12-01)**: L12 §4 に合わせ、005B は公開前に、候補 asset (`$OUT`) を入れた使い捨ての consumer で実行します (E の 005 は公開後)。
   - **005B**: `work-guard` と `agent-guard` を登録どおりの argv・env・timeout で直接起動する。通常試行 (cold 1 回、warm 2 回) に加えて、**時間切れを必ず起こす試行を両 guard に各 1 回以上**行う。経過時間が登録 timeout を超えたことを記録し、host と同じ終了処理の後に、(a) 判定が block で message が記録されている、(b) 子 process が終了している (pid の不在)、(c) `.git/index.lock` その他の lock が残らない、の全てを満たすこと。通常試行だけの Green は合格ではありません。
   実行は、PR #2095 (merge commit `eabcfda6eff006fe2f66a5eebd1c5ed478470ee3`、`dev/scripts/at-canary-upgrade-005b.mjs`) の 1 本のコマンドです。登録のままの command・argv・timeout で guard を起動し、時間切れの試行は実際の host (`claude.exe -p`、拡張が同梱する本体) で流して、host の終了処理と block の message を観測します。遅延は `NODE_OPTIONS` の module と環境変数で、対象の guard にだけ注入します (guard は差し替えません)。対象は、**候補 asset を新規 setup した使い捨ての consumer** です (配布される形。timeout は 60)。`$SRC_DIR` はこの PR の merge 後の main の clone です。所要は 10 分前後です (予行: 通常 12 回、範囲内 2 回、host での時間切れ 2 回で約 3.5 分)。
   ```bash
   FIX2=/c/dev/ut-canary11-fix2-<日付>   # 空の directory に、origin に GitHub 形式の URL を付けた git repository と、tracked な README.md を作り、候補 asset で `setup --solo` する
   node "$SRC_DIR/dev/scripts/at-canary-upgrade-005b.mjs" --consumer "$FIX2" --host "<claude.exe の絶対 path>" --evidence "$WORK/005b.json"   # 終了コード 0 が PASS
   ```
   (canary.10 から in-place で上げた consumer への 005B は、C の 1 の直後、C の 2 の戻しの前に実行します。上の C の 1b を参照。)
   予行の実測 (修正前、2026-12-01): canary.10 の consumer の登録 (timeout 5) で、guard 3 種を `spawnSync` で直接起動したところ、この PC では所要が 4.6〜6.6 秒で、5 秒の登録では cold / warm の全 9 回が timeout で打ち切られました (SIGTERM、判定なし)。60 秒の上限では判定が返りました。この結果が、#2091 を canary.11 に取り込む理由です。

### D. 公開 (runbook §7)

1. **[人] PO の公開の承認**。runbook §7 は「公開は PO の承認後です (取り消せません)」と定めています。これは設計・進行の判断ではなく、取り消せない公開操作 (高影響) なので、自動化の対象にしません。ほかの人の作業は、この承認 1 点だけです。
2. 承認後の操作 (control が行う): Pack の PR を merge し、tag を C2 に付け、`--prerelease` かつ `--latest=false` で作ります。
   ```bash
   node "$SRC_DIR/src/cli.ts" distribution release-plan --tag "$TAG" --json   # 確認だけ
   gh release create "$TAG" --repo unison-ai-product/UT-TDD_AGENT-HARNESS-Pack --target <C2 の SHA> --prerelease --latest=false --title "$TAG" --notes-file <本書から作った release note> "$OUT"/v0.2.0-canary.11.*
   ```
3. ダウンロードし直して、5 asset の sha256 が B7 の値と一致することを確かめます (§7.3)。
   ```bash
   mkdir -p "$WORK/dl" && gh release download "$TAG" --repo unison-ai-product/UT-TDD_AGENT-HARNESS-Pack --dir "$WORK/dl" && cd "$WORK/dl" && sha256sum *
   ```

### E. 公開後の受け入れ (3 と 4 は公開後、4 は 005。runbook §8)

3. **Windows で新しい導入**: 新しい空の directory と、GitHub 形式の origin を付けた新しい git repository を作り、公開した asset だけ (E3 でダウンロードしたもの) で導入します。source / worktree / Pack の checkout は参照しません。
   ```bash
   cd "$NEW_REPO" && echo ".ut-tdd/" >> .git/info/exclude
   node "$WORK/dl/v0.2.0-canary.11.ut-tdd.mjs" setup --solo --consumer-runtime-release "$WORK/dl" --expected-consumer-digest <consumer anchor>
   node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke && node .ut-tdd/bin/ut-tdd.mjs status
   ```
   `setup` が exit 0、`doctor --setup-smoke` が `OK (checked=23, failed=0)`、`status` が exit 0 であること。
4. **hook の cold / warm の確認 (`AT-CANARY-UPGRADE-005`、CLI の非対話実行)**: PO の指示 (2026-11-30) で、実機の VS Code の操作は人に求めません。#2023 の control の記録のとおり、拡張が同梱する本体 (`anthropic.claude-code-<版>\resources\native-binary\claude.exe`) を `-p` で直接起動し、公開した canary.11 を入れた consumer で、`Edit` の許可 / 拒否と `Agent` の許可 / 拒否を流します。L12 の合格条件をそのまま適用します。次のどれが欠けても合格に数えません。
   - **005**: 同一の session ID を `--resume` で切替の前後にまたぐこと。切替後に、hook cache と `.ut-tdd/` の生成物を消した状態から cold 1 回 → warm 2 回を、時刻が重ならないよう直列に起動すること。各回で `Edit` の許可 / 拒否と `Agent` の許可 / 拒否が期待どおりの判定と文言で返ること。各回の終了後に `test ! -e .git/index.lock`。各 hook の開始・終了時刻、`claude.exe` の絶対 path と版、argv を記録すること。
   CLI は 4 項目の後に `Stop` の hook (`claude-memory-wake`、timeout 930 秒) の待ちで止まるため、最後の tool result で打ち切ります (上限を置く)。

### 人が必要な手順

| 手順 | 状態 |
|---|---|
| D1 PO の公開の承認 | 承認済み (#530 のコメント 7276064829)。canary.11 の 1 回に限る。同コメントの 4 条件に加え、control の決定 (2026-12-01) の追加条件を満たしたことを確かめてから公開する (取り消せない操作のため)。追加条件: **canary.10 から上書き更新して、guard の timeout が移行されること、と 005B が PASS** |

L12 の `AT-CANARY-UPGRADE-005` は、PO の指示 (2026-11-30、#2023) により、人の VS Code 操作から CLI の非対話実行に置き換え済みです (#2068、merge commit `3257f0946`)。人の作業はありません。L12 §4 は 005 / 005B を公開前に全件 PASS 必須としています。#530 の承認条件 4 は公開前を C の 1〜2 としていますが、control の決定 (2026-12-01) で、**005B を公開前 (C の 3)、005 を公開後 (E の 4)** とします。公開前の範囲が承認条件より強くなりますが、承認の範囲内として扱います。

上記以外の手順には、人の作業はありません。

## 事前に実行できる検査 (ローカル、破壊しないもの)

runbook が「安全で元に戻せる」と明記している dry-run は、`release-plan` (コマンドを出すだけ、実行しない) だけです。version の bump の dry-run や bundle の build の dry-run は、runbook に定めがありません。`sync-pack` は Pack の checkout に書き込み、`package` は出力先に asset を作るため、これらは事前の検査として実行していません。`release-plan` も、準備の段階では実行していません (source の checkout が変更中で、実行すると `.ut-tdd/` の状態を書き得るため)。明朝、A3 で新しい clone を作った後に実行します。

## 5 つの asset と sha256

| asset | sha256 |
|---|---|
| `v0.2.0-canary.11.tar.gz` | `<TBD:sha-tar.gz>` |
| `v0.2.0-canary.11.tar.gz.sha256` | `<TBD:sha-tar.gz.sha256>` |
| `v0.2.0-canary.11.ut-tdd.mjs` | `<TBD:sha-ut-tdd.mjs>` |
| `v0.2.0-canary.11.consumer-runtime.json` | `<TBD:sha-consumer-runtime.json>` |
| `v0.2.0-canary.11.consumer.sha256` | `<TBD:sha-consumer.sha256>` |

consumer anchor (`sha256:...`): `<TBD:consumer-anchor>` (`package` の JSON の `consumerAnchorDigest`。`sha256:` を付けた形で `--expected-consumer-digest` に渡す。`consumer.sha256` の sha256 と同じ値)
