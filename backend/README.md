# Layerline backend — Lambda + 저장 층 (배포 완료)

정적 프론트(Amplify Hosting, https://layerline.amplify.app,
ap-southeast-2)와 분리된 Lambda들과 저장 층의 코드·배포 절차다.
**프론트와 이 백엔드 모두 ap-southeast-2에 배포됐다.** Lambda 4개
(api ingest/serve, pseudonymize, fetch-proxy)가 Function URL로 공개돼
있고 `../config.js`에 엔드포인트가 채워져 있다. 스모크 테스트 통과:
ingest 201 저장, serve `GET /runs` 200, fetch-proxy 사설 IP 403 거부.
아래 절차는 재배포·재현용 기록이다.

백엔드는 Amplify Gen 2(`amplify/` 정의)를 쓰지 않는다. Lambda를 별도로
배포하고 프론트는 `../config.js`의 엔드포인트 URL로만 연결한다.
`amplify.yml`의 artifacts에는 `backend/`와 `test/`가 포함되지 않으므로
이 폴더는 정적 사이트로 배포되지 않는다.

남은 한계(정직하게): Function URL은 공개 데모 엔드포인트라 인증이 없다.
api 핸들러에 IP 단위 레이트리밋(쓰기 10/분, 읽기 60/분, 429+Retry-After)과
동시 쓰기 상한을 넣었지만 이는 남용 방지 브레이크일 뿐 접근 통제가 아니다.
실제 개인정보 투입 금지. 운영 시 API Gateway/WAF 인증·스로틀링이 필수다. 함수별
reserved concurrency도 걸지 못했다 — 계정 동시성 한도가 10이라 예약하면
나머지 함수가 굶으므로, 지금은 계정 한도 자체가 비용·남용의 상한이다.

## 구성

| 구성요소 | 역할 | 상태 |
|---|---|---|
| `fetch-proxy/` | 입수 URL fetch를 서버 측에서 수행 (CORS 우회, SSRF 방어) | 배포 완료 |
| `api/` (ingest 모드) | 원본 저장 + 가공 + 실행 기록, 재처리 | 배포 완료 |
| `api/` (serve 모드) | 실행 이력·마트 조회 (읽기 전용) | 배포 완료 |
| `pseudonymize/` | 샘플 스키마 가명처리 API | 배포 완료 |
| `shared/` | 경계 로직(boundary)과 저장 어댑터(stores) | api/pseudonymize 공용 |
| `iam/` | 역할 정책·raw 버킷 정책 JSON | 배포 시 ACCOUNT_ID 치환 |

전부 Node.js 표준 라이브러리 + Lambda 런타임(nodejs22.x+)에 번들된
AWS SDK v3만 쓴다. SDK는 지연 require라 로컬 테스트는 SDK 없이 돈다.

## 저장 층 설계

### raw 층 — 원본 그대로, 가장 엄격하게

- 입수한 원본 바이트를 **어떤 정규화·파싱·인코딩 변환도 없이 그대로**
  전용 버킷(`layerline-raw-<account>`)에 저장한다. JSON이든 CSV든
  HTML이든, 깨진 인코딩이든 그대로 보존한다(`rawText`는 UTF-8 바이트,
  `rawBase64`는 디코드한 바이트 그대로).
- 파일명·콘텐츠 타입·출처 URL·입수 시각·SHA-256 해시는 메타데이터로만
  기록한다(객체 메타데이터 + 실행 기록). 원본 객체 자체는 손대지 않는다.
- 키는 `raw/<yyyy>/<mm>/<dd>/<runId>`, 쓰기는 `IfNoneMatch: '*'`
  조건부라 **덮어쓰기가 불가능**하다. 파싱 스냅샷(평문 포함)도 경계
  안쪽인 raw 버킷 `parsed/<runId>.json`에만 둔다.
- 재처리는 `POST /runs/{id}/reprocess`: 저장된 원본을 해시 검증 후
  다시 파싱·가공해 새 실행을 만든다. 원본은 다시 쓰지 않는다.
  정책이 바뀌어도 업로더가 데이터를 재전송할 필요가 없다.

### 권한 분리 (raw가 핵심)

같은 `api/` 코드를 **역할이 다른 두 Lambda로 배포**한다. 라우트 단위
권한 분리는 IAM으로 표현할 수 없기 때문이다.

| | ingest Lambda (`LAYERLINE_MODE=ingest`) | serve Lambda (`LAYERLINE_MODE=serve`) |
|---|---|---|
| 라우트 | `POST /ingest`, `POST /pseudonymize`, `POST /runs/{id}/reprocess` | `GET /runs`, `GET /runs/{id}` |
| raw 버킷 | 쓰기 + 재처리 읽기 | **권한 자체가 없음** |
| mart 버킷 | 쓰기 | 읽기만 |
| crosswalk 테이블 | Get/Put | 없음 |
| runs 테이블 | Get/Put | Get/Query만 |
| salt 비밀 | 읽기 | 없음 |

