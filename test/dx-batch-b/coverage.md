## 対象ファイル
ts/src/{doctor,operator-analysis,prototype,analysis,cli-output,explain,types}.mts、ts/bin/tmt.mts
## 検証
doctorの既存ランナー検出に設定位置と明示選択、旧版、除外提案を追加。operator-profileで警告回数、audit-baselineでNodeとVitestの監査件数と進捗を検証。既存の表示・ID検索に全件隔離と親子衝突を追加。
## PICT
dogfood-auditの参照比較に演算子・枝順・数値一致の組み合わせを追加。一致時のみ同値候補。
必須の組み合わせ: clamp.seed.tsv
## TLA+
not_applicable: 既存の実行順や再試行制御は変更せず、静的判定と結果表示のみを変更。

## R1
既存の構文表と正整数の入力不足に加え、型変換、符号付きゼロ、別のDate参照、非整数、境界一致と記録の完全性を実行結果で確認する。doctorはCLIと設定の由来、NodeとPlaywright、複数・動的・未指定のtestDir、独自fixture、制御文字を検査する。隔離理由はwarm試行の有無で分類する。
R1の追加対象はts/src/{builtin-switches,playwright-bridge,probe-runtime}.mts。JSON化で消える負のゼロを記録時に識別し、同値ヒントだけを抑止する。
