# Layerline backend — Lambda 배포 준비

정적 프론트(Amplify Hosting)와 분리된 Lambda 2개의 코드와 배포 절차다.
**이 문서는 절차 설명일 뿐, 어떤 단계도 아직 실행되지 않았다.** 실제 배포는
AWS 계정 소유자가 콘솔/CLI로 직접 수행한다.

백엔드는 Amplify Gen 2(`amplify/` 정의)를 쓰지 않는다. Lambda를 별도로
배포하고, 프론트는 `../config.js`의 엔드포인트 URL로만 연결한다.
`amplify.yml`의 artifacts에는 `backend/`와 `test/`가 포함되지 않으므로
이 폴더는 정적 사이트로 배포되지 않는다.

## 구성

| Lambda | 역할 | 상태 |
|---|---|---|
| `fetch-proxy/` | 입수 패널의 URL fetch를 서버 측에서 수행 (CORS 우회) | 구현 완료, 단위 테스트 있음 |
| `pseudonymize/` | 가명처리 경계(co-register + transform) API | **골격** — DynamoDB/Secrets Manager 연동은 TODO 스텁 |

둘 다 Node.js 표준 라이브러리만 쓴다(의존성 없음). 런타임은
`nodejs20.x` 이상을 권장한다.

## 1. fetch-proxy

브라우저 직접 fetch는 CORS에 막히는 사이트가 많다. 이 Lambda가 대신
가져오면 CORS가 적용되지 않는다.

```
POST { "url": "https://example.com/data.csv" }
→ 200 { status, finalUrl, contentType, body, truncated }
→ 4xx/5xx { error, code }
```

- `status`는 대상 서버의 HTTP 상태다(404여도 프록시 자체는 200으로
  응답하고 프론트가 표시한다).
- `truncated: true`면 응답이 크기 제한(기본 2MiB)에서 잘린 것이다.

### SSRF 방어 (핵심)

사용자가 입력한 URL을 서버가 fetch하는 구조는 전형적인 SSRF 표면이다.
정책은 `fetch-proxy/validate.js`(순수 함수, 단위 테스트 대상)에,
집행은 `fetch-proxy/index.js`에 있다.

- `http`/`https`만, 기본 포트(80/443)만, URL 내 자격증명 금지
- `localhost`·`.local`·`.internal` 등 내부 호스트명 차단
- DNS 해석 후 **모든** 주소가 공인 IP여야 함. 루프백, RFC1918 사설망,
  링크로컬(클라우드 메타데이터 `169.254.169.254` 포함), CGNAT,
  멀티캐스트, 예약 대역을 IPv4/IPv6 모두 차단. IPv4-mapped IPv6
  (`::ffff:127.0.0.1`), NAT64, 6to4 임베딩도 검사한다.
- 연결을 검증된 IP로 고정(custom DNS lookup)해 검사와 연결 사이의
  DNS rebinding(TOCTOU)을 막는다. TLS SNI/인증서 검증은 호스트명 기준.
- 리다이렉트는 최대 3회, 매 홉마다 스킴/포트/호스트/DNS를 재검증한다.
  리다이렉트 응답 본문은 다운로드하지 않는다. DNS 조회도 전체 8초 제한 안에 든다.
- 응답 2MiB 제한(초과분은 다운로드 중단 + `truncated`), 전체 8초
  타임아웃, 텍스트 계열 Content-Type만 허용, `User-Agent` 명시,
  `Accept-Encoding: identity`로 압축 해제 폭탄 방지.
- 로그에는 호스트명만 남긴다(쿼리스트링 토큰 유출 방지).

### 환경변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `ALLOWED_ORIGIN` | `*` | CORS 허용 오리진. 배포 후 Amplify 도메인으로 제한할 것 |
| `FETCH_MAX_BYTES` | `2097152` | 응답 크기 제한. 최대 5MiB로 클램프됨 |

주의: `ALLOWED_ORIGIN`은 인증이 아니다. 엔드포인트 URL을 아는 누구나
직접 호출할 수 있으므로, 공개 프록시 남용(대역폭·비용, 제3자 사이트
스크래핑 경유)을 막으려면 API Gateway 스로틀링/사용량 제한을 걸고,
가능하면 인증(API key, Cognito, IAM)을 붙인다. 가져온 콘텐츠에
개인정보가 포함될 수 있고, 대상 사이트의 이용약관·robots 정책은
fetch 주체(우리 서버)에게도 적용된다는 점도 유의한다.

## 2. pseudonymize (골격)

브라우저 `engine.js`가 시뮬레이션하는 L1 가명처리 경계의 서버 형태다.