- 서빙 경로는 원본을 반환하는 코드 경로 자체가 없고, IAM으로도 raw를
  읽을 수 없다. 테스트가 serve 핸들러의 raw 접근 0회와 모드 외
  라우트 403을 검증한다.
- raw 버킷: Block Public Access 전체 켜기, 기본 SSE(AES256 또는 KMS),
  버킷 정책(`iam/raw-bucket-policy.json`)으로 ingest 역할 외 읽기/쓰기
  거부 + 전원 삭제 거부 + TLS 강제. 버전 관리 켜기를 권장하고,
  Object Lock(governance 모드)은 보관 기간 정책이 정해진 뒤 검토한다
  (한번 걸면 기간 내 삭제가 관리자도 불가능해지므로 해커톤 단계에서는
  신중히).
- mart 버킷도 Block Public Access + SSE. 서빙은 serve Lambda 경유만.

### conformed/mart 층

- `mart/<runId>/conformed.json`: 토큰화·범주화가 끝난 행들.
- `mart/<runId>/aggregate.json`: 건수·토큰 카디널리티·거부 사유·일자별
  집계. 평문 없음.
- 실행 메타데이터는 DynamoDB `layerline-runs`(PK `run_id`, GSI
  `by_created`: gpk=`RUN` + gsk=created_at). 원본 행은 넣지 않는다.

### crosswalk와 salt

- DynamoDB `layerline-crosswalk`: PK `pk`(네임스페이스 = subject key
  이름) + SK `sk`(daily_hash), 속성 `gif`, `date`, `ttl`(epoch 초).
  TTL을 켜면 윈도우(7일)+1일이 지난 항목이 자동 삭제된다. TTL 삭제는
  최대 48시간 늦을 수 있으나, 조회 자체가 최근 7일 salt만 재현하므로
  윈도우 의미론은 삭제 시점과 무관하게 성립한다.
- Put은 `attribute_not_exists` 조건부: 재실행·동시 쓰기가 발급된
  gif를 덮지 못한다. 경합 시 기존 gif를 채택한다.
- salt는 마스터 비밀에서 일별 파생한다(`HMAC(master, "salt:"+date)`).
  마스터 비밀은 Secrets Manager(`LAYERLINE_SALT_SECRET_ARN`, 권장) 또는
  환경변수(`LAYERLINE_MASTER_SECRET`, 데모용). 둘 다 없고
  `LAYERLINE_ALLOW_DEMO_SALT=1`도 아니면 ingest는 503으로 거부한다 —
  약한 데모 salt로 실데이터를 조용히 저장하지 않는다.
- crosswalk와 salt는 가명정보의 추가 정보다(개인정보 보호법
  제28조의4 취지: 분리 보관·안전조치). 테이블 암호화(KMS 검토),
  CloudTrail, 최소 권한 IAM(`iam/ingest-role-policy.json`)을 적용한다.
- gif는 무작위 UUID다. 브라우저 데모의 결정적 gif/salt는 재현성용
  시뮬레이션일 뿐이다.

## API 표면

```
POST /ingest            (ingest 모드)
  { rawText | rawBase64,            // 원본 그대로 (필수)
    filename?, contentType?, sourceUrl?, source?,
    headers?, rows?,                // 없으면 서버가 raw에서 파싱
                                    // (CSV/TSV/JSON; HTML은 클라이언트 추출분 필요)
    subjectKeys?: [{name, columns, target}],
    columnPolicies?: {col: {treatment, target}},
    dateColumn? }
  -> 201 { run, rejects: [{index, reason}], conformedPreview, meta }

POST /pseudonymize      (ingest 모드) 샘플 스키마 행 가명처리, 저장 없음
POST /runs/{id}/reprocess (ingest 모드) {subjectKeys?, columnPolicies?}
  -> 201 새 실행 (parentRunId 연결, 원본 재사용)
GET  /runs?limit=20     (serve 모드) 최근 실행 목록 (메타데이터만)
GET  /runs/{id}         (serve 모드) 실행 + 집계 + conformed 미리보기
```

- 입력 제한: 본문 6MiB, 원본 4MiB, 행 수 `MAX_ROWS`(기본 5000),
  헤더 100개, 정책 treatment 화이트리스트. `columnPolicies`의
  transform 함수는 API를 건너오지 않는다(치료/타깃만 받음).
