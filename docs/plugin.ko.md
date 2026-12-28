# AI for Memory — DeepSeek Harness를 위한 계층형 프로젝트 기억

> 최신 릴리스는 [CHANGELOG](../CHANGELOG.md)를 참고하세요. AI for Memory는 **DeepSeek Harness (DSH)**용 프로젝트 수준 기억 플러그인입니다. 정확성 레이어 여섯 개와 AI용 사용자 프로필 레이어, `aim_*` 도구 열한 개, 웹 패널, 대화별 격리, 복원 가능한 컨텍스트 정리, BM25/SQL/RAG 검색, 충돌 확인이 있는 지식(편집 후 확인), 위험 검토가 포함된 의사결정을 갖추고 있으며 DSH 번들로 설치할 수 있습니다.
>
> 이 페이지는 한국어 진입점입니다. [`docs/`](.) 아래의 상세 문서는 중국어로 작성되어 있으며 내용이 다를 때는 중국어판을 기준으로 합니다. 영어 개요는 [plugin.en.md](plugin.en.md), 일본어 개요는 [plugin.ja.md](plugin.ja.md)를 참고하세요.

---

## 1. 한눈에 보는 설계

- **JSON이 원본입니다.** 모든 레코드는 읽을 수 있는 JSON 파일입니다. SQLite, RAG 색인, 내보내기는 파생 뷰입니다. 파생 뷰가 망가져도 JSON 원본은 망가지지 않으며 모든 뷰를 다시 만들 수 있습니다.
- **로컬 우선.** 모델을 설정하지 않아도 어휘 검색, 컨텍스트 정리, 지식 추출(규칙), 의사결정 검토가 모두 오프라인으로 동작합니다. 엔드포인트를 설정하고 해당 기능을 활성화하지 않는 한 네트워크 요청을 하지 않습니다.
- **표준 Node.js 기능 중심.** `node:sqlite`, `zlib`, `crypto` 같은 내장 기능을 사용하며 `better-sqlite3`, ONNX 런타임, 내장 벡터 DB가 필요 없습니다.
- **모델 출력은 사실이 아닙니다.** 모델이 쓴 지식은 `provenance: model` / `verified: false`로 시작하고 검색에서 하위로 밀리며, 사용자가 확인해야 비로소 확정된 사실이 됩니다.
- **기억은 데이터이지 지시가 아닙니다.** 모델 컨텍스트에 주입되는 모든 것(검색 결과, SQL 행, 복원 아카이브)은 `<<<MEMORY-DATA … >>>` 경계로 감싸고 실행하면 안 되는 참조 데이터라고 명시합니다.
- **대화는 기본적으로 비공개입니다.** 대화를 가로지르는 검색은 사용자가 명시적으로 공개한 대화만 봅니다. `scope=all`은 공유 레이어를 기본으로 포함하며 `include_shared=false` 또는 `scope=session`으로 제외합니다.

## 2. 요구 사항과 설치

| 항목 | 요구 사항 |
| --- | --- |
| Node.js | **22.15 이상** (`node:sqlite`, `zlib` zstd) |
| DSH | **0.2.0-rc.1 이상** (번들 호환성) |
| 런타임 의존성 | 없음(DSH가 제공하는 필요한 모듈 제외) |

플러그인 마켓 또는 패키지 이름으로 설치합니다.

```bash
dsh plugin --profile <profile> add dsh-ai-for-memory
```

로컬 체크아웃을 사용하는 경우.

```text
plugin_manager action=install_bundle target=<path to dsh-ai-for-memory>
```

기본 기억 디렉터리는 `$DSH_HOME/ai-for-memory/`(보통 `~/.dsh/ai-for-memory/`)입니다. `root` 설정으로 바꿀 수 있습니다. 파일은 `0600`, 디렉터리는 `0700`으로 생성되며 구버전이 쓴 파일도 첫 스캔에서 권한이 올라갑니다.

### 도구 등록 모드

`toolsMode`의 기본값은 `core`이며 일상적으로 쓰는 4개 도구(`aim_memory`, `aim_search`, `aim_context`, `aim_user`)를 등록합니다. `aim_related`, `aim_skill`, `aim_decide`, `aim_memory_admin`, `aim_ask`, `aim_api`, `aim_repair`는 `toolsMode: 'full'` 또는 `enabledTools`로 명시해야 합니다. 일반적인 도구 활동은 자동으로 기록되며 `aim_decide`는 선택적 서면 검토만 담당합니다. `aim_search related=true`로 관련 항목을 바로 덧붙일 수 있고, `aim_skill`은 선택적 로컬 스킬 라이브러리입니다(DSH 스킬은 DSH 자체 진입점 사용). 패널 설정에는 각 도구에 두 개의 스위치가 있습니다. **모델**은 스키마 노출만 제어하고(`enabledTools`; `null` = `toolsMode`를 따름, 배열 = 지정한 도구만 등록, `[]` = 모델에는 보이지 않지만 패널/MCP/자동 처리에서는 계속 동작), **전체**는 기능 자체를 중지합니다(`disabledFeatures`; 모델 스키마 비공개, 패널/MCP/외부 API에서 거부, 주입·정리·미리 읽기·의사결정 로그·지식 프로모션·스냅샷 같은 자동 처리도 중지. 기존 데이터는 유지). MCP 엔드포인트는 이 스위치와 독립적입니다(§12).

## 3. 일곱 개 레이어

| 레이어 | 내용 | 존재 이유 |
| --- | --- | --- |
| `staging` | 최근 일을 한 줄씩 기록하는 프로세스 로그 | 압축하지 않고 먼저 의사결정·오류·UI 사실을 남김 |
| `archive` | 같은 기록을 한 번에 분류한 뷰 | 프로세스 로그를 재사용 가능하게 함. `stage`가 둘 다 쓰므로 archive는 두 번 일하는 단계가 아니라 뷰 |
| `snapshots` | 상태 객체의 정확한 스냅샷 | 나중에 정상 상태로 복원 |
| `knowledge` | 레코드 1개 = 결론 1개 | 검토 가능·검색 가능·내보내기 가능한 프로젝트 사실 |
| `decisions` | 찬반과 위험 검토 | 고위험 선택의 이유를 남김 |
| `contexts` | 대화의 완전한 아카이브 | 오래된 턴을 잃지 않고 컨텍스트에서 제거 |
| `user` | 사용자 프로필(공유 + 대화별) | AI용 일곱 번째 레이어. 선호·표현 스타일·습관·경계 등. 공유 행은 모든 대화, 대화 행은 그 대화에만 적용되며 `viewers`로 지정한 대화와도 공유할 수 있음. 여섯 정확성 레이어에는 포함하지 않음 |

