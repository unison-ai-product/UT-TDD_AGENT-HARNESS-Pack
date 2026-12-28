> **正本化済** (PLAN-REVERSE-01 で DISCOVERY-04 dogfood 実績から正本化、2026-06-04)。dev/docs/process は forward/modes/gates の運用正本。規範変更は concept/requirements (上位正本) 先行 → 本 dir へ反映する。

# Reverse 駆動モデル

出典: concept v3.1 §2.5 (9-mode ecosystem) / §2.6.1 signal→mode (`drift`) / requirements v1.2 §1.3 kind=reverse / §1.5 workflow_phase R0-R4 / §3.3 reverse_type 別 skip 判定 / §1.8 role=po(R3) / source process reference (reverse workflow)

---

## 1. 概要

Reverse は **既存コード・設計・契約が不明な状態**から事実を集め、Forward L0-L14 に安全に接続するための逆引きフロー。drift 検出・未知設計の解明・完了実装の文書整合 (fullback) が主な trigger。Discovery 終点・Scrum increment の昇華先 (fullback) としても機能する。

### frontmatter 早見表 (README 台帳より)

| 項目 | 値 |
|------|----|
| kind | `reverse` |
| drive | 専門職継承 (be/fe/fullstack/db/agent、§1.6 V7。逆引き対象 work の専門職) |
| layer | `cross` |
| workflow_phase | `R0-R4` |
| owner | tl (R3 で po) |
| 承認者 | — (R3 全体について po 検証必須) |
| Forward 合流点 | R4 の各 gap を `forward_routing` の既存 5 値で行き先へ送る |

---

## 2. phase / フロー構成

| phase | 名称 | 主な作業 | 必須成果物 | skip 判定 (§3.3) |
|-------|------|----------|------------|-----------------|
| R0 | Evidence Acquisition | 対象 (コード/設計/設定) から証拠収集。**既存テストコードの有無調査 (`has_existing_tests`) + test ファイル一覧**も含む | evidence map (`has_existing_tests` 含む) | — |
| R1 | Observed Contracts | API/DB/型/互換契約の観測・抽出 | observed-contracts | `design` / `normalization` type は **R1 skip** |
| R2 | As-Is Design | 現状設計・DAG・影響評価を説明可能にする。実装上の単位をユーザー/業務機能へ対応付ける。**`has_existing_tests=true` なら既存テストから ③ 観測テスト設計を逆復元** (§2.1) | as-is-design / DAG / 機能単位と実装範囲の対応 / **as-is-test-design (テスト有時)** | — |
| R3 | Intent Hypotheses | 機能単位ごとに「誰の何のためか」を証拠付きの仮説として記述。出所を `decision-backed` / `historical-hypothesis` / `unknown` に分け、**R3 全体を po が検証** | intent-hypotheses | — |
| R4 | Gap & Routing | gap ごとに Forward 行き先を決め、関連層ごとの判断と理由を残す。`forward_routing` / `promotion_strategy` は既存 enum を保つ。**③ 不在 layer を `missing_pair_artifacts` に記録** (§2.1) | gap-register (`missing_pair_artifacts` 含む) / gap ごとの routing | — |

### 5 type 別 skip 判定 (§3.3)

| reverse_type | R1 skip | 備考 |
|-------------|---------|------|
| `code` | なし | R0→R1→R2→R3→R4 フル |
| `design` | R1 skip | R0→R2→R3→R4 |
| `upgrade` | なし | R4 routing が Forward 接続点、RGC なし |
| `normalization` | R1 skip | R0→R2→R3→R4 |
| `fullback` | なし | Discovery 終点・Scrum increment 昇華に使用 |

---

## 2.1 ③ テスト設計の復元 (V-model 対称性、DISCOVERY-04 V8)

Reverse は ① 設計だけでなく **③ テスト設計も対称に扱う** (V-model は ①⇔③ ペアが原則)。Forward に ① だけ渡すと右腕でペア未凍結テストを後付け (AP-7 違反) する逆ピラミッドを誘発するため、Reverse 側で ③ の状態を確定させる:

| 既存テスト | R0-R4 の扱い |
|-----------|-------------|
| **在る** (`has_existing_tests=true`) | R2 で as-is-test-design (観測テスト設計) を逆復元。Forward routing 先 (L3-L6) の ③ ペアとして引き継ぐ |
| **無い** | R4 gap-register に `missing_pair_artifacts` (① あり ③ 不在の layer) を記録。routing 先で **pair freeze gate (G3/G4/G5/G6) 到達前にテスト設計 Issue を起票**する (③ 不在のまま L7 着手禁止) |

> Reverse 自身は ③ test_design / ④ test_code を **generates しない** (Reverse 出力は設計復元文書のみ)。③ テスト設計は Forward 合流先 L3-L6 の Pair freeze で正式に凍結する。Reverse は「③ の as-is / 不在」を**観測・記録**するところまでを担う。

