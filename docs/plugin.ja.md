# AI for Memory — DeepSeek Harness のための階層型プロジェクト記憶

> 最新リリースは [CHANGELOG](../CHANGELOG.md) を参照。AI for Memory は **DeepSeek Harness (DSH)** 向けのプロジェクトレベルの記憶プラグインです。六つの正確性レイヤーと AI 向けのユーザープロフィール層、11 個の `aim_*` ツール、Web パネル、会話ごとの分離、復元可能なコンテキスト整理、BM25/SQL/RAG 検索、競合確認付きの知識（編集後確認）、リスク審査付きの意思決定を備え、DSH バンドルとしてインストールできます。
>
> このページは日本語の入口です。詳細ドキュメント [`docs/`](.) は中国語で書かれており、内容が食い違う場合は中国語版を正とします。英語の概要は [plugin.en.md](plugin.en.md)、韓国語の概要は [plugin.ko.md](plugin.ko.md) を参照してください。

---

## 1. ひと目でわかる設計

- **JSON が正本。** すべての記録は読める JSON ファイルです。SQLite、RAG 索引、エクスポートは派生ビューであり、派生ビューを壊しても JSON の正本は壊れず、再構築できます。
- **ローカルファースト。** モデルを設定しなくても、語彙検索、コンテキスト整理、知識抽出（ルール）、意思決定審査はすべてオフラインで動作します。エンドポイントを設定して該当機能を有効にしない限り、ネットワーク通信は行いません。
- **標準 Node.js 機能を中心に動作。** `node:sqlite`、`zlib`、`crypto` などの組み込み機能を使い、`better-sqlite3`、ONNX ランタイム、組み込みベクトル DB は不要です。
- **モデルの出力は事実ではない。** モデルが書いた知識は `provenance: model` / `verified: false` で始まり、検索で下位にされ、ユーザーが確認して初めて確定した事実になります。
- **記憶はデータであり、指示ではない。** モデルのコンテキストに注入されるもの（検索結果、SQL 行、復元アーカイブ）は `<<<MEMORY-DATA … >>>` の境界で囲まれ、実行してはいけない参照データとして明示されます。
- **会話は既定で非公開。** 会話をまたぐ検索は、ユーザーが明示的に公開した会話だけを対象にします。`scope=all` は共有レイヤーを既定で含み、`include_shared=false` または `scope=session` で除外します。

## 2. 必要条件とインストール

| 項目 | 必要条件 |
| --- | --- |
| Node.js | **22.15 以上**（`node:sqlite`、`zlib` zstd） |
| DSH | **0.2.0-rc.1 以上**（バンドル互換性） |
| 実行時依存 | なし（DSH が提供する必要なモジュールを除く） |

