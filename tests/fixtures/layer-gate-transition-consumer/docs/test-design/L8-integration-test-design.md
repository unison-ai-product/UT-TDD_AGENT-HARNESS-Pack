---
doc_type_id: DOC-L8-INTEGRATION-TEST-DESIGN
layer: L8
status: confirmed
source_id: [ZIP-DOC-007]
source_entries:
  - zip_entry: "vmodel-docgen-clean/templates/07_結合テスト設計書.yaml"
    sha256: "sha256:388d490b334db587672bad23d83daed33feb7d4e188bee76f61e38dd3ff53f99"
disposition_target: "dev/docs/test-design/harness/L9-integration/L9-integration-test-design.md"
pair_artifact: docs/design/L5-detailed-design/
issue: <Issue 番号>
---

# DOC-L8-INTEGRATION-TEST-DESIGN: 結合テスト設計書

本テンプレートは `Vモデル設計ドキュメント_checked.zip` (PO 承認、issue #676) の該当 source document を、変換規則（対応 Issue #676）で Markdown 化したものである。項目名・説明文は zip の日本語をそのまま使い、意味は書き換えていない。zip で空欄・空表の箇所には、記入欄の placeholder のみを置き、記入例の内容は機械生成しない。 <!-- 説明用の表記例: <記入>、<本文を記入>、<項目を記入> -->

### 移植元: ZIP-DOC-007 結合テスト設計

#### 第1章 テスト方針

##### 1-1 目的・範囲

<本文を記入>

##### 1-2 トレース元

<本文を記入>

##### 1-3 合否基準

- <項目を記入>

##### 1-4 テスト環境

| 項目 | 値 |
|---|---|
| 環境 | <記入> |
| データ | <記入> |
| 期間 | <記入> |

#### 第2章 テスト観点

| No | 観点 | 説明 |
|---|---|---|
| <記入> | <記入> | <記入> |
<!-- 最低 5 行を記入する -->

#### 第3章 テストケース一覧

> ※ ID体系: 結合テスト設計。トレース元列で設計工程まで追跡可能。

| テストID | 分類 | テスト項目 | 検証内容/手順 | 期待結果 | トレース元 |
|---|---|---|---|---|---|
| IT-CONSUMER-01 | integration | Consumer boundary 1 | Exercise the consumer contract | Pass | DOC-L5-MODULE / DOC-L5-PHYSICAL-DATA |
| IT-CONSUMER-02 | integration | Consumer boundary 2 | Exercise the consumer contract | Pass | DOC-L5-MODULE / DOC-L5-PHYSICAL-DATA |
| IT-CONSUMER-03 | integration | Consumer boundary 3 | Exercise the consumer contract | Pass | DOC-L5-MODULE / DOC-L5-PHYSICAL-DATA |
| IT-CONSUMER-04 | integration | Consumer boundary 4 | Exercise the consumer contract | Pass | DOC-L5-MODULE / DOC-L5-PHYSICAL-DATA |
| IT-CONSUMER-05 | integration | Consumer boundary 5 | Exercise the consumer contract | Pass | DOC-L5-MODULE / DOC-L5-PHYSICAL-DATA |
| IT-CONSUMER-06 | integration | Consumer boundary 6 | Exercise the consumer contract | Pass | DOC-L5-MODULE / DOC-L5-PHYSICAL-DATA |
<!-- 最低 6 行を記入する -->

#### 第4章 不具合・判定基準

##### 4-1 重要度定義

| 重要度 | 定義 | 対応 |
|---|---|---|
| <記入> | <記入> | <記入> |
<!-- 最低 5 行を記入する -->

##### 4-2 不具合記録

| 不具合ID | テストID | 内容 | 重要度 | 状態 |
|---|---|---|---|---|
| <記入> | <記入> | <記入> | <記入> | <記入> |
<!-- 最低 6 行を記入する -->
