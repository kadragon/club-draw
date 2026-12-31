# Runbook — club-draw

## 명령

```bash
bun install        # 의존 설치
bun run dev        # vite 개발 서버 (HMR)
bun run test       # vitest run — 커밋 전 필수, 통과해야 함 (bun test 아님: 내장 러너로 빠짐)
bun run test:watch # vitest watch
bun run lint       # biome check (lint+format 검사) — 커밋 전 필수
bun run lint:fix   # biome check --write (safe+unsafe 수정 적용)
bun run format     # biome format --write (포맷만)
bun run typecheck  # tsc --noEmit
bun run build      # tsc --noEmit + cf build → .cloudflare/output/v1/
bun run cf:dev     # 빌드 후 cf dev로 미리 보기 (포트 8787, _headers와 로컬 D1 적용)
bun run deploy     # 빌드 → 원격 D1 마이그레이션 → cf deploy --prebuilt
```

## D1 마이그레이션

`cloudflare.config.ts`의 `DB`는 `club-draw-db`에 연결됩니다. 저장소에 버전을 고정한 `cf`는
데이터베이스 ID를 받습니다. **`--local`을 생략하면 원격 DB에 접근합니다.** 로컬 데이터는
`.cloudflare/state/`에 저장되므로 처음 실행할 때 마이그레이션을 적용하세요.

```bash
DB_ID=6df08702-1d10-4848-9de3-a5b85942afd9
bun run cf d1 migrations list "$DB_ID" --dir migrations --local   # 로컬 미적용 목록
bun run cf d1 migrations apply "$DB_ID" --dir migrations --local  # 로컬에 적용
bun run cf d1 migrations list "$DB_ID" --dir migrations           # 원격 미적용 목록
```

- `migrations/NNNN_*.sql`을 순서대로 적용하며 이력은 기존 `d1_migrations` 테이블에 남습니다.
- 적용된 마이그레이션 파일은 **수정 금지** — 변경은 새 번호 파일로.
- `test/worker-api.test.ts`는 `0001_init.sql`만 `?raw`로 읽어 인메모리 D1에 적용한다.
  마이그레이션을 추가하면 테스트 `beforeAll`에도 같은 파일을 넣을 것(안 넣으면 테스트는
  옛 스키마로 초록불).

### Recovering D1 after a migration

`bun run deploy` applies migrations before publishing the Worker. If publishing fails, check
the active Worker and `d1_migrations` first. Rolling back Worker code leaves D1 unchanged.
Prefer a compatible forward migration when possible.

1. Before migrating, verify the account and `DB_ID`. Record the UTC time and the bookmark from
   `bun run cf d1 time-travel get-bookmark "$DB_ID"` outside the repo.