처음 여섯 레이어는 정확성 레이어로, 프로젝트 사실, 의사결정 이유, 정리된 컨텍스트의 보관 위치를 답합니다. 일곱 번째 `user`는 AI용이며 모델의 답변 방식을 조정하기 위한 것으로 정확성 통계에는 의도적으로 넣지 않습니다.

트리거 전달률은 **레이어도 성공 지표도 아닙니다**. `metrics/hit-rate.json`은 트리거 종류·시그니처·문서별 시도/주입을 기록하고, 수확이 없는 시그니처를 보류하고, 식은 문서를 하위로 보냅니다. 주입은 노출일 뿐 모델이 주석을 사용했다는 증거가 아닙니다. 강제 프로브 결과는 `metrics/counterfactual.jsonl`에 있고 진단 페이지가 억제 실패율을 표시합니다. 콜드 회복은 관찰이지 인과가 아닙니다. 이는 정확도를 빠르고 높이기 위한 것이며 진단 페이지에 표시되고 기억 내용으로는 세지 않습니다.

지식은 깔때기의 정점입니다. 프로세스 로그와 아카이브는 검토 가능한 지식 카드로 프로모션할 수 있고, 대화는 턴을 컨텍스트에서 지우기 전에 아카이브할 수 있습니다. 스냅샷과 컨텍스트 아카이브는 독립된 저장소이며 `aim_memory_admin action=restorepoints`로 함께 나열할 수 있습니다.

## 4. 대화 격리

각 DSH 대화는 자체 디렉터리 트리를 가집니다.

```text
sessions/s_<hash>/
├── session.json
├── staging/       archive/       snapshots/
├── knowledge/     decisions/     contexts/     rag/
```

디렉터리 이름은 Session id의 안정적인 해시이며 원래 id를 쓰지 않습니다. 범위는 세 가지입니다.

- **`session`**(쓰기 기본값): 그 대화만;
- **`shared`**: 기억 루트 아래의 공통 레이어이며 모든 대화에서 읽을 수 있음;
- **`all`**: 이 대화 + 명시적으로 공개된 대화 + 공유 레이어. 공유 레이어는 기본으로 포함되며 `include_shared=false` 또는 `scope=session`으로 제외합니다. 비공개 대화는 이름과 내용을 노출하지 않고 개수만 알립니다.

`all`은 "디스크의 모든 디렉터리"가 아닙니다. 대화가 다른 사람에게 읽히는 것은 사용자가 대화별로 허용한 뒤에만 가능합니다.

| 설정 | 읽을 수 있는 상대 | 저장 형식 |
| --- | --- | --- |
| 비공개(기본) | 자신만 | `public: false`, viewers 없음 |
| 특정 대화 | 선택한 대화(여러 선택 가능) | `viewers: ["session-…"]` |
| 모든 대화 | 모든 대화 | `public: true` |

권한은 비대칭입니다(A가 B에게 공개해도 B가 A에게 공개할 필요는 없음). 대화를 닫으면 `viewers`가 지워지고 오래된 허가가 남지 않습니다. 사용 가중치도 분리됩니다. 대화마다 `knowledge/_usage.json`이 있고 히트는 14일 반감기로 감쇠하며, 다른 대화의 문서를 써도 그 문서를 호출자의 사용 파일에 쓰지 않습니다.

## 5. 검색

### 5.1 로컬(모델 불필요) 스택

`aim_search`의 기본값은 `mode=bm25`입니다. 로컬 스택은 세 채널을 융합합니다(`knowledgeBackend=sqlite`일 때는 `mode=fts5`로 SQLite FTS5 채널도 선택적으로 사용할 수 있습니다. 진단 페이지는 `node:sqlite`와 FTS5를 별도로 검사하고 실패 이유를 표시합니다).

1. **어휘 BM25** — 문서 본문에 더해 분류·태그·출처도 대상입니다. 본문에 없는 메타데이터 용어도 한 번만 색인에 추가되어(이중 계산하지 않음) 태그나 출처로 본문에 없는 문서를 찾을 수 있습니다. 600자를 넘는 문서는 360자씩, 80자 겹침으로 문단·문장 경계를 우선해 분할됩니다. 반환되는 히트는 상위 문서 그대로이며 `chunked`, `chunk_index`, `chunk_start`, `chunk_chars`가 붙습니다.
2. **해시 벡터** — 결정적 128차원 FNV-1a 토큰 벡터입니다. 저렴한 유사 의미 채널이며 실제 임베딩 모델의 대체가 아닙니다. 쿼리와 토큰을 공유하지 않는 문서는 점수가 0이 되고 충돌만으로 `vector`/`hybrid` 결과에 들어오지 않습니다.
3. **Recency** — 명시적 후속 질문("아까", "조금 전", "전에 말했던" 등)일 때만 활성화됩니다. 일반 쿼리는 관련도만으로 순위를 매깁니다. 후속 질문에서는 72시간 이내에 활성인 문서를 `updated_at`과 대화의 `_usage.json` **첫 읽기** 타임스탬프 중 늦은 쪽으로 정렬하고 세 번째 채널로 융합합니다(`recencyWeight`, 기본 **0.35**). 마지막 사용이 아니라 첫 사용을 기준으로 함으로써 검색할 때마다 그 문서가 스스로를 계속 끌어올리는 것을 막습니다. 후속 질문에서는 추가로 `recencyGapFill`(기본 2)개의 최근 문서를 쿼리와 단어를 공유하지 않아도 보충하고 `recency_only=true`를 붙입니다.

