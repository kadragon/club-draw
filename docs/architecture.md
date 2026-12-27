# Architecture — club-draw

Vanilla TS SPA. 추첨 결과를 **먼저 결정**하고 원판은 연출만. 빌드 후 Cloudflare Worker
(`worker/index.ts`)가 `/api/*`만 처리하고 나머지 경로는 Cloudflare가 빌드된 정적 파일을 SPA로
서빙(`cloudflare.config.ts`의 `runWorkerFirst: ["/api/*"]`).

진입점은 셋이다.

| 진입점 | 번들 | 용도 |
|--------|------|------|
| `index.html` → `src/main.ts` | 운영자 SPA | 명부·상품·추첨·원판·기록. 선호 세션 개설·마감·pull·삭제 |
| `pick.html` → `src/pick.ts` | 참가자 페이지 | QR(`/pick?s={id}`)로 열어 본인 선택 후 상품 최대 `MAX_PICKS`개 제출 |
| `worker/index.ts` | Worker | D1(`DB`) 기반 세션 API + `ASSETS` 폴스루 |

`pick.html`은 vite rollup input이 따로 잡혀(`vite.config.ts`) 폰이 원판·컨페티·사운드 번들을
받지 않는다. CSS(`style.css`)만 공유한다.

## 의존 방향 (단방향)

```
types.ts        도메인 모델만. 의존 없음.
   ↑
picks.ts entries.ts   MAX_PICKS·normalizePicks, 이름 규칙. Worker도 임포트.
   ↑
draw.ts  ladder.ts  csv.ts  state.ts   순수 로직 / 영속화. DOM 의존 없음(ladder → draw.randomBelow, csv → state.normalizeWins).
   ↑                ↑
   │            ladder-run.ts   사다리 한 판의 상태 전이. ladder·draw만 사용, DOM 의존 없음.
   │                ↑
   │            session.ts   운영자 API 클라이언트(fetch 주입). state.readPicks 사용.
   │                ↑
   │            session-flow.ts  요청 뒤 AppState 반영. session·state만 사용.
   │            pick-client.ts  참가자 API 클라이언트·claim 저장 형식. session.request 재사용.
   │                ↑
wheel.ts ladder-view.ts confetti.ts sound.ts motion.ts qr.ts   ui.ts dialog.ts
   ↑                                              ↑
main.ts   운영자 DOM 배선 + 오케스트레이션.      pick.ts   참가자 DOM 배선.

worker/index.ts  →  src/picks.ts, src/entries.ts   (이 한 방향만. Worker는 브라우저 모듈을 임포트하지 않음)
```

규칙: 화살표 거꾸로 의존 금지. `draw.ts`/`csv.ts`/`picks.ts`는 `window`/`document`/Canvas를
참조하지 않는다(테스트 가능성 유지). 효과 모듈은 도메인 로직을 호출하지 않는다.
`pick.ts`는 `draw`/`wheel`/효과 모듈을 임포트하지 않는다(번들 분리 유지).
선택 검증 규칙(`normalizePicks`)은 브라우저와 Worker가 **같은 함수**를 쓴다.

## 모듈 책임