```
POST { "rows": [{member_key, name, phone, birth_date, region_detail,
                 event_type, amount, event_at}, ...],
       "date": "2026-12-01",
       "subjectKeys": [{name, columns, target}] }  // 선택, 기본 member_key→gif
→ 200 { date, conformed: [{gif, age_band, region_coarse, event_type,
                           amount, event_date}, ...],
        rejects: [{index, reason}, ...], stats, meta }
```

- 엔진 재사용: `../../engine.js`를 그대로 `require`한다(복사본 없음).
  해시(HMAC), 금액/날짜 파싱, 범주화, 복귀 윈도우(7일) 상수를 공유한다.
  패키징 시 이 상대 경로가 zip 안에 유지돼야 한다(아래 참조).
- subject key는 정책 선택이다: 식별자 컬럼(또는 컬럼 조합)이면 무엇이든
  될 수 있고, subject key마다 crosswalk 네임스페이스가 분리된다
  (네임스페이스가 해시 입력에 포함됨). 샘플 기본값은 `member_key`→gif.
- co-register(writer): `daily_hash = HMAC(salt_D, namespace + subject value)`,
  오늘~7일 전 salt로 crosswalk(`daily_hash → gif`)를 조회해 같은 gif를
  재사용하고, 없으면 무작위 UUID gif를 발급한다.
- transform(reader): `name`/`phone` 삭제, `birth_date`/`region_detail`
  범주화, subject key는 토큰으로만 통과. rejects에는 평문 행을 되돌려
  주지 않고 `{index, reason}`만 담는다. 로그에도 행/키/해시를 남기지
  않는다.
- 프론트에서는 아직 호출하지 않는다. `config.js`의
  `pseudonymizeEndpoint`는 예약 자리다.

### 아직 스텁인 부분 (TODO)

| 항목 | 현재 | 프로덕션 |
|---|---|---|
| salt 원천 | 환경변수 `LAYERLINE_MASTER_SECRET`, 없으면 엔진의 결정적 데모 salt | Secrets Manager(`LAYERLINE_SALT_SECRET_ARN`) + KMS. 현재 이 변수를 설정하면 501로 실패한다(조용히 약한 salt로 떨어지지 않도록) |
| crosswalk | 인메모리 Map (웜 컨테이너에서만 유지, 콜드스타트 시 소실, 동시 컨테이너 간 공유 안 됨) | DynamoDB. `CROSSWALK_TABLE`을 설정하면 스텁 클래스가 선택되어 501로 실패한다 |
| writer/reader 분리 | 한 함수 | 별도 Lambda + 별도 IAM 역할. reader는 평문·salt에 접근 불가해야 분리가 성립 |
| 중복/멱등 | 요청 내 시그니처만 | 영속 시그니처 저장소 또는 호출자 멱등 키 |

즉 지금 상태로 배포하면 데모 수준(단일 컨테이너, 재시작 시 gif 재발급)
으로만 동작한다. 실제 데이터에는 쓰지 말 것. 특히 데모 salt는
`engine.js`에 적힌 비밀값에서 파생되므로 누구나 daily_hash를 재현할 수
있다.

### 환경변수

| 변수 | 기본값 | 설명 |
|---|---|---|
| `ALLOWED_ORIGIN` | `*` | CORS 허용 오리진 |
| `LAYERLINE_MASTER_SECRET` | (없음) | 일별 salt 파생용 마스터 비밀. 해커톤 데모용. 설정 시 데모 salt 대신 사용 |
| `LAYERLINE_SALT_SECRET_ARN` | (없음) | Secrets Manager ARN. **연동 TODO** — 설정하면 현재는 501 |
| `CROSSWALK_TABLE` | (없음) | DynamoDB 테이블명. **연동 TODO** — 설정하면 현재는 501 |
| `MAX_ROWS` | `5000` | 요청당 행 수 제한 |

### crosswalk는 민감 자산이다

crosswalk에는 평문이 없지만, `daily_hash → gif` 연결 자체가 재식별의
열쇠다. 가명정보도 법적으로 개인정보이며, crosswalk와 salt는 추가
정보로서 분리 보관해야 한다(개인정보 보호법 제28조의4 취지).

- DynamoDB 테이블: 파티션 키 `daily_hash`(S), 속성 `gif`(S),
  `date`(S), `ttl`(N, epoch 초 = 날짜 + 윈도우 + 여유). TTL을 켜서
  윈도우 지난 항목이 자동 삭제되게 한다(보관 정책이 salt 롤링의
  "유출 피해 범위 제한" 주장을 성립시키는 조건).
- 저장 시 암호화는 KMS 고객 관리 키로, 실행 역할에는 이 테이블의
  `GetItem`/`PutItem`만 허용(최소 권한). `PutItem`은
  `attribute_not_exists(daily_hash)` 조건부로 해 재실행/동시 쓰기가
  발급된 gif를 덮지 못하게 한다.