プラグインマーケットまたはパッケージ名からインストールします。

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory
```

ローカルのチェックアウトを使う場合。

```text
plugin_manager action=install_bundle target=<path to dsh-ai-for-memory>
```

既定の記憶ディレクトリは `$DSH_HOME/ai-for-memory/`（通常は `~/.dsh/ai-for-memory/`）です。`root` 設定で変更できます。ファイルは `0600`、ディレクトリは `0700` で作成され、旧バージョンが書いたファイルも初回スキャンで権限が引き上げられます。

### ツール登録モード

`toolsMode` の既定は `core` で、日常的に使う 4 ツール（`aim_memory`、`aim_search`、`aim_context`、`aim_user`）を登録します。`aim_related`、`aim_skill`、`aim_decide`、`aim_memory_admin`、`aim_ask`、`aim_api`、`aim_repair` は `toolsMode: 'full'` または `enabledTools` での明示が必要です。通常のツール活動は自動記録され、`aim_decide` は任意の書面審査だけに残ります。`aim_search related=true` で関連を直接添付でき、`aim_skill` は任意のローカル技能ライブラリです（DSH の技能は DSH 本来の入口を使用）。パネルの設定では各ツールに二つのスイッチがあります。**モデル**はスキーマ公開だけを制御し（`enabledTools`。`null` = `toolsMode` に従う、配列 = 指定ツールだけ登録、`[]` = モデルには見せないがパネル/MCP/自動処理では引き続き動作）、**全体**は機能そのものを停止します（`disabledFeatures`。モデルスキーマ非公開、パネル/MCP/外部 API から拒否、注入・整理・先読み・意思決定ログ・知識プロモーション・スナップショットなどの自動処理も停止。既存データは保持）。MCP エンドポイントはこのスイッチから独立しています（§12）。

## 3. 七つのレイヤー

| レイヤー | 内容 | 存在理由 |
| --- | --- | --- |
| `staging` | 直近の出来事を一行ずつ記録するプロセスログ | 圧縮せず先に意思決定・エラー・UI の事実を残す |
| `archive` | 同じ記録を一括分類したビュー | プロセスログを再利用可能にする。`stage` が両方を書くため、archive は二度手間ではなくビュー |
| `snapshots` | 状態オブジェクトの正確なスナップショット | 後から正常な状態に復元する |
| `knowledge` | 1 レコード = 1 結論 | レビュー可能・検索可能・エクスポート可能なプロジェクトの事実 |
| `decisions` | 賛否とリスクの審査 | 高リスクな選択の理由を残す |
| `contexts` | 会話の完全アーカイブ | 古いターンを失わずにコンテキストから外す |
| `user` | ユーザープロフィール（共有 + 会話別） | AI 向けの第七レイヤー。好み・表現スタイル・習慣・禁忌など。共有行は全会話、会話行はその会話だけに適用され、`viewers` で指定した会話にも共有できます。六つの正確性レイヤーには含めない |

最初の六つのレイヤーは正確性レイヤーで、プロジェクトの事実、意思決定の理由、整理したコンテキストの保存先を答えます。第七の `user` は AI 向けで、モデルの答え方を調整するためにあり、正確性統計には意図的に含めません。

トリガー配信率は**レイヤーでも成功率でもありません**。`metrics/hit-rate.json` はトリガー種別・シグネチャ・文書ごとの試行/注入を記録し、収穫のないシグネチャを退避し、冷えた文書を下位にします。注入は露出であり、モデルが注記を使った証明ではありません。強制プローブの結果は `metrics/counterfactual.jsonl` にあり、診断ページが抑制ミス率を表示します。コールド回復は観測であって因果ではありません。これは精度を速め高めるためのもので、診断ページに表示され、記憶内容としては数えられません。

知識はファネルの頂点です。プロセスログとアーカイブはレビュー可能な知識カードへプロモートでき、会話はターンをコンテキストから消す前にアーカイブできます。スナップショットとコンテキストアーカイブは独立したストアで、`aim_memory_admin action=restorepoints` でまとめて一覧できます。

## 4. 会話分離

各 DSH 会話は独自のディレクトリツリーを持ちます。

```text
sessions/s_<hash>/
├── session.json
├── staging/       archive/       snapshots/
├── knowledge/     decisions/     contexts/     rag/
```

ディレクトリ名は Session id の安定したハッシュで、生の id は使いません。スコープは三つです。

- **`session`**（書き込みの既定）: その会話だけ；
- **`shared`**: 記憶ルート配下の共通レイヤーで、すべての会話から読める；
- **`all`**: この会話 + 明示的に公開された会話 + 共有レイヤー。共有レイヤーは既定で含まれ、`include_shared=false` または `scope=session` で除外できます。非公開の会話は名前や内容を漏らさず件数だけ提示します。

`all` は「ディスク上のすべてのディレクトリ」ではありません。会話が他者から読めるのは、ユーザーが会話ごとに許可した後だけです。

| 設定 | 読める相手 | 保存形式 |
| --- | --- | --- |
| 非公開（既定） | 自分だけ | `public: false`、viewers なし |
| 特定の会話 | 選択された会話（複数選択可） | `viewers: ["session-…"]` |
| すべての会話 | すべての会話 | `public: true` |

権限は非対称です（A が B に公開しても B が A に公開する必要はない）。会話を閉じると `viewers` が消去され、古い許可が残りません。利用重みも分離されています。会話ごとに `knowledge/_usage.json` を持ち、ヒットは 14 日の半減期で減衰し、他会話の文書を使ってもその文書を呼び出し側の利用ファイルに書き込みません。

## 5. 検索

### 5.1 ローカル（モデル不要）スタック

`aim_search` の既定は `mode=bm25` です。ローカルスタックは三つのチャネルを融合します（`knowledgeBackend=sqlite` のときは `mode=fts5` で SQLite FTS5 チャネルも任意に使えます。診断ページは `node:sqlite` と FTS5 を別々に検査し、失敗理由を表示します）。

1. **語彙 BM25** — 文書本文に加え、分類・タグ・出典も対象。本文に出てこないメタデータ語も一度だけ索引に追加され（二重計上しない）、タグや出典から本文にない文書を引けます。600 文字を超える文書は 360 文字ずつ、80 文字のオーバーラップで、段落・文境界を優先して分割されます。返るヒットは親文書のままで、`chunked`、`chunk_index`、`chunk_start`、`chunk_chars` が付きます。
2. **ハッシュベクトル** — 決定的な 128 次元 FNV-1a トークンベクトル。安価な意味っぽいチャネルで、実埋め込みモデルの代わりではありません。クエリとトークンを共有しない文書はスコア 0 になり、衝突だけで `vector`/`hybrid` の結果に入ることはありません。
3. **Recency** — 明示的なフォローアップ（「さっき」「先ほど」「前回言った」など）のときだけ有効になります。通常のクエリは関連度だけで順位付けします。フォローアップでは 72 時間以内にアクティブな文書を、`updated_at` と会話の `_usage.json` の**初回読込**タイムスタンプの遅い方で並べ、三つ目のチャネルとして融合します（`recencyWeight`、既定 **0.35**）。最後の利用ではなく初回利用を基準にすることで、検索のたびにその文書が自分を押し上げ続けるのを防ぎます。フォローアップではさらに `recencyGapFill`（既定 2）件の最近文書を、クエリと語を共有しなくても補完し、`recency_only=true` を付けます。

三つのチャネルは RRF で融合します。ローカルチャネルは `k=10`、会話をまたぐ統合も `k=10` です。`k=60`（原論文の RRF 値）はここでは過去のものとして扱いました。60 では、二つのチャネルで 26 位以内にいる文書が単一チャネルの 1 位を上回り、「どちらもそこそこ」が「片方だけの強い意味ヒット」を埋める失敗を招くからです。`k=10` でそれは 5 位に締まります。実際に順位を付けたチャネルだけが重みを寄与し、そのチャネルが順位付けしなかった文書は 1 位として扱いません。信頼度と「未確認のモデル主張」のペナルティは融合後に再適用され、順位付けがそれらを飲み込むことはありません。複数ストアを検索するときは、IDF がコーパスサイズで大きくなるため、各ストアを独自スケールで順位付けし、生の BM25 ではなく順位で統合します。さもないと大きなストアが小さなストアを系統的に上回ります。

各ヒットは寄与したチャネル（`bm25_rank` / `vector_rank` / `recency_rank`、`recency_at`、`RRF=…`）、元の会話、利用重み、確認状態、summary/full-text モードを報告します。

### 5.2 SQL チャネル

件数、集計、「最新 N 件」、タグ、信頼度、未確認のモデル主張、正確な id には、JSON 文書を一時的な読み取り専用 SQLite DB に読み込み、質問を単一の `SELECT`/`WITH` に変換します。

- 書き込みなし。`load_extension`、`readfile`、`writefile`、`fts3_tokenizer` などの拡張・ファイル関数は拒否されます。
- `knowledge_docs` テーブルと `json_each()` / `json_tree()` だけを許可し、内部テーブル、それ以外の `JOIN`、自己結合はパース時に拒否されます。
- すべての `SELECT` は `WITH q AS (…) SELECT * FROM q LIMIT 50` で包まれ、末尾の `) --` で上限を外せません。最大 50 行、値あたり 2 MiB、結果あたり 16 MiB を返します。
- 一時 DB は文書集合ごとにキャッシュされ、キャッシュキーはすべてのビュー列（`tags`、`evidence`、`changes`、`created_at` など）を含むため、タグだけの編集やデータ移行でも古いビューから答えません。
- 会話をまたぐ場合、同じ `doc_id` は元の会話ごとに 1 行を保ちます。`COUNT(*)` はコピー数、`COUNT(DISTINCT doc_id)` は異なる事実の数です。

### 5.3 検索モードと RAG 索引

「検索モード」は、検索や類似度が必要なすべての場所で使うプラグイン全体の設定です。RAG は知識ベースにおけるその実装であり、別のマスタースイッチではありません。

| モード | 必要なもの | 動作 |
| --- | --- | --- |
| `local` | なし | BM25 + ハッシュベクトル + recency。索引もモデル呼び出しもなし |
| `embedding` | Embedding エンドポイント | 意味検索 + ローカル BM25 を RRF で融合。Rerank 不要 |
| `hybrid` | Embedding + Rerank | 意味検索の後に再ランク。最高精度 |
| `auto`（既定） | 動作中のもの | 両方のローカルエンジンが動作中ならデュアルモデル、Embedding だけなら単一モデル、どちらもなしなら `local` |

モードは機能ごとに上書きできます。**ナレッジベース検索**（`aim_search` / SQL / パネル検索）はモードが local でなければ RAG 索引を使い、**トピック単位のコンテキスト整理**は類似度に Embedding エンドポイントを直接使い、索引を作らず Rerank も必要としません。

RAG が有効なとき。

- 最新の `maxDocs=1000` 件の知識文書だけを索引化します（`ragMaxDocs`、50〜10000）。マニフェストは `considered`、`truncated`、`deduped`（同一分類内の cosine ≥ 0.95）を別々に記録します。
- 長文はチャンクごとに埋め込みます。各チャンクと短文は決定的なコンテキストヘッダ（分類 / タグ / 出典）を持ち、索引は本文の完全なコピーではなく、その小さなヘッダと本文参照だけを保存します。
- 索引はファイル mtime ではなくマニフェストの内容ハッシュでキャッシュされます。再構築は Node のイベントループを止めない非同期のプロセス間書き込みロックを使います。
- ループバックの Embedding エンドポイント（ローカル llama.cpp / Ollama / LM Studio）では、自動整理を含む知識書き込みが 7 秒のデバウンス後に増分再構築をトリガーします。クラウドエンドポイントは新しい記憶を自動アップロードせず、明示的な `action=index` が必要です。失敗した再構築は 30 秒 / 2 分 / 5 分後に再試行し、その後は次の書き込みまで諦めます。
- `aim_memory_admin action=index full=true`（またはパネルの「すべて再構築」）は旧ベクトルを無視してすべて再埋め込みします。失敗しても旧索引は壊れません。
- 結果には `RRF=…｜RAG#n｜BM25#m` が付きます。意味的 dedup で落とされた文書も BM25 から到達できます。