| 파일 | 책임 | 순수? |
|------|------|-------|
| `src/types.ts` | 도메인 인터페이스(Participant·Prize·Settings·DrawMode·PicksMap·SessionRef·Wheel…) | — |
| `src/picks.ts` | `MAX_PICKS`·`normalizePicks`(중복 제거 → 미지 id 거부 → 개수 상한) | ✅ 테스트됨 |
| `src/entries.ts` | 세션 API가 주고받는 명단·상품 항목(`Entry`)과 이름 규칙(`NAME_MAX`·`nameError`). 운영자 화면과 Worker 공용 | ✅ 테스트됨 |
| `src/draw.ts` | `selectWinner`(crypto 가중 추첨)·`candidatesFor`(모드별 후보·폴백)·`buildWheel`·`computeTargetRotation`·`wedgeAtPointer` | ✅ 테스트됨 |
| `src/ladder.ts` | 사다리 코어: `canPlaceRung`·`toggleRung`·`generateRungs`(밀도 3단계)·`traceLadder`·`shuffleSlots`(잠금 시 결정)·배치(`placeAt`·`fillRandom`) | ✅ 테스트됨 |
| `src/ladder-run.ts` | 사다리 한 판(`LadderRun`)의 생성·동기화·상태 전이: 편집(`togglePick`·`setSlot`·`fillSlots`·`toggleRunRung`·`regenerateRungs`) → `lockRun`(추첨 1회) → `revealAt`. 잠금 후 편집·재추첨 거부는 여기서만 판정, 필드는 호출자에게 읽기 전용. 조회 `playerAt`·`prizeAt` | ✅ 테스트됨 |
| `src/csv.ts` | `parseRoster`·`recordsToCSV` | ✅ 테스트됨 |
| `src/state.ts` | localStorage 로드/저장(`club-draw:v1`), 부분/손상 페이로드 허용, `picks`·`session` 필드, 리셋·백업 복원, 누적 당첨 정규화 `normalizeWins`(모든 입력 경로 공용) | ✅ |
| `src/session.ts` | 운영자 API 클라이언트(`openSession`·`closeSession`·`pullSnapshot`·`deleteSession`), 페이로드 빌드·에러 메시지 | ✅ 테스트됨 |
| `src/session-flow.ts` | 세션 단계(`openRound`·`closeRound`·`pullRound`·`deleteRound`)의 요청 → `AppState` 반영, 초기화·복원 확인(`confirmDiscard`), 실패를 알릴지 판정(`attemptStep`). 응답을 기다리는 동안 초기화·복원·추첨이 끼어들었는지 여기서 재확인하고(추첨 중이면 후보 변경·요청을 추첨이 끝날 때까지 미루거나 거절), 저장·렌더·문구는 `main.ts` | ✅ 테스트됨 |
| `src/pick-client.ts` | 참가자 API 클라이언트, claim 토큰 저장 키(`club-draw:claim:["sessionId","participantId"]`, legacy fallback `club-draw:pick:{sessionId}`) | ✅ 테스트됨 |
| `src/wheel.ts` | Canvas 렌더. 3시 기준 → `canvasAngle = φ − π/2` | 브라우저 |
| `src/ladder-view.ts` | 사다리 Canvas 렌더(계산된 path만 그림), `rungAt` hit-test, `moveRungCursor` 키보드 가로줄 커서, `polylinePrefix` 경로 애니메이션, `createLadderScene` 뷰 모델(라벨·색·가림막·공개 경로 base + 이동 중 경로·커서 오버레이; base는 `LadderRunState` 필드·명부 참조가 바뀔 때만 재생성, 배열 readonly) | 브라우저(기하·뷰 모델 테스트됨) |
| `src/ui.ts` | 참가자·상품·기록 목록 DOM 생성(상태·정책 없음, `types.ts`만 의존) | 브라우저 |
| `src/dialog.ts` | 보여 주고 닫기만 하는 오버레이(공정성·사다리 결과·결과)의 열기·닫기·배경 클릭·포커스 복귀. 당첨 모달과 확인 창은 `main.ts` | 브라우저(요소를 흉내 내 테스트됨) |
| `src/qr.ts` | 참가자 링크 QR을 Canvas에 그림(번들 의존 `uqr`, 외부 CDN 없음) | 브라우저 |
| `src/motion.ts` | `prefers-reduced-motion` JS 게이트(컨페티·idle drift) | 브라우저 |
| `src/main.ts` | 운영자 DOM·이벤트·스핀 시퀀스·세션 카드 오케스트레이션 | 브라우저 |
| `src/pick.ts` | 참가자 폼: 세션 로드 → 본인 선택 → 제출/수정 | 브라우저 |
| `src/confetti.ts`·`sound.ts` | 당첨 효과 | 브라우저 |
| `worker/index.ts` | `/api/session*` 라우팅·D1 쿼리·토큰 해시 검증 | Worker |
| `migrations/*.sql` | D1 스키마(`session`·`session_participant`·`session_prize`·`pick`) | — |
| `public/_headers` | CSP allowlist (외부 CDN 추가 시 동기화) | — |

## 세션 API (`worker/index.ts`)

