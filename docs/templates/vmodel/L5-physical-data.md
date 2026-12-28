---
doc_type_id: DOC-L5-PHYSICAL-DATA
layer: L5
status: draft
source_id: [ZIP-DOC-022, ZIP-DOC-039]
source_entries:
  - zip_entry: "vmodel-docgen-clean/templates/22_データベース設計書.yaml"
    sha256: "sha256:7e07a8b439fff3e0c8ec5b3d702f346fb36927470d494770aaab73be19cf5574"
  - zip_entry: "vmodel-docgen-clean/templates/39_イベント・メッセージスキーマ設計書.yaml"
    sha256: "sha256:0f7f8a839f461614dcb0ac6c093bd936444171bbcdeb5ad751b00c9c48ec5f3c"
disposition_target: "dev/docs/design/harness/L5-detailed-design/physical-data.md"
pair_artifact: dev/docs/test-design/harness/L7-unit/L7-release-consumer-dev-start-test-design.md
issue: <Issue 番号>
---

# DOC-L5-PHYSICAL-DATA: データベース設計書 / イベント・メッセージスキーマ設計書

本テンプレートは `Vモデル設計ドキュメント_checked.zip` (PO 承認、issue #676) の該当 source document を、変換規則（対応 Issue #676）で Markdown 化したものである。項目名・説明文は zip の日本語をそのまま使い、意味は書き換えていない。zip で空欄・空表の箇所には、記入欄の placeholder のみを置き、記入例の内容は機械生成しない。 <!-- 説明用の表記例: <記入>、<本文を記入>、<項目を記入> -->

### 移植元: ZIP-DOC-022 DB設計

#### 第1章 設計方針

- <項目を記入>

#### 第2章 論理設計

> ※ エンティティ全体はER図参照。ここでは主キー/関係/制約を定義。

| エンティティ | 主キー | 主な関係 | 主要制約 |
|---|---|---|---|
| <記入> | <記入> | <記入> | <記入> |
<!-- 最低 6 行を記入する -->

#### 第3章 正規化方針

- <項目を記入>

#### 第4章 物理設計・インデックス

> ※ 適用条件: tenant-isolation=row-level のとき (L3 第9章 `DEC-NNN`)、テナント識別列を先頭にしたインデックスを基本とする。

| テーブル | インデックス | 種別 | 目的 |
|---|---|---|---|
| <記入> | <記入> | <記入> | <記入> |
<!-- 最低 5 行を記入する -->

#### 第5章 パーティション/スケール

- <項目を記入>

#### 第6章 制約・行レベルのアクセス制御

- <項目を記入>

#### 第7章 データディクショナリ

> ※ 物理列は『詳細設計書(テーブル定義)』、区分値は『設計一覧・定義集(コード一覧)』、命名は『開発標準・規約書』を参照。

- <項目を記入>

#### 第8章 性能・バックアップ

- <項目を記入>

#### 第9章 方式の決定の詳細

> ※ 決定そのもの (選んだ方式・理由・却下した案) は L3 要件定義書 第9章の決定記録 (`DEC-NNN`) が正本で、ここには置かない。ここには、選んだ方式を実現する物理設計の詳細だけを置く。節の冒頭で、どの決定記録の詳細かを参照する。

##### 9-1 データの保存方式の詳細

参照する決定記録: <DEC-NNN> (論点 ID: data-store)

- <項目を記入>

##### 9-2 テナント分離の詳細

参照する決定記録: <DEC-NNN> (論点 ID: tenant-isolation)

- <項目を記入>

### 移植元: diagrams.yaml `ER図` (semantic item catalog `d_er` skeleton)

> trace: 基本設計 第6章

> PK=主キー/FK=外部キー。適用条件: tenant-isolation=row-level のときだけ、各テーブルにテナント識別列(FK)を足す。分離の方式は L3 第9章の `DEC-NNN` で決まっており、それが別の方式のときは、下の tenants とのテナント関連を分離の単位 (schema / DB の対応表) に読み替える。

| エンティティ id | 名称 | フィールド |
|---|---|---|
| tenants | tenants テナント (適用条件: tenant-isolation!=none-single-org のとき) | PK id, name, plan |
| users | users ユーザー | PK id, email, role |
| tasks | tasks タスク | PK id, FK project_id, status |
| subs | subscriptions 契約 | PK id, status |
| projects | projects PJ | PK id, name |
| audit | audit_logs 監査 | PK id, action |

| 関連元 | 関連先 | 多重度 |
|---|---|---|
| tenants | users | 1..N (適用条件: tenant-isolation!=none-single-org のとき) |
| tenants | projects | 1..N (適用条件: tenant-isolation!=none-single-org のとき) |
| projects | tasks | 1..N |
| tenants | subs | 1..N (適用条件: tenant-isolation!=none-single-org のとき) |
| tenants | audit | 1..N (適用条件: tenant-isolation!=none-single-org のとき) |

### 移植元: ZIP-DOC-039 イベントスキーマ

#### 第1章 方針

- <項目を記入>

#### 第2章 イベント一覧

> ※ ドメインイベント(ドメインモデル設計)と対応。命名は過去形。

| イベント | 発生源 | 購読 | スキーマID |
|---|---|---|---|
| <記入> | <記入> | <記入> | <記入> |
<!-- 最低 5 行を記入する -->

#### 第3章 スキーマ定義

###### (詳細)

| フィールド | 型 | 説明 |
|---|---|---|
| <記入> | <記入> | <記入> |
<!-- 最低 6 行を記入する -->

###### (詳細)

| フィールド | 型 | 必須 | 説明 |
|---|---|---|---|
| <記入> | <記入> | <記入> | <記入> |
<!-- 最低 4 行を記入する -->

#### 第4章 Webhookペイロード/署名

- <項目を記入>

<本文を記入>

#### 第5章 メッセージング(キュー)契約

| 項目 | 方針 |
|---|---|
| <記入> | <記入> |
<!-- 最低 5 行を記入する -->

#### 第6章 スキーマ進化・バージョニング

- <項目を記入>
