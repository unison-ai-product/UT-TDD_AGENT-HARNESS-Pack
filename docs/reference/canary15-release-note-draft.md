# v0.2.0-canary.15 リリースノート (下書き)

> 状態: **公開済み (2026-12-07、PO 承認 14:55 JST)**。公開した release: https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS-Pack/releases/tag/v0.2.0-canary.15 。固定した source の SHA (0f9c7753) で公開前の受入 (pack-release-runbook.md §2〜§6) を行い、公開の条件をすべて満たしてから公開しました。受入の結果は #2236 のコメントにあります。Pack の PR (unison-ai-product/UT-TDD_AGENT-HARNESS-Pack#45) は公開の時点で未 merge で、merge は control が別途行います (tag は C2 に付けています)。構成は `canary14-release-note-draft.md` に合わせています (版ごとに 1 ファイル)。
>
> merge されていない PR の内容は、「入った」と書きません。#2240 / #2241 は、公開する SHA (0f9c7753) の時点で open のままで、canary.15 には入っていません。

- tag: `v0.2.0-canary.15` (prerelease。`latest` は変えません)
- 主題: 記録の版互換 (FR-079)、canary.14 から送った 3 件、CI の step の配線 (AC-096 / AC-100)。実際に入ったものは、下の「変更点」の各節の状態で確かめてください
- 固定した source の SHA: `0f9c7753758552d160b6f496078d28c3e2210992` (#2232 の merge commit `efd9e98ab` と #2224 の `e8de1c457` を含む)
- C1 (Pack の commit) の SHA: `1f9cc3f7a7e1fee889117db2906b8af30754c6cb`
- C2 (`release/` の manifest) の SHA: `f8329811de0fcc4b6c1caadf9daa1e75bae7f104` (release id `rel-sha256:4ecbb984274c0894e42b7f2d5b0e0f95d6f7003d40802dc913e355ebe5f4f029`)
- 直前の Pack main の SHA (`c2-manifest --previous`): `076e5ca29794b95b9ec709baff67fc792264ec6b`
- ビルド入力の件数: 52 件 (`pack-release-runbook.md` §4.1 の照合で、全件 `ok` であったこと)
- 版の文字列: `package.json` の `version` は `0.2.0-canary.1` のままです (U-RELVER-001 が固定。canary.8 以降、版ごとの bump はしていません)。公開版の識別は tag (`--tag v0.2.0-canary.15`) で行います。

## 公開の条件 (2026-12-07 に control が確定、#2236)

公開の条件は、2026-12-07 に control が advisor (claude-fable-5-2、12/7 12:00 頃の progress 相談) の推奨で確定しました。PO は 12/7 に「進行判断を PO に上げるな」と指示済みのため、PO 承認ではなく control 決定として記録します (高影響境界には該当しません)。同じ内容を #2236 にコメントで記録しました。

1. 公開する SHA から作った pack で、canary.14 からの in-place 更新の setup-smoke が 23/23 になること。22/23 以下なら公開しません。canary.11 からの更新の確認は条件に含めません (12/4 のリハーサルでは canary.14 / canary.11 / canary.10 のいずれからも 23/23 でした)。
2. 公開する head で harness-check が Green であること。
3. 部分合格・未検証の AC は、そのとおりに記録すること (「合格」と書かない)。
4. この release note に、物理 E4 が「未検証」であると明記すること (下の「未検証」)。
5. 受入が 19:00 JST の go/no-go までに揃わなければ canary.15 は欠番とし、期限は延ばしません。

## 出口 AC の結果 (README 版2.14 の canary.15 の行)

結果の欄は、公開する head で確かめた値だけを書きます。確かめていないものは「未検証」です。12/7 朝の状態は参考です。

| AC | 内容 | 2026-12-07 朝の状態 | 公開時の結果 |
|---|---|---|---|
| AC-095 (FR-079) | 記録の版互換 (a)〜(e) | 判定の実装 (#2248) と単体検証の記録 (#2253) が main にある。更新機構への配線 (#481)、実機検証と旧形式の読み取り (#961)、実登録簿の検査 (#2252) は未完了。部分 | **部分合格** (判定の単体検証まで。#481 / #961 / #2252 は canary.16 へ) |
| (出口外) 再編のリハーサル | canary.15 の出口外 (#2196 の PO 決定 C')。工程④の凍結の入口条件へ移った | - | 対象外 |
| AC-084 slice B (FR-071) | CI での canary.10 からの in-place 版上げ | 12/4 に PR head で両 OS が pass、12/7 に main へ merge し main の push でも両 OS が success (下の節に事実を記載) | **合格** (control 判定 2026-12-07。12/4 に PR head で両 OS green、main への merge は 12/7。下の節を参照) |
| AC-098 (FR-082) | `ut-tdd roadmap next` | #2228 (slice 1) は merge 済み。取得の層 (#2241、head `956e4489`) は 12/7 13:00 JST 時点で open。CI は全 success で CLEAN だが未 merge。部分 | **部分合格** (slice 1 のみ。取得の層は未実装。canary.16 へ送る。canary.14 → 15 → 16 の 2 回目の持ち越し) |
| AC-077 G2 (FR-064) | 実 CI での 021 / 022 | #2240 (head `fc8e6675`) は 12/7 13:00 JST 時点で open。CI 実行中で未 merge。未達 | **未達** (canary.16 へ送る。canary.14 → 15 → 16 の 2 回目の持ち越し) |
| AC-096 の CI step (FR-080) | `regenerate --check` の CI での fail | 設計 (#2230) は merge 済み。配線 (#2232) は 12/7 12:59:34 JST に merge 済み (merge commit `efd9e98ab0bf2f2251bb70f851b7cb853b444c8d`、全 CI success、run 47743407037)。13:00 JST の締めに間に合った | **合格** (公開する SHA `0f9c7753` は #2232 の merge commit `efd9e98ab0bf2f2251bb70f851b7cb853b444c8d` を含む。確認済み) |
| AC-100 の CI step (FR-084) | `autofix --check --base` の CI の step | #2224 が main に merge 済み (`e8de1c457967f2a20793dd482680ca8ff454a510`) | **合格** (公開する head `0f9c7753` は `e8de1c457` を含み、その head の harness-check は success (run 47753579064)) |

## 変更点

> **列車方式**: canary.14 の source SHA (`7b9400087131b194ade1bbb22e91e141089c0093`) から、公開する SHA (`0f9c7753`) までの `git log --first-parent --merges` で同乗した変更を、下の「同乗した変更の一覧」に載せました。

### 記録の版互換と rollback の限界 (FR-079 / AC-095、#2098)

- 内容: (a) readable_versions 外の記録は型付きの finding で止まる、(b)(c) 書き込みの版違反は deny、(d) 全記録が新しい readable_versions に入らなければ更新を始めない、(e) rollback できない範囲を更新前に示す。
- 設計と Red は main にあります (#2102 / #2121 / #2128 / #2132)。判定の実装 (Green): #2248 (merge commit `06f3c7fb33b98dea56018d60d0684e451ab3bd9a`)。(a)〜(e) の判定の単体検証は Linux・Windows の CI で通過 (run 47281681740)。単体検証の結果と残る受入の記録: #2253 (merge commit `84d4344058973e68669f38afd7cf080ef47b7c2a`)。更新機構へ配線する L6/L7 契約: #2242 (merge commit `44ba6ab84`)。
- 残り: 更新機構への配線 (#481)、自己導入での実機検証と旧形式の読み取りの確認 (#961)、実登録簿の検査 (#2252)。
- **これらが公開する head に入らなければ、AC-095 は「部分合格」と書きます (判定の単体検証まで)。**

### CI での in-place 版上げ (FR-071 / AC-084 slice B、#2066 / #2169 / #2131)

- CI で canary.10 から現行への in-place の版上げを検査する workflow (`release-upgrade.yml`、Linux と Windows) です。
- workflow 本体: #2233 (merge commit `5da15d4b64c33ff7d285229e42831d5eea0ea556`、2026-12-07 10:11 JST)。CIUPG-001 の期待 Red (#2216、merge commit `c68c50543`)、CIUPG-006 の oracle 改訂 (#2231、merge commit `e5e3a38615bc516c28dedb2ab75546378e38439e`)、実測 (#2229): merge 済み。
- 事実 (時系列):
  1. 2026-12-04 16:22 JST: PR #2233 の head `09beb99c21681f727916321be6ac09c63c7f2b02` で、run 47286568316 の `release-upgrade` job が ubuntu-latest と windows-latest の両方で pass (#2066 の control コメント)。同じ run の必須 check `harness-check-linux` は doctor の段で失敗しており、#2233 はこの時点で未 merge。control の当日の判定は「両 OS で CI 上の版上げが成功したことは 12/4 中に実測できた。main で常時実行される状態にはまだなっていない」。
  2. 2026-12-07 10:11 JST: #2233 を main に merge (`5da15d4b6`。最終の PR head は `07775c23e7`)。その main push の release-upgrade run 47727423668 で ubuntu / windows の両方が success。
  3. #2224 合流後の main `e8de1c457` の push の release-upgrade run 47731685971 でも両方 success。
- PO 決定 (#530 の 2026-12-04 午後のコメント、README 版2.14) は、「今日 (12/4) 中に Linux と Windows の両方で green にならなければ canary.15 では『未達、CI 上の実行は未検証』と記録して canary.16 へ移す。今日 green になれば canary.15 で合格とする」です。
- **判定 (control 決定 2026-12-07、advisor claude-fable-5-2 の推奨に基づく): 合格。** 根拠は #2233 の merge 時点の PR head `07775c23e77f4f2965d7273a1114808856887bd0` です。この head の全 16 check が 2026-12-04 17:02 JST までに pass しました (release-upgrade run 47290250102 の ubuntu job 144896652954 / windows job 144896653434、harness-check run 47290250017)。表記は「12/4 に PR head で両 OS green、main への merge は 12/7」とします。main push の run 47727423668 は補足の証跡で、判定の根拠ではありません。
- 上の事実 1 の `09beb99c` の記録 (linux の必須 check が fail) は、後の head `07775c23e7` で解消した途中の状態です。job は canary.10 の pin (asset 5 件)、setup-smoke 23/0、同じ consumer root での in-place 版上げ、active.json が新しい世代を指すこと (CIUPG-003〜006) を確かめます。

### 次の作業の選定 (FR-082 / AC-098、#2082 / #2151 / #2125)

- `ut-tdd roadmap next` の純粋関数と `--lane` の検証 (slice 1、#2228): merge 済み (merge commit `fe6426d3e142b68bba2b07b1f88a12385997d3ac`)
- 取得の層 (#2125 の schema_version と保存構造): #2241 は 12/7 13:00 JST 時点で open (head `956e4489`、CI は全 success、未 merge)。
- **取得の層が入らなければ、AC-098 は部分合格です。「同じ入力で同じ 1 件と理由を出す」を全体として「合格」とは書きません。**

### CI の分割 (FR-064 / AC-077 の G2、#2179)

- 実 CI での 021 / 022 です。期待件数の取得方式の設計: #2256 (merge commit `ca60caf12`)。実 CI の実行記録と期待を集約の受け入れへ供給する実装: #2240 は 12/7 13:00 JST 時点で open (head `fc8e6675`、CI 実行中、未 merge)。
- **G2 が確かめられていなければ、AC-077 は G1 のみの部分合格のままで、G2 は未達です。**

### 派生一覧の再生成の CI step (FR-080 / AC-096、#2159)

- `regenerate --check` を CI に配線し、手編集で CI が fail するようにします。設計の改訂: #2230 (merge commit `17c1be22b3b7312882932a5e5ddd54fef93b5495`)。配線: #2232 は 12/7 12:59:34 JST に merge 済み (merge commit `efd9e98ab0bf2f2251bb70f851b7cb853b444c8d`、全 CI success、run 47743407037)。
- 公開する SHA が #2232 の merge commit を含めば、AC-096 は合格です (含まなければ公開しません。公開前に確認します)。

### 落とす前の自動修正の CI step (FR-084 / AC-100、#2074)

- `autofix --check --base` を `harness-check-static` に配線しました: #2224 (merge commit `e8de1c457967f2a20793dd482680ca8ff454a510`、2026-12-07 10:51 JST)。起点は pull_request では base の SHA、main への push では `github.event.before` です。設計の記録: #2247 (merge commit `4cfbcdd09`)。
- **公開する head が e8de1c457 を含み、その head の harness-check が Green であれば、AC-100 の CI 側は合格です。** e8de1c457 の push の harness-check (run 47731685921) は success でした (2026-12-07 確認)。

### 再編のリハーサル (#2196): canary.15 の出口外

- canary.15 の出口外 (#2196 の PO 決定 C')。工程④の凍結の入口条件に移りました (README 版2.14、#2243 は merge 済み)。移動表の形式と置き場の草案: #2244 (merge 済み、凍結は別途)。

### 同乗した変更の一覧 (7b940008..0f9c7753、first-parent の merge)

| PR | merge commit | 内容 |
|---|---|---|
| #2223 | `027c8b6d3` | E4 の段の証跡を guard receipt に結び付ける (#2163) |
| #2225 | `bcb312f30` | canary.14 のリリースノート草稿の確定値 |
| #2227 | `4694b2101` | README 版2.13 (roadmap.json の記述と物理 E4 の時期の訂正) |
| #2226 | `ac46ac42b` | E4 の guard の観測の記録 (#2163) |
| #2229 | `0394be4a2` | 現行 5 asset の CI での作り方と所要時間の実測 (#2131) |
| #2228 | `fe6426d3e` | `roadmap next` の純粋関数と `--lane` 検証 (FR-082 slice 1) |
| #2231 | `e5e3a3861` | CIUPG-006 の oracle の改訂 (#2169) |
| #2243 | `749c2e343` | README 版2.14 (再編リハーサルを工程④の入口条件へ) |
| #2239 | `6e87f7c65` | canary.15 リリースノート草稿の追加 |
| #2216 | `c68c50543` | CIUPG-001 の期待 Red (#2172 分割 PR-B) |
| #2230 | `17c1be22b` | FR-080 の CI 配線検査を参照 step に絞る設計 (#2159) |
| #2248 | `06f3c7fb3` | FR-079 の記録の版互換判定の実装 (#2098) |
| #2242 | `44ba6ab84` | 記録の版互換の検査を更新機構へ配線する L6/L7 契約 (#481) |
| #2247 | `4cfbcdd09` | ci-job-split に autofix check と roadmap check の step を記録 (FR-084) |
| #2244 | `5d0df3841` | 移動表の形式と置き場の草案 (#2196) |
| #2256 | `ca60caf12` | AC-077 (i) の期待件数の取得方式 (#2250) |
| #2233 | `5da15d4b6` | CI の in-place 版上げ workflow (#2066 slice B) |
| #2253 | `84d434405` | FR-079 の単体検証結果と残る受入の記録 (#2098) |
| #2224 | `e8de1c457` | 自動修正の検査を CI に配線 (FR-084、#2074) |
| #2255 | `2767af71b` | consumer runtime の rollback 経路の L6/L7 契約 (#481) |
| #2264 | `eecb03882` | E4 receipt の観測区間と拒否文言 (#2163) |
| #2260 | `170045484` | AC-077 (d) の executed_ats の供給元 (#2249) |
| #2257 | `e4c39b54c` | E4 の拒否文言と観測時刻の照合の Red (#2163) |
| #2273 | `08a5b87c0` | #867 の version 表示の設計の改訂 |
| #2261 | `14fd35664` | RSUPG-016 を旧版 Release の再実体化として定め直す (#481) |
| #2232 | `efd9e98ab` | regenerate --check を CI に配線 (FR-080、#2159) |
| #2254 | `ae0aa7831` | codemod と影響範囲の計測の契約 (#2237) |
| #2267 | `45d52d237` | E4 receipt を独立した host 観測に照合する (#2163) |
| #2263 | `d698fdb15` | win32 の directory fsync の許容 (#481) |
| #2245 | `191e1fddb` | roadmap-next の snapshot の形と取得の層の入口 (#2125) |
| #2265 | `0f9c77537` | canary.15 リリースノート草稿の更新 |

## 未検証

次は、canary.15 では**検証していません** (公開時に確かめた結果で、この節を書き直します)。合格とは読まないでください。

- **物理 E4 (AC-101 (a))**: 版の切り替えをまたいで同じ session が続き、人の操作なしで完了すること。guard receipt に初めて対応する公開版を canary.15 とすると、最短の組は旧版 canary.16 → 更新先 canary.17 です (README 版2.13、L12 consumer-runtime-upgrade test-design)。公開直後の受入は、「未実施、provider 起動数 0」と記録します。拒否文言と観測時刻の照合の Red (#2257) は 12/7 12:03 JST に merge 済み (merge commit `e4c39b54c8db21fb6838b22b4b8ba63d0343a07c`) で、物理 E4 自体は未実施のままです。
- 上の表で「合格」と記録できなかった AC: AC-095 (部分合格)、AC-098 (部分合格)、AC-077 G2 (未達)。いずれも下の「canary.16 へ送るもの」を参照してください。

## canary.16 へ送るもの

canary.15 は部分合格として出します (受入 23/23、公開する head の harness-check Green が条件。受入が 19:00 JST の go/no-go までに揃わなければ canary.15 は欠番で、期限は延ばしません)。次の AC は canary.16 へ送ります。

- AC-098 (FR-082、部分): #2228 (slice 1) は merge 済み。取得の層 (#2241) は未実装。**canary.14 → 15 → 16 と 2 回目の持ち越し**です。
- AC-077 G2 (FR-064、未達): 実 CI での 021 / 022 (#2240)。**canary.14 → 15 → 16 と 2 回目の持ち越し**です。
- AC-095 の残り (部分合格): #481 / #961 / #2252。

AC-084 slice B と AC-096 の CI step は合格のため、送りません。

## 既知の制限

- release asset から入れた環境では、`ut-tdd status` の更新通知が動きません (#867)。新しい版は Pack の Releases を Watch して知ってください。
- **導入済み runtime で `ut-tdd --version` が `0.0.0` を表示します** (canary.14 以降で確認、canary.15 でも未修正。#867)。release asset から入れた環境の実行世代の識別 (bundle manifest) には、不透明な `release_id` (`rel-sha256:...`) と `materializer_version` だけがあり、tag (`v0.2.0-canary.N`) を持つ項目がありません。動作・更新には影響なし (canary.15 の候補の asset を新しい consumer に入れて確かめました。`ut-tdd status` の更新の行は `update: check skipped (harness package.json unreadable)` で、誤った更新の案内は出ません。更新通知が動かないことは上の項目と同じです)。公開する SHA の asset で取り直した確認でも同じでした (`--version` は `0.0.0`、更新の行は上のとおり)。
  - 入っている版の確かめ方: `.ut-tdd/runtime/activation/active.json` の `bundle_path` が指す directory の `bundle-manifest.json` の `release_id` を、Pack の公開 tag の `release/manifest.yaml` の release id と照合します。canary.15 の `release_id` は `rel-sha256:4ecbb984274c0894e42b7f2d5b0e0f95d6f7003d40802dc913e355ebe5f4f029` です。導入に使った asset 名と consumer anchor (`--expected-consumer-digest` に渡した値) でも確かめられます。
  - canary.16 で修正予定 (#867)。Windows で確認、他 OS は未検証。
- **canary.7 → canary.11 → canary.14 と上げた環境は、canary.15 への in-place 更新で setup-smoke が 22/23 になります** (#2317、unison-ai-product/UT-TDD_AGENT-HARNESS-Pack#24)。canary.7 由来の agent-guard の登録 (旧い statusMessage、1 つ前の resolver、timeout 60) を、版上げの移行が書き換えないためです。canary.15 では未修正で、canary.16 で修正する予定です。canary.14 を新しく入れた環境からの更新は 23/23 です。
- **linked worktree は版上げの対象外です** (#2018)。main を上げても、linked worktree は旧版のまま動きます。
- canary.6 以前の環境は、「新しい clone へ入れ直す手順」を使ってください。canary.7 より前の launcher との互換は試していません。
- 動作保証は Windows だけです。macOS は検証していません。Linux / WSL2 はベストエフォートです (#928)。
- 上の「未検証」の項目。

## canary.14 から上げる手順 (その場の版上げ)

canary.14 は、main root でのその場の版上げに対応しています。canary.15 へは、次の手順で上げます (詳細は `docs/reference/setup-guide.md` §3)。

1. canary.15 の asset 5 つだけを、**新しく作った空のフォルダ**に置きます。
2. **main root** で、次を実行します (linked worktree では実行しないでください)。`<consumer anchor>` は、下の表の値です。

   ```sh
   node <フォルダ>/v0.2.0-canary.15.ut-tdd.mjs setup --solo --consumer-runtime-release <フォルダ> --expected-consumer-digest <consumer anchor>
   ```

3. `node .ut-tdd/bin/ut-tdd.mjs doctor --setup-smoke` が `OK (checked=23, failed=0)` になることを確かめます。

launcher は書き換えません。canary.14 の launcher はそのまま使えます (公開する SHA の受入で、`.ut-tdd/bin/ut-tdd.mjs` の sha256 が更新の前後で同じであることを確かめました)。

### 公開前の受入の結果 (#2236 のコメント)

| 項目 | 結果 |
|---|---|
| `doctor --setup-smoke` (canary.14 から in-place) | **23/23** (`checked=23, failed=0`)。rollback 後も 23/23 (23/23 が条件) |
| `.claude/settings.json` の差分 | 差分なし (canary.14 で guard 登録は移行済み)。rollback 後の settings は更新前と `cmp` で一致 |
| 005B (in-place で上げた consumer) | PASS (16/16 ok。forced timeout を全 guard で host 経由で観測。`.git/index.lock` は残らない) |
| 公開する head の harness-check | **success** (https://github.com/unison-ai-product/UT-TDD_AGENT-HARNESS/actions/runs/47753579064 の attempt 3) (Green が条件) |
| 旧 pointer への戻し | 旧 pointer に戻した後も `status` が exit 0、setup-smoke 23/23 |

## 戻す手順 (rollback)

戻す手順は、正式には定めていません (#481)。旧版の bundle は消えずに残るため、捨てる fixture では次のように戻せます (リハーサルで確かめる範囲です)。

1. 上げる前に、`.ut-tdd/runtime/activation/active.json` と `.claude/settings.json` を保存しておきます。
2. 戻すときは、`active.json` が read-only (0444) なので、`rm -f` で消してから、保存した bytes を戻します。

   ```sh
   rm -f .ut-tdd/runtime/activation/active.json && cp <保存した active.json> .ut-tdd/runtime/activation/active.json && cp <保存した settings.json> .claude/settings.json
   ```

3. 旧版の `node .ut-tdd/bin/ut-tdd.mjs status` と `doctor --setup-smoke` が動くことを確かめます。

公開した版を取り下げる場合は、Pack の release を prerelease のまま残し、`latest` を変えない運用で、新しい版 (canary.16) に積みます。

## リハーサルと公開の手順

手順は `canary14-release-note-draft.md` と同じです (版の文字列と asset 名を canary.15 に読み替えます)。コマンドは Git Bash で、1 つずつ実行します。`doctor` は実行しません。

- **A (前提の確認)**: 公開する source の SHA の harness-check が Green であることを確かめます (`gh run list`)。Green でなければ止めます。
- **B (Pack を作る)**: ビルド入力の照合 (§4.1) は、全件 `ok` が条件です。
- **C (公開前の受入)**: canary.14 から in-place で版上げした `doctor --setup-smoke` が `checked=23, failed=0`、005B が PASS、旧 pointer への戻しが動くことが条件です。**22/23 以下なら公開しません。**
- **D (公開)**: PO の公開の承認 (取り消せない操作のため、自動化しません)。承認後に、`--prerelease` かつ `--latest=false` で作り、ダウンロードし直して 5 asset の sha256 を照合します。
- **E (公開後の受入)**: Windows での新規導入で 23/23。物理 E4 (#2163) は canary.17 の公開後の受入で、この版では「未検証」のままです。

## 5 つの asset と sha256

| asset | sha256 |
|---|---|
| `v0.2.0-canary.15.tar.gz` | `6eaf4cb6c03a57bfcad992156d12190a6238ac829fee52d976df81b3e51593d2` |
| `v0.2.0-canary.15.tar.gz.sha256` | `86c6765103f8825814eb65cc4a39e5447dba8626674367884903d08e296525ba` |
| `v0.2.0-canary.15.ut-tdd.mjs` | `569f09083b1f66cf549feacf250b6f39d3da8c49d5eca8ffed33d2b9c5be5434` |
| `v0.2.0-canary.15.consumer-runtime.json` | `3a4b0b3eb3de101f95984d24edd61aa567ff761258112e92185122f7a6f15de8` |
| `v0.2.0-canary.15.consumer.sha256` | `61f10f58a982c079c580d8f850fffe2ce0d6168936b0570e3d7ad9fe62feefdd` |

consumer anchor (`sha256:...`): `sha256:61f10f58a982c079c580d8f850fffe2ce0d6168936b0570e3d7ad9fe62feefdd` (`package` の JSON の `consumerAnchorDigest`。`sha256:` を付けた形で `--expected-consumer-digest` に渡す。`consumer.sha256` の sha256 と同じ値)