세 채널은 RRF로 융합합니다. 로컬 채널은 `k=10`, 대화 간 통합도 `k=10`입니다. `k=60`(원 논문의 RRF 값)은 여기서는 과거로 취급했습니다. 60에서는 두 채널에서 26위 이내인 문서가 단일 채널 1위를 이기며, "둘 다 그럭저럭"이 "한쪽만 강한 의미 히트"를 묻는 실패를 초래하기 때문입니다. `k=10`에서는 그것이 5위로 좁혀집니다. 실제로 순위를 매긴 채널만 가중치를 기여하며 그 채널이 순위를 매기지 않은 문서는 1위로 취급하지 않습니다. 신뢰도와 "미확인 모델 주장" 페널티는 융합 후에 다시 적용되어 순위가 그것들을 삼키지 않습니다. 여러 저장소를 검색할 때는 IDF가 코퍼스 크기에 따라 커지므로 각 저장소를 고유 스케일로 순위 매기고 생 BM25가 아니라 순위로 통합합니다. 그렇지 않으면 큰 저장소가 작은 저장소를 체계적으로 이깁니다.

각 히트는 기여한 채널(`bm25_rank` / `vector_rank` / `recency_rank`, `recency_at`, `RRF=…`), 원래 대화, 사용 가중치, 확인 상태, summary/full-text 모드를 보고합니다.

### 5.2 SQL 채널

건수, 집계, "최신 N건", 태그, 신뢰도, 미확인 모델 주장, 정확한 id에는 JSON 문서를 임시 읽기 전용 SQLite DB에 불러오고 질문을 단일 `SELECT`/`WITH`로 변환합니다.

- 쓰기 없음. `load_extension`, `readfile`, `writefile`, `fts3_tokenizer` 같은 확장·파일 함수는 거부됩니다.
- `knowledge_docs` 테이블과 `json_each()` / `json_tree()`만 허용하며 내부 테이블, 그 외의 `JOIN`, 자기 조인은 파싱 시 거부됩니다.
- 모든 `SELECT`는 `WITH q AS (…) SELECT * FROM q LIMIT 50`으로 감싸지며 끝의 `) --`로 상한을 풀 수 없습니다. 최대 50행, 값당 2 MiB, 결과당 16 MiB를 반환합니다.
- 임시 DB는 문서 집합별로 캐시되며 캐시 키는 모든 뷰 컬럼(`tags`, `evidence`, `changes`, `created_at` 등)을 포함하므로 태그만 편집하거나 데이터를 이전해도 오래된 뷰에서 답하지 않습니다.
- 대화를 가로지를 때 같은 `doc_id`는 원래 대화별로 1행을 유지합니다. `COUNT(*)`는 복사본 수, `COUNT(DISTINCT doc_id)`는 서로 다른 사실의 수입니다.

### 5.3 검색 모드와 RAG 색인

"검색 모드"는 검색이나 유사도가 필요한 모든 곳에서 쓰는 플러그인 전체 설정입니다. RAG는 지식 베이스에서의 그 구현이며 별도의 마스터 스위치가 아닙니다.

| 모드 | 필요한 것 | 동작 |
| --- | --- | --- |
| `local` | 없음 | BM25 + 해시 벡터 + recency. 색인도 모델 호출도 없음 |
| `embedding` | Embedding 엔드포인트 | 의미 검색 + 로컬 BM25를 RRF로 융합. Rerank 불필요 |
| `hybrid` | Embedding + Rerank | 의미 검색 후 재순위. 최고 정확도 |
| `auto`(기본) | 동작 중인 것 | 두 로컬 엔진이 모두 동작 중이면 듀얼 모델, Embedding만 있으면 단일 모델, 둘 다 없으면 `local` |

모드는 기능별로 덮어쓸 수 있습니다. **지식 베이스 검색**(`aim_search` / SQL / 패널 검색)은 모드가 local이 아니면 RAG 색인을 사용하고, **주제 단위 컨텍스트 정리**는 유사도에 Embedding 엔드포인트를 직접 사용하며 색인을 만들지 않고 Rerank도 필요로 하지 않습니다.

RAG가 활성화되면.

- 최신 `maxDocs=1000`개의 지식 문서만 색인합니다(`ragMaxDocs`, 50–10000). 매니페스트는 `considered`, `truncated`, `deduped`(동일 분류 내 cosine ≥ 0.95)를 별도로 기록합니다.
- 긴 문서는 청크별로 임베딩합니다. 각 청크와 짧은 문서는 결정적 컨텍스트 헤더(분류 / 태그 / 출처)를 가지며, 색인은 본문의 완전한 복사본이 아니라 그 작은 헤더와 본문 참조만 저장합니다.
- 색인은 파일 mtime이 아니라 매니페스트의 콘텐츠 해시로 캐시됩니다. 재구성은 Node 이벤트 루프를 막지 않는 비동기 프로세스 간 쓰기 잠금을 사용합니다.
- 루프백 Embedding 엔드포인트(로컬 llama.cpp / Ollama / LM Studio)에서는 자동 정리를 포함한 지식 쓰기가 7초 디바운스 후 증분 재구성을 트리거합니다. 클라우드 엔드포인트는 새 기억을 자동 업로드하지 않으며 명시적 `action=index`가 필요합니다. 실패한 재구성은 30초 / 2분 / 5분 후 재시도하고, 그 후에는 다음 쓰기까지 포기합니다.
- `aim_memory_admin action=index full=true`(또는 패널의 "모두 재구성")는 오래된 벡터를 무시하고 모두 다시 임베딩합니다. 실패해도 오래된 색인은 깨지지 않습니다.
- 결과에는 `RRF=…｜RAG#n｜BM25#m`가 붙습니다. 의미적 dedup으로 떨어진 문서도 BM25로 도달할 수 있습니다.

### 5.4 결정적 쿼리 이해

- 원래 쿼리는 항상 첫 번째 변형입니다. 플러그인은 최대 두 개의 결정적 변형을 추가합니다. 끝의 질문 조사를 제거한 것(중국어 `吗/呢/吧/么`)과 신뢰도 높은 동의어 치환을 약간 넣은 것(port↔端口, token↔令牌, delete↔删掉 등)입니다. 원래 단어는 절대 치환하지 않습니다.
- **지시어가 있는 짧은 질문**("전에 그 bug", "아까 그 포트")은 직전 대화를 사용해 검색 전에 확장됩니다. 확장은 앵커 범위이며 질문 자체의 내용어(`bug`, `端口`)가 언급된 문장을 찾고(앵커가 없으면 새 3문장), 조사·대명사·전치사·장소 접미사·짧은 연결 동사 목록으로 문장을 나누고, 빈도 기반 문자 바이그램이 아닌 내용 세그먼트 전체(`导出目录`, `符号链接`)를 가져옵니다. 전치사+앵커(`对端口`)와 앵커+동사 꼬리(`端口固定为`)는 버립니다. 확장은 로컬 BM25 경로에서만, 원래 쿼리가 후보 창을 채우지 못했을 때만 사용하며, 절반 가중치의 보충 전용 변형으로 끝에 추가합니다. 원래 쿼리가 매칭한 문서를 밀어내는 일은 결코 없습니다.
- 변환은 오프라인이며 결정적입니다. 기본적으로 모델을 호출하지 않습니다.