`as-is-test-design` は現状の記録であり、決定の裏付けがない観測結果を受入条件やテストの期待値へ昇格させない。例えば計算結果の誤差や、実際には動いていない処理が現行テストに現れていても、それだけでは期待結果を正当化しない。決定済みの期待値は根拠のある設計として別に示し、未確認の観測は観測として明示する。

## 2.2 R3 の意図の出所と PO 検証

R2 で対応付けた機能単位ごとに、R3 は利用者/業務主体 (誰) と期待する業務結果 (何のため) を仮説として書く。実装の現行動作・内部関数名・テストの期待値は観測根拠にはなるが、意図や要求の決定根拠にはならない。R3 の各項目に、次の出所を付けて根拠へリンクする:

- `decision-backed`: 明示された PO / owner の決定記録がある。該当する決定と対象 scope を引用する。
- `historical-hypothesis`: 旧文書には意図の説明があるが、決定の出所を確認できない。仮説として扱う。
- `unknown`: 意図を支える資料が見つからない、または資料同士が食い違う。

要求として L1/L3 へ渡せるのは、根拠のある決定に結び付いた内容だけである。R3 で PO が未知項目へ明示的に回答し、それを AI が既存 Reverse Issue と R3 evidence に記録した場合、その回答を決定根拠として扱える。一般的な「確認した」だけでは、未回答の unknown を要求へ格上げしない。旧文書の記述も、決定の根拠へたどれなければ historical hypothesis のままにする。

Requirements v1.2 §1.8 は `kind=reverse + workflow_phase=R3` に `po` を必須とする一方、個別質問の件数や質問方法は定めていない。R3 は出所区分と全機能単位の根拠を AI がまとめ、判断または行き先が変わる unknown と、判断が変わり得る historical hypothesis だけを束ねて PO に尋ねる。AI は提案と保留した場合の影響も同じ要約に示す。質問が無い場合も、PO は R3 全体の妥当性を確認する。過去の決定は今回の確認を代替せず、沈黙や未回答を承認として扱わない。この運用で R3 全体の PO 検証を維持でき、§1.8 の改訂は要らない。PO に記録を書かせず、AI が明示された回答と全体確認を既存 Issue に記録する。この PO 確認が済むまでは、同じ復元手順を Reverse scope 外へ広げない。

---

## 3. exit 条件

- R4 `forward_routing` が確定し、gap が Forward 側で閉塞
- 各 gap の行き先と、その gap に関係する設計層について「更新した」「影響なし」「不明のまま」のどれか、および判断理由が既存の記録に残っている。「不明のまま」は不足根拠や未解決点も記し、解決済みとして扱わない。
- **③ テスト設計の状態が確定**: 既存テスト有→as-is-test-design 復元済 / 無→`missing_pair_artifacts` 記録済 (§2.1)。未確定のまま R4 exit 不可
- **再入先 Pair freeze gate 通過義務を明示** (§4): routing 確定後、再入先 layer の gate を通すまで L7 着手禁止
- open gap が残る場合は `debt` / `readiness-defer` / 新しい Forward Issue へ差し戻し
- R4 で Forward の既存 gate 前提を崩す結果が出た場合は、gap-register に該当 gate と再評価理由を記し、Forward 側の既存 gate 手順へ渡す。自動 invalidation や未提供の CLI は前提にしない。
- 上流の意図が `unknown` または未決定の `historical-hypothesis` の機能単位は、復元済み件数に含めない。R4/RGC を閉じる場合も復元済みとは扱わず、該当機能の一覧、未解決理由、行き先 Issue を既存 Reverse Issue に記録する。

---

## 4. Forward 合流点

R4 `forward_routing` で動的選択。**値は schema enum `VALID_FORWARD_ROUTING` = `L1` / `L3` / `L4` / `L5` / `gap-only` の 5 種に限る** (src/schema/index.ts §3.4):

| Reverse の結論 | `forward_routing` 値 |
|---------------|---------------------|
| 機能の目的・意図が不明 | `L1` (目的を確認) |
| 要件そのものが曖昧 | `L1` (目的) または `L3` (満たす条件) |
| 設計判断が不足 | `L4` 基本設計 |
| API / DB / contract が不明 | `L5` 詳細設計 |
| Forward に渡す確定経路が無い (gap のみ) | `gap-only` (debt/readiness-defer へ) |

> **forward_routing が 5 値 (L1/L3/L4/L5/gap-only) に限る理由 (PM アーキ判断で確定、2026-06-02。本項の層番号は v3.1 のもので、L8-L11 は現在の L9-L12 に当たる)**: source snapshot は「実装だけで閉じる→L7」「fullback→L8-L11」も routing 先に持つが、**UT-TDD は意図的に L7 / L8-L11 を除外**する。Reverse は **必ず設計層 (L1/L3/L4/L5) に再入して ①⇔③ pair-freeze (G1/G3/G4/G5) を通す** のが V-model 規律であり、L7 (実装) / L8-L11 (検証) へ直接跳ぶのは pair-freeze をバイパスする違反 (source snapshot の緩いモデル)。「実装だけで閉じる」案件は L5 (詳細設計) 経由 (→pair-freeze→L7)、fullback の文書整合は対象 ③ の設計層へ routing するか `gap-only` で新しい Forward Issue に渡す。よって **5 値は欠陥でなく V-model 設計の帰結** (§3.4 正本と一致)。enum 拡張は不要。