2. For recovery, pause writes and deployments. Save a fresh bookmark for undo. Confirm the
   pre-migration bookmark is within the [D1 Time Travel retention window](https://developers.cloudflare.com/d1/reference/time-travel/).
   If missing, look it up with `get-bookmark "$DB_ID" --timestamp "$PRE_MIGRATION_UTC"` (ISO 8601).
   Stop if the target is uncertain or unavailable.
3. Obtain approval for a **whole-database rewind**. Later submissions will be lost and deleted
   sessions may reappear. Check Worker compatibility and plan how to reconcile those changes
   before proceeding. This cannot recover browser data or operator tokens.
4. Preview with `bun run cf d1 time-travel restore "$DB_ID" --bookmark "$PRE_MIGRATION_BOOKMARK" --dry-run`.
   Only after verifying the target, repeat without `--dry-run` and confirm interactively.
   Keep the returned undo bookmark.
5. Before resuming traffic, check the schema, pending migrations, session deletions and active
   Worker compatibility. If the restore was wrong, repeat the approval and restore steps with
   the undo bookmark. Resolve the faulty migration path before deploying again.

## 선호 세션 운영

1. 운영자 SPA에서 추첨 방식 **선호**로 전환 → 서버 저장 고지 확인 → 세션 개설.
   화면의 운영자 토큰을 **복사해 보관**(토큰은 이 브라우저 localStorage에만 있음).
2. QR(`/pick?s={id}`)을 스크린·인쇄물로 배포. 참가자는 명부에서 본인 선택 → 최대 3개 제출.
   같은 기기에서는 마감 전까지 수정 가능. [Participant edits at full quota](#participant-edits-at-full-quota)
3. **마감** → 자동으로 스냅샷 pull. pull 실패 시 "선택 결과 가져오기"로 재시도. 이후 추첨은 오프라인.
4. 행사 후 **서버에서 세션 삭제**(되돌릴 수 없음) → 명단·선택 행 삭제. 이후 `GET /api/session/:id`가 404를 돌려주고 `/pick?s=` 페이지(200)는 오류 문구를 띄운다. 로컬 picks는 남는다.
5. 세션 초기화·백업 복원은 로컬 `state.session`(운영자 토큰)을 비운다 → 서버 세션이 열려 있거나
   삭제 전이면 **먼저 마감·삭제**하고 초기화할 것(UI는 토큰을 다시 입력받지 못한다 — 잃으면 아래 curl로만 정리한다).
   개설·삭제 요청이 진행 중일 때 초기화·복원하고 서버 세션 삭제가 실패하면 세션 카드가 삭제 전용으로 돌아온다 →
   이름이 서버에 남아 있으므로 **서버에서 세션 삭제**를 다시 누른다. 그 삭제가 추첨이 끝나기를 기다리는 동안
   새로고침해도 삭제 전용 카드가 남는다. 다른 탭에서 연 세션이 있으면 그 세션이 먼저 보이고, 그것을 삭제하거나
   초기화하면 삭제 전용 카드가 이어서 나타난다.
6. 추첨은 탭 하나에서만 진행할 것. 명단·기록은 마지막에 저장한 탭의 것이 남고, 다른 탭의 세션(토큰·picks)은
   따로 보관된다. 세션이 없는 상태에서 새로고침하면 그 세션이 다시 나타난다. 이미 삭제한 세션의 picks로 추첨 중이면
   세션 초기화 뒤에 나타나고, 명단이 그 세션과 다르면(백업 복원 뒤) 삭제 전용으로 나타난다.

### Participant edits at full quota

If the form says “수정했습니다. 이 기기에 저장하지 못했습니다.”, the server accepted the edit.
Keep the tab open to retain the new selection and edit it again before the session closes.
Reloading can show the previous selection. Do not clear site data, which also removes the claim token.

The participant key is `club-draw:claim:["sessionId","participantId"]`. Web Locks serialize writes
to its `:edit` key. Without Web Locks, the client writes a separate `:edit:<sequence>` key before
removing older versions. On reload it uses the highest confirmed sequence for the same claim.
It still reads the original participant key and the legacy session key `club-draw:pick:{sessionId}`.

Even an equal-size edit needs space for both entries. Deleting the old entry first risks losing it
if the write fails. Reusing its key lets a delayed tab overwrite a newer edit between the sequence
check and the write.

## 사다리 무대 규칙

1. 결과는 **시작(잠금)** 순간 하단 셔플로 정해진다. 잠금 전 재구성·새로고침은 결과를 모르는 상태라 공정성에 영향이 없다.
2. 잠금 후 **새로고침하지 말 것.** 진행 중 사다리는 메모리에만 있다 — 새로고침하면 공개된 결과만 기록에 남고
   미공개 칸은 미추첨으로 돌아가 다시 구성·셔플해야 한다. 무대에서 미리 안내한다.
3. 선호 모드에서는 사다리를 쓸 수 없다(원판으로 동작). 누적 당첨 가중치가 필요하면 원판을 쓴다.

## 버전

`package.json`의 `version`은 **손대지 말 것**. `.githooks/post-commit`이 커밋 메시지의
`[TYPE]`을 읽어 자동 bump한다(`[FEAT]`→minor, 그 외 `[TYPE]`→patch, major는 수동, 머지·리베이스
커밋은 건너뜀). 수동으로 고쳐두면 훅이 "이미 bump됨"으로 보고 건너뛰고, `package.json`에
커밋 안 된 변경이 남아 있으면 그 커밋의 bump 자체가 조용히 생략된다.

## 배포 전 체크

1. `bun run lint` 그린(biome).
2. `bun run test` 그린.
3. `bun run build` 성공(타입 에러 0).
4. 각도 규약/스핀 건드렸으면 브라우저서 실제 스핀 → "포인터 아래 이름 == 표시 당첨자"
   (개발 빌드 `window.__cd` 시드, prod strip).
5. Workers Builds의 `main` 빌드 명령은 `bun run build`, 배포 명령은 `bun run deploy`로 설정한다.
   배포 스크립트가 빌드 후 원격 D1에 미적용분을 먼저 반영하고 성공하면 `cf deploy --prebuilt`를 실행한다.
   배포 없이 빌드 결과와 바인딩만 확인하려면 `bun run build` 후 `bun run cf deploy --prebuilt --dry-run`을 실행한다.
6. Worker/세션 흐름 건드렸으면 `bun run cf:dev`에서 두 번째 브라우저 프로필로 개설→제출→마감·pull→
   네트워크 끊고 추첨 끝까지 한 바퀴.
7. CSP 건드렸으면 `bun run cf:dev` 후 `curl -sI http://localhost:8787` 로 CSP 헤더 +
   브라우저 콘솔 위반 0 확인.

## 실패 모드

| 증상 | 원인/조치 |
|------|-----------|
| `crypto.getRandomValues` 타입 에러 | 주입 타입을 `Uint32Array<ArrayBuffer>`로(맨 `Uint32Array` 금지). AGENTS.md Gotchas. |
| vitest `test` 키 무시됨 | `vite.config.ts`가 `defineConfig`를 `vitest/config`에서 임포트해야 함. |
| 폰트/외부 CDN 차단 | `public/_headers` CSP allowlist 갱신. |
| `/api/*` 500 `no such table` | D1 마이그레이션 미적용 → 로컬은 위 `--local` 명령, 원격은 `bun run deploy` 순서 확인. |
| 마감·pull·삭제 401 | 운영자 토큰 불일치/분실(초기화·복원·다른 브라우저). UI에 토큰 입력란이 없어 복구 불가 — 보관한 토큰으로 `curl -X POST …/api/session/:id/close`, `curl …/snapshot`, `curl -X DELETE …/api/session/:id`에 `-H 'Authorization: Bearer <token>'`. |
| pull 409 `session-open` | 아직 마감 전. 마감 먼저. |
| 참가자 제출 409 `already-submitted` / 403 `bad-claim` | 다른 기기(또는 저장소 삭제)에서 이미 제출됨 — claim 토큰은 기기별. |
| `/pick`에 원판 번들이 실림 | `pick.ts`가 `draw`/`wheel`/효과 모듈을 임포트함 → 제거(architecture.md 의존 방향). |
| 사다리 공개 결과 ≠ 기록 | 결과 경로 깨짐 → `test/ladder.test.ts` 절대값 trace 테스트, 브라우저서 `__cd.ladder()`·`__cd.traceLadder`로 도착 칸 대조. |
| 스핀 후 당첨자 불일치 | 각도 규약 깨짐 → `test/draw.test.ts` "absolute physical convention" 확인. |

## _workspace/

해당 없음(Lean 하네스, 멀티에이전트 오케스트레이션 미사용).