### 5.5 선택적 모델 단계(명시적 외부 전송)

두 가지 옵트인 단계가 로컬 검색을 강화합니다. 둘 다 기본은 **꺼짐**이며 실패 시 일반 BM25 순위로 돌아갑니다.

- **`localRerank`**(기본 꺼짐): 로컬 후보 상위 24개를 텍스트 조각과 함께 Rerank 엔드포인트로 보내 재정렬합니다("recall → rerank" 표준 2단계 파이프라인). Rerank 모델이 설정되지 않았거나, 요청이 실패했거나, 모델이 모두 0/퇴화 점수를 반환하면 BM25 순위를 유지합니다. 재순위 대상 밖의 후보는 그 뒤에 원래 순위로 이어집니다. 적용 시 재순위되었다고 출력하며 `BM25#`는 채널 내 어휘 순위를 보여줍니다.
- **`llmRewrite`**(기본 꺼짐): 원래 쿼리로 로컬 후보가 `top_k` 미만일 때만 **쿼리 본문만**(기억 내용은 보내지 않음) Chat 엔드포인트로 보내 최대 3개의 바꿔 말하기를 얻습니다. 각 바꿔 말하기는 그 자체 검색이 실제로 만들어낸 BM25 증거(원래 쿼리에 대한 상위 3개 점수 질량)로 점수를 매기고, 최대 2개를 원래 행 뒤에 절반 가중치로 채택합니다. 아무것도 검색하지 못한 바꿔 말하기는 버립니다. 모델 없음, 요청 실패, 해석 불가능한 응답, 모든 바꿔 말하기가 빗나간 경우에는 짧은 주석과 함께 원래 결과로 돌아갑니다.

## 6. 컨텍스트 관리

자동 정리(`autoEnabled`, 기본 **켜짐**)는 매 모델 요청 전과 `turn/end`에 컨텍스트 예산을 검사합니다.

- `autoEveryRounds` 턴마다(기본 5), 또는
- 사용률이 `contextUsagePercent`(기본 **50%**)에 도달했을 때, 또는
- 측정된 입력이 `contextMaxTokens`(기본 **60000 토큰**)를 초과했을 때. 1M 토큰 창에서는 50%가 500k 토큰/요청이므로 실제 예산은 절대 상한입니다. 이 상한은 1M보다 작은 컨텍스트 창을 가진 외부(웹/서드파티) 모델을 보호하기 위한 것이며, 큰 창에서는 이쪽이 먼저 발동합니다(80,000 ≈ 1M의 7.6%). 0으로 하면 비율 예산만 남습니다.

예산을 초과하면 플러그인은 턴 단위가 아니라 **스텝 단위로 하드 리셋**합니다.

- 작업 중("1 요청 + 다수의 도구 스텝")에는 모든 pre-step에서 발동할 수 있으며, 오래된 스텝을 자르고 계속 브리프를 주입하고 턴 종료를 기다리지 않고 같은 작업을 계속합니다.
- 교체는 현재 턴의 첫 assistant 노드부터 시작해 유지 구간의 끝까지 이어집니다. 현재 사용자 요청과 runtime/skill/time 알림은 유지합니다.
- 유지 구간은 마지막 `keepRecentTurns` 턴(기본 2)과 마지막 `keepRecentSteps` 스텝(기본 3)입니다. 절단은 스텝 경계에서만 하고 도구 호출과 그 결과 사이에서는 자르지 않습니다.
- 계속 브리프(`【任务续接】…`, 명시적으로 새 사용자 요청이 아님)에는 현재 요청, 최근 진행, 요청과 관련된 최대 3개의 기억(약 1200자)이 포함됩니다.
- 측정당 1회 리셋입니다. 억제 키에는 측정한 프롬프트 크기가 포함되어 새 측정 없이 창을 여러 번 지울 수 없습니다.
- 턴이 다음 요청 없이 끝나면 같은 경로로 최신 `keepRecentTurns` 턴을 남기고 나머지를 지웁니다.
- 수동 `clear`는 여전히 주제 유사도를 사용하고 강제 전체 삭제는 하지 않습니다.

컨텍스트 아카이브(`aim_context save`)는 완전히 저장됩니다. `restore`는 아카이브 전체를 재생하지 않고 `restoreMaxChars`(기본 12000) 범위에서 최신 내용을 렌더링하며, 예산이 빡빡하면 끝부분을 남깁니다. 각 도구 결과는 최대 8 KiB로 렌더링하고 텍스트는 `source.kind = ai-for-memory`, `source.form = notice`의 `user/message`로 주입합니다. 이는 새 사용자 요청이 아니라 복원된 아카이브임을 보이게 하기 위해서입니다. 각 assistant 스텝에는 아카이브된 `reasoning` 발췌도 붙습니다. `restoreReasoningChars`(기본 2000)를 새 스텝부터 사용하고 1스텝 최대 200자로 "현재 추론이 아니라 아카이브된 추론"이라고 표시합니다. 잘린 복원은 처음 렌더링한 턴을 보여주고 `before=<turn>`을 제안합니다. 이를 넘기면 엄격히 오래된 턴만 다시 렌더링하므로 턴 전체가 들어가는 페이지에서는 경계 턴을 중복하지 않고 페이지 단위로 복원할 수 있습니다. 예산이 경계 턴 중간에서 끊기면 `before=<turn + 1>`로 올려 그 턴을 전체로 다시 가져옵니다. 경계 턴은 겹치지만 앞부분이 조용히 사라지지는 않습니다. 아카이브 자체가 더 늦은 턴에서 시작하는 경우(이전 정리)에는 선행 아카이브 id를 보여줍니다.

기타 자동 처리.