| 메서드·경로 | 인증 | 동작 |
|-------------|------|------|
| `POST /api/session` | — | 명부·상품 등록, `{ sessionId, adminToken }` 201 |
| `GET /api/session/:id` | — | 참가자용 명부·상품·마감 여부 |
| `PUT /api/session/:id/pick` | claim 토큰(수정 시) | 참가자 행 원자적 교체. 마감 후·토큰 불일치 거부 |
| `POST /api/session/:id/close` | 운영자 Bearer | 접수 마감(멱등) |
| `GET /api/session/:id/snapshot` | 운영자 Bearer | 마감 후에만 `picks` 반환(열려 있으면 409) |
| `DELETE /api/session/:id` | 운영자 Bearer | 세션·명단·상품·선택 행 일괄 삭제 |

For `POST /api/session`, the operator generates a random `openToken` and keeps it in memory
for each unconfirmed roster and prize list in the current round. Returning to a list after
an unsuccessful attempt with a different list reuses the original secret.
It becomes the admin token. The Worker hashes it with the validated payload for a stable public
ID and returns 201 on creation or 200 on replay. An older client can still omit the token and
receive fresh server-generated credentials. Reloading the page discards unconfirmed attempts.

Participant edits reserve an increasing `editSequence` before sending. The Worker stores
`participant:<digest>:<sequence>` in `pick.claim_hash` and checks the sequence inside the
guarded delete. Unsequenced clients can still edit their existing claims until the first
sequenced edit. An identical replay of the latest edit succeeds while the session is open.
Older or conflicting edits return 409 (`stale-edit`). The participant cache keeps the confirmed
sequence to detect an older successful response arriving after a newer save in another tab.
Clients that save the sequence send `editCache: true` on edits. The Worker appends `:edit`
after the sequence and refuses subsequent writes from clients unable to update that cache.
The browser uses the participant key with an `:edit` suffix. It also checks the original
participant key for a higher confirmed sequence with the same claim, then falls back to
the legacy session cache. A delayed reply without a sequence cannot replace a confirmed edit.
Where supported, Web Locks serialize the cache read and write per session and participant.
Without Web Locks the sequence check still covers replies processed one at a time.

토큰은 평문 저장하지 않는다 — D1엔 SHA-256 hex만. 운영자 토큰은 운영자 localStorage의
`state.session.adminToken`에만 있다. 추첨 내용을 저장할 때는 `club-draw:v1` 전체를 덮어쓰므로, `saveState`는 자기 세션 핸들과 그 자리에
있던 다른 탭의 핸들을 먼저 세션별 키 `club-draw:left:{sessionId}`에 명단·상품 id, picks와 함께 적는다.
삭제 전용 핸들도 같은 키에 둔다. 저장된 핸들을 지우는 곳은 `dropHandle`(id가 같을 때만) 하나이며, 세션 삭제·초기화·복원은 저장
**전에** 이것을 부른다. 서버에서 삭제한 세션은 `forgetDeleted`가 `club-draw:deleted:{sessionId}` 표시까지 남긴다.
표시가 있는 세션은 어느 탭도 저장하거나 읽지 않으며, 그 세션을 보여 주던 다른 탭은 `storage` 이벤트나 다음 저장 때
내려놓는다. 초기화·복원은 표시를 남기지 않으므로 다른 탭이 진행 중인 세션은 그대로다. 명단과 추첨 기록은 탭 사이에
맞추지 않는다(마지막 저장이 남는다).

A settings edit patches just that field in the latest stored round. If a full save failed
and the entry still matches this tab's last load or successful full save, the next edit retries
that save. A missing or unreadable entry is rebuilt from the live tab.

After deletion, `club-draw:v1` pairs the offline picks with `offlineSessionId` so a stale tab
can preserve the matching snapshot without keeping an admin token. A running draw keeps its
current pool. Reload to use the saved snapshot. Reset, restore and opening a new session
replace the pool and discard its association.

## 핵심 불변식

추첨↔연출 각도 규약과 모드 불변식은 **AGENTS.md "Golden Principles"가 단일 출처**. 여기서
중복하지 않음. 요지: `selectWinner`가 당첨 결정 → 회전은 `wedgeAtPointer`가 가리키는 칸이 그
결과와 일치하도록만 계산. 선호 모드는 `candidatesFor`로 후보 집합만 바꾸고, pull 이후 추첨은
오프라인이다.