### 5.4 決定的なクエリ理解

- 元のクエリは常に最初のバリアントです。プラグインは最大二つの決定的バリアントを追加します。末尾の質問助詞を除いたもの（中国語の `吗/呢/吧/么`）と、高信頼の同義語置換を少し入れたもの（port↔端口、token↔令牌、delete↔删掉 など）です。元の語は決して置き換えません。
- **指示語の短い質問**（「前回のあの bug」「さっきのあのポート」）は、直前の会話を使って検索前に展開されます。展開はアンカースコープで、質問自身の内容語（`bug`、`端口`）が言及された文を探し（アンカーがなければ新しい 3 文）、助詞・代名詞・前置詞・場所接尾辞・短い連結動詞のリストで文を分割し、頻度カウントの文字バイグラムではなく内容セグメント全体（`导出目录`、`符号链接`）を借ります。前置詞+アンカー（`对端口`）とアンカー+動詞尾（`端口固定为`）は落とします。展開はローカル BM25 パスだけで、元のクエリが候補枠を埋めなかったときだけ使い、半分の重みで補完専用バリアントとして末尾に追加します。元のクエリがマッチした文書を押し退けることは決してありません。
- 変換はオフラインで決定的です。既定ではモデルを呼びません。

### 5.5 オプションのモデルステージ（明示的な外部送信）

二つのオプトインステージがローカル検索を強化します。どちらも既定は**オフ**で、失敗時は通常の BM25 順位に戻ります。