- **스냅샷**(`autoSnapshot`, 기본 켜짐): 5라운드마다, 최대 10개 유지. 자동 스냅샷만 가지치기하고 수동 스냅샷은 삭제하지 않습니다.
- **요청 앵커**(`requestAnchor`, 기본 켜짐): 턴의 첫 스텝에서 최신 입력이 시스템 체크포인트이고 새 실제 사용자 요청이 없을 때, 짧은 내부 리마인더로 직전 요청을 다시 알립니다. 이후 도구 스텝에는 주입하지 않으며 이미 지운 요청을 다시 도입하지 않습니다. 매우 긴 턴에서는 도구 스텝 16/32/48…마다 저빈도 "장스텝 작업 리마인더"를 추가해 영구 저장된 작업과 최신 사용자 보충을 다시 알립니다. 새 요청이 아님을 명시하고 화면에는 하나만 유지합니다.
- **보존**: `stagingRetentionDays=30`은 완전히 아카이브된 프로세스 기록 파일만 삭제합니다. `contextRetentionDays=0`과 `decisionRetentionDays=0`은 아카이브와 의사결정 감사를 영구 보존합니다. `autoDecisionRetentionDays=30`은 턴별 활동 로그(`decision_auto_*`)만 최대 2000건으로 가지치기합니다. 보존 처리는 대화별로 하루 1회, `autoEnabled`와 독립적으로 실행됩니다.

## 7. 지식

지식 레코드는 하나의 결론입니다. `text`(한 문장), `category`, `tags`, `source`, `evidence`, `confidence`, `verified`, `provenance`, `revision`, `changes`, `created_at` / `updated_at`을 가집니다. 모델이 쓴 레코드는 기본적으로 `provenance: model`, `verified: false`입니다. 사용자가 확인한 레코드는 신뢰되며, `context` / `user-confirmed` 출처만 사용자 사실이 될 수 있습니다. 모델은 자신의 출력을 사용자 사실이라고 선언할 수 없습니다.

- **충돌**: 기존 지식과 모순될 가능성이 있는 쓰기는 저장되지 않습니다. 도구는 후보 문서를 제시하고 사용자에게 확인을 요청합니다. 기존 `doc_id`를 업데이트할 때도 명시적 확인이 필요하며 `changes`에 감사 항목을 남깁니다.
- **중요도**: 사용자 확인, 출처, 증거, 최근 사용, 재작성 횟수, 경과 시간에서 설명 가능한 0–1 점수를 부여합니다(히트에 `importance` + `importance_factors`). 문서화된 타이브레이커이며 주 순위 신호가 아닙니다.
- **TTL**: `ttlDays`(기본 0 = 꺼짐). 미확인 모델 작성 레코드에만 `expires_at`을 붙이고 수명은 중요도로 0.5×–1.5× 조정합니다. 확인된 사실은 만료되지 않으며 확인하면 오래된 만료를 지웁니다. 만료된 레코드는 검색 가능하지만 ×0.5로 순위 매겨집니다.
- **스윕**: `aim_memory_admin action=sweep`는 미리보기, `apply=true`는 만료 지식을 `archive/knowledge-expired/`로 이동하고 `_expired.json`에 기록합니다(삭제가 아니라 아카이브). 가드: TTL은 모델 작성 미확인 레코드에만 적용하며 만료 레코드는 추가로 `sweepGraceDays`(기본 7)를 기다려야 합니다. 1회 실행은 최대 `sweepMax`(기본 50)건이며 그 이상은 `force=true`가 필요합니다. `restore=true`는 기존 파일을 덮어쓰지 않고 지식을 아카이브에서 되돌립니다.
- **백엔드**: `knowledgeBackend: 'json'`(기본, 문서 1개 1파일) 또는 `'sqlite'`(JSON으로 미러링되는 단일 쿼리 가능 DB). SQL 채널은 어느 쪽에서도 동작합니다. `sqlite`에서는 `aim_search mode=fts5`를 위한 사전 토큰화된 `knowledge_fts` FTS5 테이블(중국어 바이그램 포함)도 유지합니다.
- 태그는 완전 일치(`LIKE '%tag%'` 아님)이며 사용 가중치는 대화별로 14일 반감기로 감쇠합니다.

## 8. 의사결정과 감사

`aim_decide`는 찬성 / 반대 / 위험 검토를 수행합니다.

| 입력 | 결과 |
| --- | --- |
| `irreversible: true`(위험과 무관하게) | 거부 |
| `irreversible: false`이고 `recoverable_via` 없음 | `needs_more_info` |
| 필수 항목 누락 | `needs_more_info` |
| `risk: low`이고 가역적이며 복구 경로 있음 | 승인 |
| `risk: high` | 이유의 길이만으로는 승인하지 않음 |

전체 검토(찬성, 반대, 판정, 위험, 가역성, 복구 경로)는 `decisions`에 기록됩니다. 위험 레이블은 호출자 자신의 선언입니다. 게이트는 구조적 일관성을 검사하고 레이블의 진위를 검증하지 않습니다. 비가역 행위를 저위험으로 선언하는 호출은 검토 게이트 범위 밖이며 기록은 선언된 위험을 보존합니다.

별도로, 도구를 사용한 모든 `turn/end`는 `outcome: observed` 활동 레코드를 `decisions`에 추가합니다. 도구 횟수와 이름, 읽고 쓴 파일, 실패, 추정 위험(`rm`/`git rm`/`git mv`/`Remove-Item`/kill = high, 쓰기 = medium, 읽기 = low)을 포함합니다. 추정은 `sudo`/`env`/`timeout`/셸 `-c`/`xargs`/`find -exec`/`$()`를 확장하지만 별칭이나 알 수 없는 래퍼는 해결하지 않습니다. 감사 힌트이며 보안 게이트가 아닙니다. `autoDecisionLog: false`로 비활성화할 수 있습니다. 활동 레코드는 지식으로 프로모션되지 않으며 파일명 접두사가 아니라 명시적 필드로 실제 검토와 구분됩니다.

## 9. 열한 개 도구