- 접근 로그(CloudTrail), 삭제 요청 시 gif 기준 삭제 경로를 마련한다.
- salt/마스터 비밀은 윈도우가 지난 뒤 파기·교체할 수 있어야 과거
  daily_hash 재현이 불가능해진다. 백필 불가와 맞바꾸는 설계 결정이다.

## 배포 절차 (소유자가 실행)

### A. fetch-proxy

```sh
cd app/backend/fetch-proxy
zip -r /tmp/layerline-fetch-proxy.zip index.js validate.js   # 테스트 파일 제외
```

1. Lambda 콘솔에서 함수 생성: 런타임 Node.js 20+, 핸들러 `index.handler`,
   zip 업로드. 메모리 256MB, 타임아웃 15초면 충분하다(내부 제한 8초).
2. 환경변수 `ALLOWED_ORIGIN`을 Amplify 배포 도메인으로 설정.
3. 노출 방식 선택:
   - **API Gateway HTTP API** (권장): `POST /fetch` 라우트 → Lambda 통합,
     스로틀링(예: 초당 수 회) 설정. CORS는 Lambda가 응답 헤더로 처리하므로
     API Gateway 쪽 CORS 설정과 중복되지 않게 한쪽만 켠다.
   - **Lambda Function URL** (간단): 인증 유형 NONE으로 만들면 URL을 아는
     누구나 호출 가능. 스로틀링이 없으므로 해커톤 데모 한정으로 쓰고,
     Function URL의 CORS 설정은 끈 채(핸들러가 헤더를 반환) 둔다.
4. 발급된 엔드포인트를 `../config.js`의 `fetchProxyEndpoint`에 넣고
   정적 사이트를 재배포한다.

### B. pseudonymize

```sh
cd app
# engine.js 상대 경로(../../engine.js)가 유지되도록 app/ 루트에서 묶는다
zip -r /tmp/layerline-pseudonymize.zip backend/pseudonymize/index.js engine.js
```

1. Lambda 함수 생성: 핸들러 `backend/pseudonymize/index.handler`.
2. 데모용이면 `LAYERLINE_MASTER_SECRET`에 무작위 비밀을 설정한다
   (설정하지 않으면 데모 salt로 동작함을 인지할 것).
3. 노출은 fetch-proxy와 같은 방식. 단, 이 API는 평문 개인정보를 받는
   경계이므로 공개 엔드포인트로 두는 것 자체가 설계상 임시 조치다.
   실서비스에서는 인증 + 전송 구간 암호화(TLS) + 호출자 제한이 필수다.
4. 엔드포인트를 `config.js`의 `pseudonymizeEndpoint`에 기록한다
   (프론트 연결은 후속 작업).
5. DynamoDB/Secrets Manager 연동은 코드의 TODO 주석을 구현한 뒤
   `CROSSWALK_TABLE`/`LAYERLINE_SALT_SECRET_ARN`을 설정한다. 그 전에는
   이 두 변수를 설정하지 말 것(501로 실패한다).

### C. 정적 사이트 (Amplify Hosting)

1. 저장소 루트가 `app/`가 되도록 연결한다(루트가 상위 폴더면 Amplify
   앱 루트 디렉터리를 `app/`로 지정). `amplify.yml`이 빌드 없이 정적
   파일만 배포하고, preBuild에서 엔진/프록시 테스트를 게이트로 돌린다.
2. 배포 후 도메인을 확인해 두 Lambda의 `ALLOWED_ORIGIN`에 반영한다.
3. `config.js`에 엔드포인트를 채운 커밋을 푸시하면 재배포된다.

## 로컬 검증

```sh
cd app
node --check config.js && node --check app.js && node --check engine.js
node --check dots.js
node --check backend/fetch-proxy/index.js
node --check backend/fetch-proxy/validate.js
node --check backend/pseudonymize/index.js
node test/engine.test.js
node backend/fetch-proxy/fetch-proxy.test.js   # 네트워크 없이 SSRF 정책 검증
node backend/pseudonymize/pseudonymize.test.js # 골격 경계 로직 검증
```

## 보안 체크리스트 (배포 전)

- [ ] `ALLOWED_ORIGIN`을 실제 Amplify 도메인으로 제한
- [ ] API Gateway 스로틀링 또는 Function URL 사용 범위 결정
- [ ] fetch-proxy 실행 역할에 불필요한 권한 없음(기본 로그 권한만)
- [ ] pseudonymize에 실제 데이터 투입 금지(스텁 상태) 또는 TODO 구현 완료
- [ ] crosswalk DynamoDB: KMS 암호화, TTL, 최소 권한 IAM, CloudTrail
- [ ] salt 비밀은 Secrets Manager/KMS, 코드·환경변수 평문 지양
- [ ] 로그에 평문/키/전체 URL이 남지 않는지 확인
- [ ] 입수 대상 사이트 약관·robots, 수집 데이터의 개인정보 포함 여부 확인