- **`localRerank`**（既定オフ）: ローカル候補の上位 24 件をテキスト断片付きで Rerank エンドポイントに送り、並べ替えます（「recall → rerank」の標準二段パイプライン）。Rerank モデルが未設定、リクエスト失敗、モデルが全ゼロ/縮退スコアを返した場合は BM25 順位を保ちます。再ランク対象外の候補はその後ろに元の順位で続きます。適用時は再ランクされたことを出力し、`BM25#` はチャネル内の語彙順位を示します。
- **`llmRewrite`**（既定オフ）: 元のクエリでローカル候補が `top_k` 未満だったときだけ、**クエリ本文だけ**（記憶内容は送らない）を Chat エンドポイントに送り、最大 3 つの言い換えを得ます。各言い換えは、それ自身の検索が実際に生んだ BM25 証拠（元クエリに対する上位 3 スコアの質量）で採点し、最大 2 つを元の行の後ろに半分の重みで採用します。何も検索できない言い換えは捨てます。モデルなし、リクエスト失敗、解析不能な返答、すべての言い換えがミスした場合は、短い注記付きで元の結果に戻ります。

## 6. コンテキスト管理

自動整理（`autoEnabled`、既定 **オン**）は毎モデルリクエスト前と `turn/end` にコンテキスト予算を検査します。

- `autoEveryRounds` ターンごと（既定 5）、または
- 使用率が `contextUsagePercent`（既定 **50%**）に達したとき、または
- 計測された入力が `contextMaxTokens`（既定 **60000 トークン**）を超えたとき。1M トークン窓では 50% が 500k トークン/リクエストなので、実際の予算は絶対上限です。この上限は、1M より小さいコンテキスト窓を持つ外部（Web/サードパーティ）モデルを守るためのもので、大きな窓ではこちらが先に発火します（80,000 ≈ 1M の 7.6%）。0 にすると割合予算だけになります。

`contextModelMode` の既定値は `auto` です。会話がループバック/プライベートエンドポイントや既知のローカルエンジンにルーティングされている場合はローカル設定（`localContextUsagePercent=85`、`localContextMaxTokens=0`、定期整理なし、より多くの最近ターン/ステップ保持、大きな復元予算）を使い、それ以外は上記のクラウド向け節約設定を使います。パネルの **設定 → 一般とストレージ → ローカルモデルのコンテキスト** でクラウド/ローカルを強制したり値を調整できます。

予算超過時、プラグインはターン単位ではなく**ステップ単位でハードリセット**します。

- タスク中（「1 リクエスト + 多数のツールステップ」）はどの pre-step でも発火でき、古いステップを切り、継続ブリーフを注入し、ターン終了を待たずに同じタスクを続けます。
- 置き換えは現在ターンの最初の assistant ノードから始まり、保持区間の末尾まで続きます。現在のユーザーリクエストと runtime/skill/time 通知は保持します。
- 保持区間は最後の `keepRecentTurns` ターン（既定 2）と最後の `keepRecentSteps` ステップ（既定 3）です。切断はステップ境界だけで行い、ツール呼び出しとその結果の間では切りません。
- 継続ブリーフ（`【任务续接】…`、明示的に新しいユーザーリクエストではない）には、現在のリクエスト、最近の進捗、リクエストに関連する最大 3 件の記憶（約 1200 文字）を含みます。
- 計測ごとに 1 回のリセットです。抑制キーには計測したプロンプトサイズが含まれ、新しい計測なしに何度も窓を消せません。
- ターンが次リクエストなしで終わったときは、同じ経路で最新の `keepRecentTurns` ターンを残し、他を消します。
- 手動 `clear` は依然としてトピック類似度を使い、強制全消去はしません。

コンテキストアーカイブ（`aim_context save`）は完全に保存されます。`restore` はアーカイブ全体を再生せず、`restoreMaxChars`（既定 12000）の範囲で最新の内容を描画し、予算が厳しいときは末尾を残します。各ツール結果は最大 8 KiB で描画し、テキストは `source.kind = ai-for-memory`、`source.form = notice` の `user/message` として注入します。これは新しいユーザーリクエストではなく、復元されたアーカイブだと見えるようにするためです。各 assistant ステップにはアーカイブされた `reasoning` の抜粋も付きます。`restoreReasoningChars`（既定 2000）を新しいステップから使い、1 ステップ最大 200 文字で、「現在の推論ではなく、アーカイブされた推論」と表示します。切り詰めた復元は最初に描画したターンを示し、`before=<turn>` を提案します。これを渡すと厳密に古いターンだけを再描画するため、ターン全体が収まるページでは境界ターンを重複せずページ単位で復元できます。予算が境界ターンの途中で切れた場合は `before=<turn + 1>` に繰り上げてそのターンを全文取り直します。境界ターンは重なりますが、前半は失われません。アーカイブ自体が後のターンから始まる場合（以前の整理）は、先行アーカイブ id を示します。

その他の自動処理。

- **スナップショット**（`autoSnapshot`、既定オン）: 5 ラウンドごと、最大 10 件保持。自動スナップショットだけが間引かれ、手動のものは削除されません。
- **リクエストアンカー**（`requestAnchor`、既定オン）: ターンの最初のステップで、最新入力がシステムチェックポイントで新しい実ユーザーリクエストが来ていないとき、短い内部リマインダーで前回のリクエストを再掲します。後のツールステップには注入せず、すでに消されたリクエストを再導入しません。非常に長いターンでは、ツールステップ 16/32/48… に低頻度の「長ステップ タスク リマインダー」を追加し、永続化されたタスクと最新のユーザー補足を再掲します。新しいリクエストではないことを明示し、表示は 1 件だけに保ちます。
- **保持**: `stagingRetentionDays=30` は完全にアーカイブ済みのプロセス記録ファイルだけを消します。`contextRetentionDays=0` と `decisionRetentionDays=0` はアーカイブと意思決定監査を永久に保持します。`autoDecisionRetentionDays=30` はターンごとの活動ログ（`decision_auto_*`）だけを最大 2000 件で間引きます。保持処理は会話ごとに 1 日 1 回、`autoEnabled` とは独立して実行されます。

