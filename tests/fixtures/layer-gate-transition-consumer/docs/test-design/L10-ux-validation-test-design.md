---
doc_type_id: DOC-L10-UX-VALIDATION
layer: L10
status: confirmed
source_id: [ZIP-DOC-051]
source_entries:
  - zip_entry: "vmodel-docgen-clean/templates/51_画面検証(UIテスト)設計.yaml"
    sha256: "sha256:789c73f98274d53462a98ba2c3b35c69b63030e230ddb0340b67fa9136aee729"
disposition_target: "dev/docs/test-design/harness/L11-ux/L11-ux-validation-test-design.md"
pair_artifact: docs/design/L2-screen/screen-list.md
issue: <Issue 番号>
---

# DOC-L10-UX-VALIDATION: 画面検証(UIテスト)設計

本テンプレートは `Vモデル設計ドキュメント_checked.zip` (PO 承認、issue #676) の該当 source document を、変換規則（対応 Issue #676）で Markdown 化したものである。項目名・説明文は zip の日本語をそのまま使い、意味は書き換えていない。zip で空欄・空表の箇所には、記入欄の placeholder のみを置き、記入例の内容は機械生成しない。 <!-- 説明用の表記例: <記入>、<本文を記入>、<項目を記入> -->

### 移植元: ZIP-DOC-051 画面検証設計

#### 第1章 方針

- <項目を記入>

#### 第2章 検証レベル・種別

| 種別 | 目的 | ツール例 |
|---|---|---|
| <記入> | <記入> | <記入> |
<!-- 最低 6 行を記入する -->

#### 第3章 E2Eシナリオ

> ※ 受入基準(BDD/29)のGherkinシナリオをブラウザ自動化で実行。

| No | シナリオ | 対象画面 | 期待 |
|---|---|---|---|
| UXV-VISUAL-01 | Consumer UX journey 1 | SC-001 | Expected screen behavior |
| UXV-TOKEN-01 | Consumer UX journey 2 | SC-002 | Expected screen behavior |
| UXV-A11Y-01 | Consumer UX journey 3 | SC-003 | Expected screen behavior |
| UXV-VRT-01 | Consumer UX journey 4 | SC-004 | Expected screen behavior |
| UXV-REVIEW-01 | Consumer UX journey 5 | SC-005 | Expected screen behavior |
<!-- 最低 5 行を記入する -->

#### 第4章 ビジュアルリグレッション

- <項目を記入>

#### 第5章 クロスブラウザ・レスポンシブ

| 対象 | 範囲 |
|---|---|
| <記入> | <記入> |
<!-- 最低 4 行を記入する -->

#### 第6章 アクセシビリティ検証

- <項目を記入>

#### 第7章 テストデータ・環境

- <項目を記入>

#### 第8章 CI連携・合否

- <項目を記入>