| 도구 | 용도 | 모드 |
| --- | --- | --- |
| `aim_memory` | 쓰기 진입점: `stage`, `archive`, `remember`, `learn`, `incident`, `status`, `diagnose` | `core` |
| `aim_search` | 대화를 가로지르는 지식 검색(`scope`, `category`, `route`, `mode`, `top_k`, `detail`) | `core` |
| `aim_context` | 대화 컨텍스트: `save`, `clear`, `restore`, `list`, `status`, `sessions` | `core` |
| `aim_decide` | 고위험 / 비가역 의사결정 검토(참고용. 일반 활동은 자동 기록) | `full` |
| `aim_user` | 사용자 레이어(일곱 번째 레이어, AI용. core에 포함되며 `enabledTools`로 제외 가능): 공유 또는 대화별 프로필의 선호, 스타일, 습관, 경계, 환경, 목표. 각 항목은 이 대화만·전체 공유·지정 대화 공유를 선택할 수 있으며 주입은 옵트인 | `core` |
| `aim_skill` | 온디맨드 로컬 스킬 라이브러리: `SKILL.md` 폴더에 대한 `search` / `read` / `list` / `import` / `remove`. 본문을 명시적으로 읽을 때까지 카탈로그 행만 반환하고 자동 주입하지 않음 | `full` |
| `aim_memory_admin` | `snapshot`, `restore`, `restorepoints`, `list`, `promote`, `forget`, `index`, `export`, `sweep` | `full` |
| `aim_ask` | 설정된 외부 채팅 모델에 대한 단발 호출 | `full` |
| `aim_api` | DSH 클라우드 모델 제공자와 제한의 검사·저장·테스트 | `full` |
| `aim_repair` | 세션 로그 검사 및 복구 | `full` |
| `aim_related` | 지식 관련 검색(개념·관계·증거 경로) | `full` |

모든 파라미터 스키마는 실행 전에 검증됩니다. DSH 등록이 타입·열거·범위·필수 항목을 검사하고 잘못된 호출은 핸들러에 들어가지 않고 필드별 설명을 반환합니다. MCP `tools/call`도 같은 오류에 `-32602`를 반환합니다.

## 10. 설정 레퍼런스

아래는 플러그인 기본값입니다. 모든 키는 패널 또는 플러그인 설정에서 변경할 수 있습니다. 마법사 전용 키는 그렇게 표시합니다.

### 컨텍스트와 자동 처리

| 키 | 기본값 | 의미 |
| --- | --- | --- |
| `autoEnabled` | `true` | 자동 요약·아카이브·지식 패스 |
| `autoEveryRounds` | `5` | N라운드마다도 실행 |
| `contextUsagePercent` | `50` | 하드 리셋 사용률 임계값 |
| `contextMaxTokens` | `60000` | 입력 토큰 절대 상한(0 = 끄기). 먼저 도달한 예산으로 정리. 창이 작은 외부(웹) 모델 보호용이며, 큰 창에서는 비율보다 먼저 발동(80,000 ≈ 1M의 7.6%) |
| `contextResetCooldownSteps` | `20` | 같은 턴 내 두 압력 리셋 사이의 최소 스텝 수(0 = 끄기) |
| `contextResetsPerTurn` | `0` | 턴당 최대 리셋 수(기본 0 = 무제한, 쿨다운으로 조절, 다음 턴에 카운트 리셋) |
| `keepRecentTurns` / `keepRecentSteps` | `2` / `3` | 리셋 후 유지 구간 |
| `maxClearTurns` / `minClearChars` / `maxClearChars` | `8` / `200` / `120000` | 주제 정리 범위 |
| `restoreMaxChars` | `12000` | 복원 예산. 끝부분 우선 |
| `restoreReasoningChars` | `2000` | 복원 시 아카이브 추론 발췌 총예산(새 스텝 우선, 1스텝 ≤200자, 0 = 끄기) |
| `maxContextChars` | `30000` | 아카이브당 최대 문자 수 |
| `autoSnapshot` / `autoSnapshotEvery` / `autoSnapshotMax` | `true` / `5` / `10` | 자동 스냅샷 |
| `requestAnchor` | `true` | 체크포인트 스텝에서 직전 요청 재알림. 장스텝 작업 리마인더도 제어 |
| `userProfileInject` | `false` | 사용자 레이어 자동 주입 스위치(기본 꺼짐). `aim_user`는 core 도구 세트에 포함되며 `enabledTools`로 제외 가능. 이 스위치는 대화별로 짧은 프로필 블록을 한 번 주입할지만 결정 |
| `userProfileInjectChars` | 400 | 턴당 주입 예산(문자, 0–4000, 0 = 프로필은 유지하고 주입 안 함) |
| `topicalClear` | `true` | 유사도 기반 주제 정리 |
| `similarityThreshold` | 내부 기본값 | 주제 정리 유사도 임계값 |
| `userProfileDefaultScope` | `session` | 새 사용자 레이어 항목의 기본 가시 범위(`session` 또는 `shared`) |

### 검색

| 키 | 기본값 | 의미 |
| --- | --- | --- |
| `retrievalMode` | `auto` | `local` / `embedding` / `hybrid` / `auto` |
| `retrievalOverrides` | `{}` | 기능별 덮어쓰기(`knowledge`, `context`) |
| `defaultTopK` | `5` | `aim_search` 기본 결과 수 |
| `queryExpand` | `true` | 앵커 범위 지시어 쿼리 확장(로컬·결정적) |
| `localRerank` | `false` | Rerank 엔드포인트로 로컬 후보 재순위 |
| `llmRewrite` | `false` | Chat 엔드포인트로 얇은 쿼리 바꿔 말하기 |
| `recencyWeight` | `0.35` | Recency 채널 RRF 가중치. 후속 질문만(시각은 쓰기와 **첫** 읽기 중 늦은 쪽, 일반 쿼리는 0으로 제한) |
| `recencyGapFill` | `2` | 명시적 후속 질문에서 보충할 최근 문서 수 |

### 지식과 보존

| 키 | 기본값 | 의미 |
| --- | --- | --- |
| `knowledgeBackend` | `json` | `json`(문서 1개 1파일) 또는 `sqlite` |
| `ttlDays` | `0` | 미확인 모델 지식 TTL(0 = 무기한) |
| `sweepGraceDays` / `sweepMax` | `7` / `50` | 스윕 유예 기간과 회당 상한 |
| `redactSecrets` | `true` | 쓰기 전에 인식 가능한 자격 증명 가리기 |
| `maxContentChars` | `20000` | 저장 내용 최대 길이 |
| `autoKnowledge` / `autoKnowledgeLimit` | `true` / `10` | 자동 패스에서 지식 추출 |
| `stagingRetentionDays` | `30` | 완전히 아카이브된 프로세스 기록을 N일 후 삭제 |
| `contextRetentionDays` / `decisionRetentionDays` | `0` | 아카이브 / 의사결정 감사를 자동 삭제하지 않음 |
| `autoDecisionRetentionDays` | `30` | 턴별 활동 기록 가지치기 |