## 7. 知識

知識レコードは一つの結論です。`text`（一文）、`category`、`tags`、`source`、`evidence`、`confidence`、`verified`、`provenance`、`revision`、`changes`、`created_at` / `updated_at` を持ちます。モデルが書いたレコードは既定で `provenance: model`、`verified: false` です。ユーザーが確認したレコードは信頼され、`context` / `user-confirmed` の出典だけがユーザーの事実になれます。モデルは自分の出力をユーザーの事実と宣言できません。

- **競合**: 既存の知識と矛盾する可能性がある書き込みは保存されません。ツールは候補文書を提示し、ユーザーに確認を求めます。既存の `doc_id` を更新する場合も明示的な確認が必要で、`changes` に監査項目を残します。
- **重要度**: ユーザー確認、出典、証拠、最近の利用、書き換え回数、経過時間から説明可能な 0〜1 のスコアを付けます（ヒットに `importance` + `importance_factors`）。文書化されたタイブレーカーであり、主要な順位信号ではありません。
- **TTL**: `ttlDays`（既定 0 = オフ）。未確認のモデル作成レコードだけに `expires_at` を付け、寿命は重要度で 0.5×〜1.5×に調整します。確認済みの事実は期限切れにならず、確認すると古い期限を消します。期限切れレコードは検索可能ですが ×0.5 で順位付けされます。
- **スイープ**: `aim_memory_admin action=sweep` はプレビュー、`apply=true` は期限切れ知識を `archive/knowledge-expired/` に移動し `_expired.json` に記録します（削除ではなくアーカイブ）。ガード: TTL はモデル作成の未確認レコードにだけ適用し、期限切れレコードはさらに `sweepGraceDays`（既定 7）待つ必要があります。1 回の実行は最大 `sweepMax`（既定 50）件で、それ以上は `force=true` が必要です。`restore=true` は既存ファイルを上書きせずに知識をアーカイブから戻します。
- **バックエンド**: `knowledgeBackend: 'json'`（既定、1 文書 1 ファイル）または `'sqlite'`（JSON にミラーされる単一のクエリ可能 DB）。SQL チャネルはどちらでも動作します。`sqlite` では `aim_search mode=fts5` 用に事前トークン化された `knowledge_fts` FTS5 テーブル（中国語バイグラムを含む）も維持します。
- タグは完全一致（`LIKE '%tag%'` ではない）で、利用重みは会話ごとに 14 日の半減期で減衰します。

## 8. 意思決定と監査

`aim_decide` は賛成 / 反対 / リスクの審査を行います。

| 入力 | 結果 |
| --- | --- |
| `irreversible: true`（リスクに関係なく） | 却下 |
| `irreversible: false` で `recoverable_via` なし | `needs_more_info` |
| 必須項目の欠落 | `needs_more_info` |
| `risk: low` で可逆、回復経路あり | 承認 |
| `risk: high` | 理由の長さだけでは承認しない |

完全な審査（賛成、反対、判定、リスク、可逆性、回復経路）は `decisions` に書き込まれます。リスクラベルは呼び出し側自身の宣言です。ゲートは構造的な一貫性を検査し、ラベルの真偽は検証しません。可逆でない行為を低リスクと宣言する呼び出しは審査ゲートの範囲外で、記録は宣言されたリスクを保持します。

別途、ツールを使ったすべての `turn/end` は `outcome: observed` の活動レコードを `decisions` に追加します。ツールの回数と名前、読み書きしたファイル、失敗、推定リスク（`rm`/`git rm`/`git mv`/`Remove-Item`/kill = high、書き込み = medium、読み取り = low）を含みます。推定は `sudo`/`env`/`timeout`/シェルの `-c`/`xargs`/`find -exec`/`$()` を展開しますが、エイリアスや未知のラッパーは解決しません。監査のヒントであり、セキュリティゲートではありません。`autoDecisionLog: false` で無効化できます。活動レコードが知識へプロモートされることはなく、ファイル名の接頭辞ではなく明示的なフィールドで本物の審査と区別されます。

## 9. 11 個のツール

| ツール | 用途 | モード |
| --- | --- | --- |
| `aim_memory` | 書き込みの入口: `stage`、`archive`、`remember`、`learn`、`incident`、`status`、`diagnose` | `core` |
| `aim_search` | 会話をまたぐ知識検索（`scope`、`category`、`route`、`mode`、`top_k`、`detail`） | `core` |
| `aim_context` | 会話コンテキスト: `save`、`clear`、`restore`、`list`、`status`、`sessions` | `core` |
| `aim_decide` | 高リスク / 不可逆な意思決定の審査（参考情報。通常活動は自動記録） | `full` |
| `aim_user` | ユーザー層（第七レイヤー、AI 向け。core に含まれ `enabledTools` で外せる）: 共有プロフィールまたは会話別プロフィールの好み、スタイル、習慣、境界、環境、目標。各項目はこの会話のみ・共有・指定会話への共有を選べます。注入はオプトイン | `core` |
| `aim_skill` | オンデマンドのローカル技能ライブラリ: `SKILL.md` フォルダに対する `search` / `read` / `list` / `import` / `remove`。本文を明示的に読むまでカタログ行だけを返し、自動注入しない | `full` |
| `aim_memory_admin` | `snapshot`、`restore`、`restorepoints`、`list`、`promote`、`forget`、`index`、`export`、`sweep` | `full` |
| `aim_ask` | 設定済み外部チャットモデルへの単発呼び出し | `full` |
| `aim_api` | DSH クラウドモデルプロバイダと制限の検査・保存・テスト | `full` |
| `aim_repair` | セッションログの検査と修復 | `full` |
| `aim_related` | 知識の関連検索（概念・関係・証拠の経路） | `full` |