各 coverage gap と、出所が `unknown` または `historical-hypothesis` の機能単位は、coverage が `confirmed` でも個別に R4 へ渡し、その行き先と関連層の判断理由を記す。意図が未確認なら目的の確認先として `L1` を候補にする。R4 に必須の単一 `forward_routing` は現行契約のまま保持し、値の種類を増やさない。L1 は目的、L3 は満たす条件、L4 は実現の方式を記述し、同じ機能一覧の言い換えだけで各層を埋めない。`promotion_strategy` は `reuse-as-is` / `reuse-with-hardening` / `redesign` / `discard` の既存 4 値で、PoC / 検証成果の扱いを表す。新規 Issue 作成・既存 Issue 更新・defer の選択を `promotion_strategy` の別値として混ぜない。

### 再入先 Pair freeze gate 通過義務 (DISCOVERY-04 V9、gate-design §1.1)

Reverse は ① だけ Forward に渡して終わりではない。**routing 先 layer の Pair freeze gate (①⇔③ 凍結) を通すまで下流 (L7 の単体テストと実装) に着手できない**:

| forward_routing | 再入先で通す gate | 凍結対象 (①⇔③ ペア) |
|----------------|------------------|---------------------|
| `L1` | G1 | 業務要求 ⇔ 運用テスト設計 |
| `L3` | G3 | FR+AC ⇔ 受入テスト設計 |
| `L4` | G4 | アーキ/ADR ⇔ システムテスト設計 |
| `L5` | G5 | D-API/D-DB/D-CONTRACT ⇔ 結合テスト設計 |

§2.1 で復元/記録した ③ (as-is-test-design or `missing_pair_artifacts`) が、この再入先 gate で ① とペア凍結される。gate 未通過では新しい L7 work を始めない (AP-7 準拠)。これは全 mode 共通の合流規約 (Forward 進行時と同一条件、gate-design §1.1)。

> **Add-feature 経路 B との境界 (IMP-043)**: 本 gate 義務は **Reverse routing 後に新規開始する L7** に適用する。Add-feature 経路 B のように L6/L7 を先に build してから Reverse で L3 を back-fill する場合、その先行 L7 (add-impl) は禁止対象外 (bottom-up build は常態、add-feature.md §1.1)。ただし当該実装の **G7 trace 凍結は再入先 G3 通過後まで保留**される (③ 不在のまま trace 確定不可)。「L7 着手禁止」は新規 forward 下降の規律であって、後追い back-fill される bottom-up build を禁じるものではない。

---

## 5. 必須 role / 承認者

| phase | role | 根拠 | 担当 |
|-------|------|------|------|
| R0-R2 | `tl` | §1.8 owner | 技術的な逆引き・設計復元主担 |
| R3 | `po` | requirements §1.8 R3 必須 | 仮説・intent の妥当性検証 (po 確認なし通過不可) |
| R4 | `tl` | §1.8 owner | routing 確定・gap 閉塞判定 |

---

## 6. 他 mode との連鎖 / 注意

| 接続 | 方向 | 説明 |
|------|------|------|
| Discovery | 組合せ (前段/後段) | 既存コード起因の不明点は Reverse 先行 → Discovery PoC。Discovery 終点 → Reverse fullback で昇華 |
| Scrum | 後段 (必須) | Scrum increment 完了 → Reverse fullback で V-model 正本化 |
| Retrofit | 前段 (Retrofit の影響評価) | Retrofit が依存更新の影響評価を要するとき `upgrade` type で前段起動される (retrofit.md §6 の reciprocal)。R4 routing で Retrofit の移行計画ステップへ戻す |
| drift signal | 自動起動 | `drift` (schema/contract) を検出したら detection-routing 経由で自動起動 |

Reverse workflow は Reverse Issue の `workflow_phase` と既存の各 phase skill に従って進める。導入先では R0-R4 evidence を通常の追跡対象 `docs/reverse/<issue-number>/` に保存し、対象 Issue からリンクする。ハーネス本体では `src/schema/file-placement-table.ts` の TPR-079 と placement guard の配置規則に従い、`dev/docs/process/modes/reverse/evidence/<issue-number>/` に保存する。正本 skill は source repo の `product/parts/skills/reverse-*.md` に置き、distribution は README の配布規則に従い Pack root `skills/` へ同期する。

---

出典再掲: README.md 台帳 §2 / concept v3.1 §2.5-§2.6 / requirements v1.2 §1.3/§1.5/§3.3 / source process reference (reverse workflow)