- rejects에는 평문이 없다: `{index, reason}`만. 로그는 건수만 남긴다.
- CORS 기본값은 `https://layerline.amplify.app`. `ALLOWED_ORIGIN`으로
  프리뷰/로컬 오리진을 지정한다. CORS는 인증이 아니다 — 공개
  엔드포인트 남용을 막으려면 API Gateway 스로틀링/사용량 제한과
  가능하면 인증(API key, Cognito, IAM)을 붙인다. 특히 ingest는
  평문 개인정보를 받는 경계이므로 실서비스에서는 인증 필수다.

## fetch-proxy (SSRF 방어)

사용자가 입력한 URL을 서버가 fetch하는 구조는 전형적인 SSRF 표면이다.
정책은 `fetch-proxy/validate.js`, 집행은 `fetch-proxy/index.js`에 있다.

- `http`/`https`만, 기본 포트(80/443)만, URL 내 자격증명 금지
- `localhost`·`.local`·`.internal` 등 내부 호스트명 차단
- DNS 해석 후 **모든** 주소가 공인 IP여야 함(루프백, RFC1918, 링크로컬
  — 클라우드 메타데이터 `169.254.169.254` 포함 —, CGNAT, 멀티캐스트,
  예약 대역, IPv4-mapped/NAT64/6to4 임베딩까지 검사)
- 연결을 검증된 IP로 고정해 DNS rebinding(TOCTOU) 방지
- 리다이렉트 최대 3회, 매 홉 재검증. 응답 2MiB·전체 8초 제한,
  텍스트 계열 Content-Type만, 로그에는 호스트명만

## 배포 절차 (소유자가 실행, ap-southeast-2)

### 1. 저장 자원 생성

```sh
export AWS_REGION=ap-southeast-2
export ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)

# raw / mart 버킷 (이름은 전역 고유해야 함)
aws s3api create-bucket --bucket layerline-raw-$ACCOUNT_ID \
  --create-bucket-configuration LocationConstraint=ap-southeast-2
aws s3api create-bucket --bucket layerline-mart-$ACCOUNT_ID \
  --create-bucket-configuration LocationConstraint=ap-southeast-2
for b in layerline-raw-$ACCOUNT_ID layerline-mart-$ACCOUNT_ID; do
  aws s3api put-public-access-block --bucket $b \
    --public-access-block-configuration \
    BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-encryption --bucket $b \
    --server-side-encryption-configuration \
    '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
  aws s3api put-bucket-versioning --bucket $b \
    --versioning-configuration Status=Enabled
done
# raw 버킷 정책 (ACCOUNT_ID 치환 후)
sed "s/ACCOUNT_ID/$ACCOUNT_ID/g" backend/iam/raw-bucket-policy.json > /tmp/raw-policy.json
aws s3api put-bucket-policy --bucket layerline-raw-$ACCOUNT_ID \
  --policy file:///tmp/raw-policy.json

# crosswalk 테이블 (TTL 포함). 무료 티어 안: 프로비저닝 5/5
aws dynamodb create-table --table-name layerline-crosswalk \
  --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE \
  --provisioned-throughput ReadCapacityUnits=5,WriteCapacityUnits=5
aws dynamodb update-time-to-live --table-name layerline-crosswalk \
  --time-to-live-specification Enabled=true,AttributeName=ttl

# runs 테이블 + by_created GSI
aws dynamodb create-table --table-name layerline-runs \
  --attribute-definitions AttributeName=pk,AttributeType=S \
    AttributeName=gpk,AttributeType=S AttributeName=gsk,AttributeType=S \
  --key-schema AttributeName=pk,KeyType=HASH \
  --global-secondary-indexes '[{
    "IndexName":"by_created",
    "KeySchema":[{"AttributeName":"gpk","KeyType":"HASH"},
                 {"AttributeName":"gsk","KeyType":"RANGE"}],
    "Projection":{"ProjectionType":"ALL"},
    "ProvisionedThroughput":{"ReadCapacityUnits":5,"WriteCapacityUnits":5}}]' \
  --provisioned-throughput ReadCapacityUnits=5,WriteCapacityUnits=5

# 마스터 비밀 (무작위 값; 화면/로그에 남기지 말 것)
aws secretsmanager create-secret --name layerline/master-secret \
  --secret-string "$(openssl rand -hex 32)"
```

### 2. IAM 역할

`iam/ingest-role-policy.json`과 `iam/serve-role-policy.json`의
`ACCOUNT_ID`를 치환해 각각 `layerline-ingest-role`,
`layerline-serve-role` 실행 역할에 붙인다(기본 로그 정책
`AWSLambdaBasicExecutionRole` 별도). fetch-proxy 역할은 기본 로그
권한만으로 충분하다.

### 3. Lambda 배포

```sh
cd app
zip -r /tmp/layerline-api.zip backend/api/index.js backend/shared engine.js
zip -r /tmp/layerline-pseudonymize.zip \
  backend/pseudonymize/index.js backend/shared engine.js
cd backend/fetch-proxy && zip -r /tmp/layerline-fetch-proxy.zip index.js validate.js
```