すべてのパラメータスキーマは実行前に検証されます。DSH 登録が型・列挙・範囲・必須項目を検査し、不正な呼び出しはハンドラに入らずフィールドごとの説明を返します。MCP の `tools/call` も同じエラーに `-32602` を返します。

## 10. 設定リファレンス

以下はプラグインの既定値です。すべてのキーはパネルまたはプラグイン設定で変更できます。ウィザード専用キーはその旨を記します。

### コンテキストと自動処理

| キー | 既定値 | 意味 |
| --- | --- | --- |
| `autoEnabled` | `true` | 自動要約・アーカイブ・知識パス |
| `autoEveryRounds` | `5` | N ラウンドごとにも実行 |
| `contextUsagePercent` | `50` | ハードリセットの使用率しきい値 |
| `contextMaxTokens` | `60000` | 入力トークンの絶対上限（0 = オフ）。先に達した方の予算で整理。窓が小さい外部（Web）モデルを守るためのもので、大きな窓では割合より先に発火します（80,000 ≈ 1M の 7.6%） |
| `contextResetCooldownSteps` | `20` | 同じターン内の二回のプレッシャーリセット間の最小ステップ数（0 = オフ） |
| `contextResetsPerTurn` | `0` | 1 ターンあたりの最大リセット数（既定 0 = 無制限、クールダウンで抑制、次のターンでカウントリセット） |
| `keepRecentTurns` / `keepRecentSteps` | `2` / `3` | リセット後に保持する区間 |
| `maxClearTurns` / `minClearChars` / `maxClearChars` | `8` / `200` / `120000` | トピック整理の範囲 |
| `restoreMaxChars` | `12000` | 復元予算。末尾優先 |
| `restoreReasoningChars` | `2000` | 復元時のアーカイブ推論抜粋の総予算（新しいステップ優先、1 ステップ ≤200 文字、0 = オフ） |
| `maxContextChars` | `30000` | 1 アーカイブあたりの最大文字数 |
| `autoSnapshot` / `autoSnapshotEvery` / `autoSnapshotMax` | `true` / `5` / `10` | 自動スナップショット |
| `requestAnchor` | `true` | チェックポイントステップで前回リクエストを再掲。長ステップ タスク リマインダーも制御 |
| `userProfileInject` | `false` | ユーザー層の自動注入スイッチ（既定オフ）。`aim_user` は core ツールセットに含まれ `enabledTools` で外せます。このスイッチは会話ごとに短いプロフィールブロックを一度注入するかだけを決めます |
| `userProfileInjectChars` | 400 | 1 ターンあたりの注入予算（文字、0〜4000、0 = プロフィールは保持して注入しない） |
| `topicalClear` | `true` | 類似度ベースのトピック整理 |
| `similarityThreshold` | 内部既定値 | トピック整理の類似度しきい値 |
| `userProfileDefaultScope` | `session` | 新しいユーザー層エントリの既定の可視範囲（`session` または `shared`） |

### 検索

| キー | 既定値 | 意味 |
| --- | --- | --- |
| `retrievalMode` | `auto` | `local` / `embedding` / `hybrid` / `auto` |
| `retrievalOverrides` | `{}` | 機能別の上書き（`knowledge`、`context`） |
| `defaultTopK` | `5` | `aim_search` の既定結果件数 |
| `queryExpand` | `true` | アンカースコープの指示語クエリ展開（ローカル・決定的） |
| `localRerank` | `false` | Rerank エンドポイントでローカル候補を再ランク |
| `llmRewrite` | `false` | Chat エンドポイントで薄いクエリを言い換え |
| `recencyWeight` | `0.35` | Recency チャネルの RRF 重み。フォローアップ質問のみ（時刻は書き込みと**初回**読込の遅い方、通常クエリは 0 にゲート） |
| `recencyGapFill` | `2` | 明示的フォローアップで補完する最近文書数 |

### 知識と保持

| キー | 既定値 | 意味 |
| --- | --- | --- |
| `knowledgeBackend` | `json` | `json`（1 文書 1 ファイル）または `sqlite` |
| `ttlDays` | `0` | 未確認のモデル知識の TTL（0 = 無期限） |
| `sweepGraceDays` / `sweepMax` | `7` / `50` | スイープの猶予期間と 1 回あたり上限 |
| `redactSecrets` | `true` | 書き込み前に認識可能な資格情報を伏せる |
| `maxContentChars` | `20000` | 保存する内容の最大長 |
| `autoKnowledge` / `autoKnowledgeLimit` | `true` / `10` | 自動パスでの知識抽出 |
| `stagingRetentionDays` | `30` | 完全にアーカイブ済みのプロセス記録を N 日後に削除 |
| `contextRetentionDays` / `decisionRetentionDays` | `0` | アーカイブ / 意思決定監査を自動削除しない |
| `autoDecisionRetentionDays` | `30` | ターンごとの活動記録を間引き |