### 외부 모델

| 키 | 기본값 | 의미 |
| --- | --- | --- |
| `externalBaseUrl` / `externalModel` / `externalApiKey` | 빈 값 | OpenAI 호환 채팅 엔드포인트 |
| `externalEmbedBaseUrl` / `externalEmbedModel` / `externalEmbedApiKey` | 빈 값 | Embedding 엔드포인트 |
| `externalRerankBaseUrl` / `externalRerankModel` / `externalRerankApiKey` | 빈 값 | Rerank 엔드포인트 |
| `externalTimeoutMs` | `60000` | Chat/Embedding 요청 타임아웃 |
| `archiveExternal` / `knowledgeExternal` / `contextExternal` | `false` | 아카이브 분류, 지식 추출, 컨텍스트 요약에 모델 사용 |
| `contextExternalTimeoutMs` | `20000` | pre-step 요약 대기 상한 |

API 키는 로컬 설정에만 저장됩니다. 패널은 키가 저장되었는지 표시하지만 값을 반환하지 않습니다. 저장된 키는 제공자의 **오리진**(scheme + host + port)에 묶입니다. 다른 오리진으로 제공자를 바꾸면 키를 다시 입력해야 하며, `baseURL`만 바꿔 기존 키를 공격자의 서버로 향하게 할 수 없습니다.

### 로컬 엔진, 도구, 케이퍼빌리티

| 키 | 기본값 | 의미 |
| --- | --- | --- |
| `workerMode` | `auto` | `auto`는 CPU와 메모리에 따름(소규모 호스트에서는 worker 비활성화), `off`는 메인 스레드에서 검색, `max`는 메모리 예산 내에서 상한을 4로 올림 |
| `toolsMode` | `core` | `core`(4개 도구) 또는 `full`(11개 도구). `enabledTools`로 도구별 덮어쓰기 가능(`null` = 기본, `[]` = 없음) |
| `enabledTools` | `null` | 모델 노출만 제어. 모델에 보여줄 도구의 전체 목록. `null`은 `toolsMode`, `[]`는 모든 도구 스키마를 숨김. 기능 자체는 패널/MCP/자동 처리에서 계속 동작 |
| `disabledFeatures` | `[]` | 기능 전체 게이트. 모델 스키마 없음, 패널/MCP/외부에서 실행 거부, 관련 자동 처리도 중지. 기존 데이터는 유지 |
| `engineLifecycle` | `manual` | 로컬 llama.cpp 엔진 라이프사이클 |
| `enginePreferredEmbedding` / `enginePreferredRerank` | 빈 값 | Always on / Per turn용, 종류별 선호 모델 id |
| `engineStartCount` | `1` | 종류별로 자동 시작할 대체 모델 수(0–20, 0이면 자동 시작 없음). 요청 병렬 수 노브가 아님 |
| `engineParallelSlots` | 코어 1개면 `1`, 제약 호스트면 `2`, 그 외 `4` | Embedding/Rerank용 llama-server 슬롯 수(1–8). 기본은 worker 예산에 따름 |
| `engineStartupTimeoutMs` | `120000` | 시작 타임아웃 전역 기본값(1000–600000 ms). 모델 자체 `startupTimeoutMs`가 우선 |
| `libraryCacheBytes` | `67108864` | 지식 색인/벡터 캐시 상주 바이트 예산(1 MiB–1 GiB) |
| `libraryCacheMinEntries` | `1` | 상주 최소 항목 수(1–64). 가지치기되지 않고 고정 |
| `libraryCacheMinBytes` | `0` | 상주 최소 바이트 수(0–256 MiB) |
| `localModelsRoot` / `localLlamaServer` | 빈 값 | 사용자 지정 모델 디렉터리 / llama-server 바이너리 |
| `capabilityExport` / `capabilityForget` / `capabilityRepair` / `capabilityMcp` / `capabilityApi` | `false` | 파괴적 케이퍼빌리티. 모두 기본 꺼짐 |
| `mcpEnabled` | `false` | MCP 엔드포인트 |
| `mcpTools` | `[]` | MCP 도구 허용 목록(빈 값 = 6개 모두) |
| `skillDirs` | `[]` | 추가 읽기 전용 스킬 루트(각 아래 `<name>/SKILL.md`, 절대 경로 또는 워크스페이스 상대). 관리 루트는 `<memory root>/skills`이며 이름 충돌 시 관리 쪽 우선 |
| `skillMaxChars` | `12000` | `aim_skill action=read` 본문 상한(1000–60000). 초과 본문은 파일 경로를 붙여 잘림 |

## 11. 프라이버시, 보안, 외부 전송

### 무엇이 기계 밖으로 나가는가

| 엔드포인트 | 보내는 내용 | 보낼 때 |
| --- | --- | --- |
| Chat(`externalBaseUrl`) | 프롬프트/턴 본문, 아카이브 또는 지식 본문 | `aim_ask`, 또는 `archiveExternal` / `knowledgeExternal` / `contextExternal`이 켜져 있을 때 |
| Chat, 쿼리 바꿔 말하기 | **쿼리 본문만** | `llmRewrite`가 켜져 있고 로컬 회상이 얇을 때 |
| Embedding | 문서 청크와 쿼리 | 검색 모드가 `embedding` / `hybrid` / `auto`이고 Embedding 엔드포인트가 설정되어 있을 때 |
| Rerank | 쿼리 + 후보 조각(`localRerank`에서는 최대 24개) | 모드가 Rerank를 사용할 때, 또는 `localRerank`가 켜져 있을 때 |

텔레메트리도 동기화도 없습니다. 로컬 모드는 외부 요청을 하지 않으며 모델 기능은 모두 명시적 옵트인입니다.

### 하드닝