- `layerline-api-ingest`: 핸들러 `backend/api/index.handler`,
  역할 ingest, 환경변수 `LAYERLINE_MODE=ingest`,
  `LAYERLINE_RAW_BUCKET`, `LAYERLINE_MART_BUCKET`, `CROSSWALK_TABLE`,
  `RUNS_TABLE`, `LAYERLINE_SALT_SECRET_ARN`.
- `layerline-api-serve`: 같은 zip, 역할 serve,
  `LAYERLINE_MODE=serve`, `LAYERLINE_MART_BUCKET`, `RUNS_TABLE`만.
  (raw/crosswalk/secret 환경변수를 넣지 않는 것도 방어의 일부다.)
- `layerline-pseudonymize`: 핸들러 `backend/pseudonymize/index.handler`,
  역할 ingest, `CROSSWALK_TABLE`, `LAYERLINE_SALT_SECRET_ARN`.
- `layerline-fetch-proxy`: 핸들러 `index.handler`, 기본 역할.
- 런타임 Node.js 20+, 메모리 256MB, 타임아웃 30초(api)/15초(proxy).
- 노출: API Gateway HTTP API(권장, 인증+스로틀링) 또는 Lambda
  Function URL(해커톤 데모 한정, 핸들러 내장 IP 레이트리밋만 있음).
  레이트리밋 조정: `RATE_LIMIT_WRITE_MAX`/`RATE_LIMIT_READ_MAX`/
  `RATE_LIMIT_WINDOW_MS`/`MAX_CONCURRENT_WRITES` 환경변수.
  CORS는 핸들러가 반환하므로 게이트웨이 쪽 CORS와 중복 설정하지 않는다.

### 4. 프론트 연결

`../config.js`에 `apiEndpoint`(ingest), `serveApiEndpoint`(serve),
`fetchProxyEndpoint`를 채우고 푸시하면 Amplify가 재배포한다.
확인: 입수 실행 후 저장 완료 메시지, Step 3 실행 이력 조회,
CORS 차단 URL 입수, 사설 IP URL 거부.

## 비용 (무료 티어 전제, 추정)

- Lambda: 월 100만 요청·400,000GB-초 상시 무료. 데모 규모면 $0.
- DynamoDB: 프로비저닝 25 RCU/WCU·25GB 무료 티어 안(위 설정 합계
  15/15). crosswalk는 TTL로 작게 유지된다.
- S3: 5GB 무료 티어(신규 계정 12개월) 안. raw는 원본 그대로 쌓이므로
  장기 보관 정책(수명주기 → Glacier/삭제)이 비용과 개인정보 양쪽에서
  필요하다.
- Secrets Manager: 비밀 1개당 월 $0.40 — 무료가 아닌 첫 항목.
  환경변수 마스터 비밀은 무료지만 콘솔 노출 위험이 있어 데모 한정.
- Amplify Hosting: 무료 티어(빌드 분·전송량) 안이면 $0.
- 합계 추정 월 $0–1 (KMS 고객 관리 키를 쓰면 키당 월 $1 추가).

## 로컬 검증

```sh
cd app
node --check config.js && node --check app.js && node --check engine.js
node --check dots.js
node --check backend/shared/stores.js
node --check backend/shared/boundary.js
node --check backend/api/index.js
node --check backend/fetch-proxy/index.js
node --check backend/fetch-proxy/validate.js
node --check backend/pseudonymize/index.js
node test/engine.test.js
node test/usgs.test.js
node backend/fetch-proxy/fetch-proxy.test.js   # 네트워크 없이 SSRF 정책 검증
node backend/pseudonymize/pseudonymize.test.js # 경계 로직 검증
node backend/api/api.test.js                   # 저장·원본 동일성·모드 분리
```

## 보안 체크리스트 (배포 전)

- [ ] raw/mart 버킷 Block Public Access + SSE + 버전 관리
- [ ] raw 버킷 정책 적용, serve 역할에 raw 권한 없음 확인
- [ ] Object Lock 필요 여부 결정 (보관 정책 확정 후)
- [ ] crosswalk TTL 켜짐, 최소 권한 IAM, CloudTrail
- [ ] salt 비밀은 Secrets Manager, 코드·환경변수 평문 지양
- [ ] `ALLOWED_ORIGIN`이 실제 도메인인지 (기본값 layerline.amplify.app)
- [ ] API Gateway 스로틀링/인증 결정 (ingest는 평문 경계)
- [ ] 로그에 평문/키/전체 URL이 남지 않는지 확인
- [ ] 입수 대상 사이트 약관·robots, 수집 데이터의 개인정보 포함 여부 확인
- [ ] raw 수명주기(보관 기간·삭제) 정책 결정