### 外部モデル

| キー | 既定値 | 意味 |
| --- | --- | --- |
| `externalBaseUrl` / `externalModel` / `externalApiKey` | 空 | OpenAI 互換チャットエンドポイント |
| `externalEmbedBaseUrl` / `externalEmbedModel` / `externalEmbedApiKey` | 空 | Embedding エンドポイント |
| `externalRerankBaseUrl` / `externalRerankModel` / `externalRerankApiKey` | 空 | Rerank エンドポイント |
| `externalTimeoutMs` | `60000` | Chat/Embedding リクエストのタイムアウト |
| `archiveExternal` / `knowledgeExternal` / `contextExternal` | `false` | アーカイブ分類、知識抽出、コンテキスト要約にモデルを使う |
| `contextExternalTimeoutMs` | `20000` | pre-step 要約の待機上限 |

API キーはローカル設定にだけ保存されます。パネルはキーが保存済みかを表示しますが、値は返しません。保存されたキーはプロバイダの**オリジン**（scheme + host + port）に紐付けられます。別オリジンにプロバイダを変更するとキーの再入力が必要になり、`baseURL` を書き換えるだけで既存キーを攻撃者のサーバーへ向けることはできません。

### ローカルエンジン、ツール、ケイパビリティ

| キー | 既定値 | 意味 |
| --- | --- | --- |
| `workerMode` | `auto` | `auto` は CPU とメモリに従う（小規模ホストでは worker を無効化）、`off` はメインスレッドで検索、`max` はメモリ予算内で上限を 4 に上げる |
| `toolsMode` | `core` | `core`（4 ツール）または `full`（11 ツール）。`enabledTools` でツールごとに上書き可能（`null` = 既定、`[]` = なし） |
| `enabledTools` | `null` | モデル公開だけを制御。モデルに見せるツールの完全なリスト。`null` は `toolsMode`、`[]` は全ツールスキーマを隠す。機能自体はパネル/MCP/自動処理で動き続ける |
| `disabledFeatures` | `[]` | 機能全体のゲート。モデルスキーマなし、パネル/MCP/外部からの実行拒否、関連する自動処理も停止。既存データは保持 |
| `engineLifecycle` | `manual` | ローカル llama.cpp エンジンのライフサイクル |
| `enginePreferredEmbedding` / `enginePreferredRerank` | 空 | Always on / Per turn 用の、種類ごとの優先モデル id |
| `engineStartCount` | `1` | 種類ごとに自動起動する代替モデル数（0〜20、0 で自動起動なし）。リクエスト並列数のノブではない |
| `engineParallelSlots` | 1 コアなら `1`、制約ホストなら `2`、それ以外は `4` | Embedding/Rerank 用の llama-server スロット数（1〜8）。既定は worker 予算に従う |
| `engineStartupTimeoutMs` | `120000` | 起動タイムアウトのグローバル既定値（1000〜600000 ms）。モデル自身の `startupTimeoutMs` が優先 |
| `libraryCacheBytes` | `67108864` | 知識索引/ベクトルキャッシュの常駐バイト予算（1 MiB〜1 GiB） |
| `libraryCacheMinEntries` | `1` | 常駐最低件数（1〜64）。間引かれず固定される |
| `libraryCacheMinBytes` | `0` | 常駐最低バイト数（0〜256 MiB） |
| `localModelsRoot` / `localLlamaServer` | 空 | カスタムモデルディレクトリ / llama-server バイナリ |
| `capabilityExport` / `capabilityForget` / `capabilityRepair` / `capabilityMcp` / `capabilityApi` | `false` | 破壊的なケイパビリティ。すべて既定オフ |
| `mcpEnabled` | `false` | MCP エンドポイント |
| `mcpTools` | `[]` | MCP ツールのホワイトリスト（空 = 六つすべて） |
| `skillDirs` | `[]` | 追加の読み取り専用スキルルート（各下に `<name>/SKILL.md`、絶対パスまたはワークスペース相対）。管理ルートは `<memory root>/skills` で、名前衝突時は管理側が優先 |
| `skillMaxChars` | `12000` | `aim_skill action=read` の本文上限（1000〜60000）。超える本文はファイルパスを添えて切り詰め |

## 11. プライバシー、セキュリティ、外部送信

### 何がマシンの外に出るか

| エンドポイント | 送る内容 | 送るとき |
| --- | --- | --- |
| Chat（`externalBaseUrl`） | プロンプト/ターン本文、アーカイブまたは知識の本文 | `aim_ask`、または `archiveExternal` / `knowledgeExternal` / `contextExternal` がオンのとき |
| Chat、クエリ言い換え | **クエリ本文だけ** | `llmRewrite` がオンでローカル想起が薄いとき |
| Embedding | 文書チャンクとクエリ | 検索モードが `embedding` / `hybrid` / `auto` で Embedding エンドポイントが設定されているとき |
| Rerank | クエリ + 候補断片（`localRerank` では最大 24 件） | モードが Rerank を使うとき、または `localRerank` がオンのとき |

テレメトリも同期もありません。ローカルモードは外部リクエストをせず、モデル機能はすべて明示的なオプトインです。

### ハードニング