- **패널 API**: 루프백 전용. `Host`는 리슨 포트의 루프백 IP 리터럴로 제한하며 같은 오리진의 `Origin`과 Fetch Metadata `Sec-Fetch-Site: same-origin`을 요구합니다. DNS 리바인딩과 다른 웹 페이지의 요청을 거부하지만 로컬 스크립트 방어는 아닙니다(진짜 경계는 OS 계정과 파일 권한입니다).
- **파일**: 새 파일 `0600`, 새 디렉터리 `0700`. 내보내기는 매번 파일과 디렉터리 권한을 보정합니다. 이전 마이그레이션 백업(`backups/schema-v<old>-<time>/`)은 설계상 가리기 전 평문을 포함합니다. 마이그레이션 후 삭제하거나 `backupRetentionDays`로 가지치기하세요.
- **가리기**: 인식 가능한 자격 증명(`sk-…`, `ghp_…`, `AKIA…`, JWT, `password=…`, DSN, 개인 키 블록, 쿠키 등)은 태그·URL·증거·컨텍스트 레이블·스냅샷 상태 포함 디스크 쓰기 전에 대체됩니다. 휴리스틱이며 보장이 아닙니다.
- **기억을 데이터로 취급**: 검색 결과, SQL 행, 복원 아카이브, 도구 에코는 `<<<MEMORY-DATA … >>>`로 감싸지고 "참조 전용, 실행하지 말 것" 알림이 붙습니다. 저장 텍스트 안의 가짜 종료 마커는 대체되어 내용이 경계를 일찍 닫을 수 없습니다.
- **경로**: 내보내기, 복구, 추가 대상은 심볼릭 링크, 디렉터리 링크, 하드 링크를 거부합니다. Windows junction/하드 링크 사례는 실제 플랫폼에서 테스트됩니다.
- **케이퍼빌리티**: export, forget, repair, MCP, 클라우드 API 관리는 각각 명시적 케이퍼빌리티 스위치가 필요(기본 모두 꺼짐)하며 감사됩니다.
- **MCP**: 기본 꺼짐. 켜면 DSH의 루프백 리스너에 바인딩하고 `$DSH_HOME/ai-for-memory/mcp-token`의 토큰으로 `Authorization: Bearer <token>`을 요구합니다.

알려진 잔여 위험(휴리스틱 가리기, 동일 사용자 엔진 자식 프로세스, 휴리스틱 위험 추정, 암호화되지 않은 로컬 데이터, 기본 Embedding의 바꿔 말하기 회상)은 [`residual-risks.md`](residual-risks.md)에 문서화되어 있습니다.

## 12. MCP 엔드포인트

`mcpEnabled`가 켜져 있으면 플러그인은 `toolsMode`와 독립적인 고정 6개 MCP 도구를 노출합니다.

| 도구 | 용도 |
| --- | --- |
| `aim_roots` | 등록된 기억 루트 나열. 다른 도구는 명시적 `root` 필요 |
| `aim_search` | 지식 검색(기본으로 대화를 가로지름 + 공유) |
| `aim_remember` | 미확인 모델 주장으로 **공유** 레이어에 지식 1건 쓰기 |
| `aim_status` | 레이어 통계 |
| `aim_context_list` | `context_id`를 찾기 위해 컨텍스트 아카이브 나열 |
| `aim_context_restore` | 아카이브를 읽고 텍스트를 반환(DSH에는 주입하지 않음) |

`mcpTools`는 패널 체크박스와 같은 허용 목록입니다. 빈 배열은 6개 도구 모두 노출(하위 호환), 비어 있지 않은 배열은 `tools/list`와 `tools/call` 모두에서 나열한 도구만 노출합니다. `root`를 생략하면 오류로 사용 가능한 루트를 나열하고 엔드포인트가 기본 루트를 추측하지 않습니다.

## 13. 테스트와 품질 게이트

```bash
npm test          # node --test test/*.test.mjs
npm run check     # ESLint + tsc --noEmit (strict) + noImplicitAny ratchet + metadata/docs consistency
npm run coverage  # global lines ≥93%, functions ≥92%, branches ≥82%, plus per-file floors
```

CI는 Linux, Windows, macOS에서 Node 22와 24의 전체 테스트 스위트와 `npm run check`를 실행합니다. 커버리지는 Ubuntu + Node 22에서만 실행합니다. 검색 벤치마크(`npm run bench:scale` / `bench:recall`)는 수동이며 별도로 문서화되어 있습니다. 릴리스 태그는 서명되고 게시 워크플로는 서명을 검증하고 npm provenance와 함께 게시하며 성공 후에만 GitHub Release를 만듭니다.

## 14. 문서 지도

상세 문서는 중국어입니다.

| 문서 | 내용 |
| --- | --- |
| [`README.md`](../README.md) | 개요, 빠른 시작, 도구 목록, 버전 기록 |
| [`installation.md`](installation.md) | 설치, 업그레이드, 데이터 디렉터리 |
| [`features.md`](features.md) | 기능 전체 설명 |
| [`tools.md`](tools.md) | 모든 도구와 파라미터 |
| [`panel.md`](panel.md) | 웹 패널 투어 |
| [`search.md`](search.md) | 검색, RRF, SQL, RAG, rerank/rewrite |
| [`context.md`](context.md) / [`context-clearing.md`](context-clearing.md) | 자동 처리와 컨텍스트 정리 메커니즘 |
| [`knowledge.md`](knowledge.md) | 지식 형태, 충돌, 중요도, TTL, 스윕 |
| [`configuration.md`](configuration.md) | 모든 설정 키 |
| [`quality-modes.md`](quality-modes.md) | 기본과 고품질 검색 모드 |
| [`models.md`](models.md) | 로컬 모델과 llama.cpp 엔진 |
| [`mcp.md`](mcp.md) | MCP 엔드포인트 |
| [`security.md`](security.md) / [`security-architecture.md`](security-architecture.md) / [`residual-risks.md`](residual-risks.md) | 프라이버시, 위협 모델, 잔여 위험 |
| [`development.md`](development.md) | 빌드, 테스트, 릴리스 절차 |
| [`benchmarks.md`](benchmarks.md) / [`recall-benchmark.md`](recall-benchmark.md) / [`adversarial.md`](adversarial.md) | 규모, 회상, 적대적 평가 |
| [`CHANGELOG.md`](../CHANGELOG.md) | 릴리스 노트 |