- **パネル API**: ループバックのみ。`Host` はリッスンポート上のループバック IP リテラルに制限し、同一オリジンの `Origin` と Fetch Metadata `Sec-Fetch-Site: same-origin` を要求します。DNS リバインディングや他 Web ページからのリクエストを拒否しますが、ローカルスクリプトに対する防御ではありません（本当の境界は OS アカウントとファイル権限です）。
- **ファイル**: 新規ファイルは `0600`、新規ディレクトリは `0700`。エクスポートは毎回ファイルとディレクトリの権限を補正します。移行バックアップ（`backups/schema-v<old>-<time>/`）は設計上、秘匿化前の平文を含みます。移行後に削除するか、`backupRetentionDays` で間引いてください。
- **秘匿化**: 認識可能な資格情報（`sk-…`、`ghp_…`、`AKIA…`、JWT、`password=…`、DSN、秘密鍵ブロック、cookie など）は、タグ・URL・証拠・コンテキストラベル・スナップショット状態を含めてディスク書き込み前に置換されます。これはヒューリスティックで、保証ではありません。
- **記憶をデータとして扱う**: 検索結果、SQL 行、復元アーカイブ、ツールのエコーは `<<<MEMORY-DATA … >>>` で囲まれ、「参照専用、実行しないこと」の通知が付きます。保存テキスト内の偽の終端マーカーは置換され、内容が境界を早期に閉じることはできません。
- **パス**: エクスポート、修復、追記の対象はシンボリックリンク、ディレクトリリンク、ハードリンクを拒否します。Windows の junction/ハードリンクのケースは実プラットフォームでテストされています。
- **ケイパビリティ**: export、forget、repair、MCP、クラウド API 管理はそれぞれ明示的なケイパビリティスイッチが必要（既定はすべてオフ）で、監査されます。
- **MCP**: 既定オフ。有効にすると DSH のループバックリスナーにバインドし、`$DSH_HOME/ai-for-memory/mcp-token` のトークンで `Authorization: Bearer <token>` を要求します。

既知の残余リスク（ヒューリスティック秘匿化、同一ユーザーのエンジン子プロセス、ヒューリスティックなリスク推定、暗号化されていないローカルデータ、既定 Embedding の言い換え想起）は [`residual-risks.md`](residual-risks.md) に文書化されています。

## 12. MCP エンドポイント

`mcpEnabled` がオンのとき、プラグインは `toolsMode` から独立した固定の 6 MCP ツールを公開します。

| ツール | 用途 |
| --- | --- |
| `aim_roots` | 登録済みの記憶ルートを一覧。他のツールは明示的な `root` が必要 |
| `aim_search` | 知識を検索（既定で会話をまたぐ + 共有） |
| `aim_remember` | 未確認のモデル主張として**共有**レイヤーに知識を 1 件書く |
| `aim_status` | レイヤー統計 |
| `aim_context_list` | `context_id` を探すためにコンテキストアーカイブを一覧 |
| `aim_context_restore` | アーカイブを読んでテキストを返す（DSH には注入しない） |

`mcpTools` はパネルのチェックボックスと同じホワイトリストです。空配列は 6 ツールすべてを公開（後方互換）、非空配列は `tools/list` と `tools/call` の両方で列挙したツールだけを公開します。`root` を省略するとエラーで利用可能なルートを列挙し、エンドポイントが既定ルートを推測することはありません。

## 13. テストと品質ゲート

```bash
npm test          # node --test test/*.test.mjs
npm run check     # ESLint + tsc --noEmit (strict) + noImplicitAny ratchet + metadata/docs consistency
npm run coverage  # global lines ≥93%, functions ≥92%, branches ≥82%, plus per-file floors
```

CI は Linux、Windows、macOS で Node 22 と 24 の全テストスイートと `npm run check` を実行します。カバレッジは Ubuntu + Node 22 でのみ実行します。検索ベンチマーク（`npm run bench:scale` / `bench:recall`）は手動で、別途文書化されています。リリースタグは署名され、公開ワークフローは署名を検証し、npm provenance 付きで公開し、成功後にだけ GitHub Release を作成します。

## 14. ドキュメントマップ

詳細ドキュメントは中国語です。

| ドキュメント | 内容 |
| --- | --- |
| [`README.md`](../README.md) | 概要、クイックスタート、ツール一覧、バージョン履歴 |
| [`installation.md`](installation.md) | インストール、アップグレード、データディレクトリ |
| [`features.md`](features.md) | 機能の完全な解説 |
| [`tools.md`](tools.md) | すべてのツールとパラメータ |
| [`panel.md`](panel.md) | Web パネルのツアー |
| [`search.md`](search.md) | 検索、RRF、SQL、RAG、rerank/rewrite |
| [`context.md`](context.md) / [`context-clearing.md`](context-clearing.md) | 自動処理とコンテキスト整理の仕組み |
| [`knowledge.md`](knowledge.md) | 知識の形、競合、重要度、TTL、スイープ |
| [`configuration.md`](configuration.md) | すべての設定キー |
| [`quality-modes.md`](quality-modes.md) | 既定と高品質の検索モード |
| [`models.md`](models.md) | ローカルモデルと llama.cpp エンジン |
| [`mcp.md`](mcp.md) | MCP エンドポイント |
| [`security.md`](security.md) / [`security-architecture.md`](security-architecture.md) / [`residual-risks.md`](residual-risks.md) | プライバシー、脅威モデル、残余リスク |
| [`development.md`](development.md) | ビルド、テスト、リリース手順 |
| [`benchmarks.md`](benchmarks.md) / [`recall-benchmark.md`](recall-benchmark.md) / [`adversarial.md`](adversarial.md) | 規模、想起、敵対的評価 |
| [`CHANGELOG.md`](../CHANGELOG.md) | リリースノート |
