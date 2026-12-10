# 설계 결정 기록 (DECISIONS)

요청서에 명시되지 않았거나 해석이 필요한 부분을 어떻게 결정했는지 기록합니다.

## 1. 프로젝트 구조

| 항목 | 결정 | 이유 |
|---|---|---|
| 저장소 형태 | 단일 `package.json` (워크스페이스 미사용) | 서버/웹/공용 코드가 같은 TS 설정을 공유. 설치·실행 명령 단순화 |
| 디렉터리 | `src/shared`(도메인·엔진), `src/server`, `web`(Vite root), `prisma`, `tests` | 엔진은 서버와 브라우저 양쪽에서 import (카운트다운 계산 재사용) |
| 서버 실행 | `tsx` 로 TS 직접 실행 (별도 빌드 없음) | MVP 단계에서 빌드 파이프라인 최소화 |
| 웹 배포 | `vite build` → `dist/web` 를 Fastify가 정적 서빙 | 운영 시 포트 1개(38080)로 폰 접속 단순화 |
| Prisma 버전 | 6.x (`prisma-client-js`) | 7.x는 driver adapter/`prisma.config.ts` 필수로 구성이 복잡. 6.x가 SQLite 단일 파일 운용에 가장 단순 |
| TypeScript | 5.x | 7.x(네이티브 포트)는 생태계 호환성 검증 부족 |
| 환경 변수 | Node 내장 `process.loadEnvFile()` 사용, dotenv 미사용 | 의존성 최소화 |

### 알려진 이슈
- `npm audit` 에서 `prisma`(CLI, devDependency) → `@prisma/config` → `deepmerge-ts` high 경고가 보고됨. 런타임(@prisma/client)이 아닌 CLI 전용 경로이며, 권장 수정(`--force`)은 prisma 다운그레이드라 적용하지 않음.
- `concurrently`(개발 모드 전용)가 고정한 `shell-quote@1.9.0` 의 critical 경고(GHSA-pqg4-j6r4-53mv)는 `package.json` `overrides` 로 `^1.12.0` 강제. 배포판에는 포함되지 않는 개발 도구.

## 2. 도메인 모델 확장

요청서의 Cue 필드(camera, shotSize, note, durationSec, section, atemAction) 외에 진행 모드 구현에 필요한 최소 필드를 추가했습니다.

| 위치 | 필드 | 용도 |
|---|---|---|
| Act | `mode` | `MANUAL` / `SECTION` / `TIMECODE` (Act별 진행 모드) |
| Act | `bpm`, `beatsPerBar`(기본 4) | SECTION 모드 자동 진행 시간 계산 |
| Cue | `bars` | SECTION 모드에서 이 큐가 유지되는 마디 수. 길이 = `bars × beatsPerBar × 60 / bpm` 초 |
| Cue | `tcInSec` | TIMECODE 모드에서 Act 시작 기준 진입 시각(초). 비우면 앞 큐들의 `durationSec` 누적값 |

- **section**: 요청서 예시(V1/PRE/CH/BR/OUTRO)에 INTRO, V2, V3, INST, TAG 를 프리셋으로 추가. 값 검증은 `^[A-Z][A-Z0-9]{0,7}$` 로 느슨하게 허용 (V4, CH2 등 실제 콘티 대응).
- **camera**: 1~8 (ATEM 입력 번호와 1:1 매핑).

## 3. 큐 진행 엔진 (`src/shared/engine.ts`)

- `reduce(service, state, event) → { state, effects }` 순수 함수. 시간은 모든 이벤트에 `now` 로 주입 → 테스트에서 가짜 시계 불필요.
- 부수효과는 `effects` 로만 표현: `ATEM`(큐의 atemAction), `TIMECODE_START/STOP`(타임코드 소스 제어). 서버가 실제 실행.
- 위치는 `(actIndex, cueIndex)`, STANDBY 는 `(-1, -1)`. 빈 Act 는 GO/BACK 시 건너뜀.

### 모드별 규칙

| 모드 | GO | 자동 진행 |
|---|---|---|
| MANUAL | 다음 큐 | 없음 (`durationSec` 은 카운트다운 표시용) |
| SECTION | 자동 진행 중인 섹션 블록 안이면 **다음 섹션 첫 큐로 점프**(=섹션 시작 수동 트리거), 아니면 다음 큐 | 같은 section 라벨이 연속된 블록 안에서 `bars`·`bpm` 기준. 블록의 마지막 큐는 시간이 지나도 머무름(다음 섹션 트리거 대기) |
| TIMECODE | 다음 큐 (수동 선행 허용) | 타임코드가 가리키는 마지막 큐로 **전진만** 함. 중간 큐를 건너뛰면 ATEM 은 최종 큐만 전송 |

- SECTION 자동 진행 시 새 큐 시작 시각 = 이전 큐 시작 + 길이 (TICK 지연과 무관하게 박자 누적 오차 없음). 지연된 TICK 한 번에 여러 큐를 넘기면 ATEM 효과도 순서대로 모두 발생.
- 섹션 라벨이 없는 큐, 또는 `bars`/`bpm` 이 없는 큐는 SECTION 모드에서도 GO 로 한 큐씩 진행.
- 같은 섹션을 연속 반복(예: 후렴 2회)하려면 섹션 라벨을 달리 하거나(CH, CH2) 사이에 다른 섹션이 있어야 블록이 분리됨.
- Act 경계는 모드와 관계없이 항상 GO 로 넘어감 (자동으로 다음 순서로 넘어가지 않음 — 라이브 안전성 우선).

### BACK
- 직전 큐로 이동(Act 경계 넘음)하고 해당 큐의 ATEM 액션을 **다시 전송** → 화면도 이전 샷으로 복귀.
- SECTION 블록 안으로 돌아가면 그 큐부터 자동 진행 재개.

### HOLD (토글)
- HOLD 중: SECTION 자동 진행·TIMECODE 추종 정지. 큐 경과 시간도 멈춤.
- 해제 시 `cueStartedAt` 을 HOLD 시간만큼 뒤로 밀어 남은 마디부터 이어감.
- HOLD 중에도 디렉터의 GO/BACK/JUMP 는 동작(수동 개입 우선), HOLD 상태는 유지.
- TIMECODE 는 HOLD 중에도 수신값만 기록하고, 해제 후 다음 타임코드 수신 시 현재 위치로 따라잡음(외부 타임코드는 멈추지 않는 것이 실제 동작).

### 탈리(ON AIR) 판단
- **모든 큐는 자기 카메라를 송출로** 만든다(`programCamera`). `macro`/`dsk` 큐는 송출 카메라가 다르면 먼저 CUT 한 뒤 매크로·DSK 실행 (0.0.5~. 이전에는 PGM 유지 → "지금 내 샷" 인데 탈리가 안 들어오는 혼란이 있었음)
- 서버는 ATEM 이 연결돼 있으면 **실제 ATEM PGM 입력**을, 아니면 엔진의 `programCamera` 를 탈리로 사용.

### 카운트다운 (`upcoming`, `cameraView`)
- 현재 큐 남은 시간 + 이후 큐 길이 누적으로 각 큐의 ETA 계산.
- 모든 전환이 자동이면 `exact=true`(정확), 중간에 수동 GO 가 필요하면 "즉시 GO 가정" 최소 추정치(`exact=false`), 길이를 모르는 큐가 끼면 `etaMs=null`(“큐 N개 후”로 표시).
- 엔진이 브라우저에서도 동작하므로 CueScreen 은 서버 시간 오프셋만 보정해 로컬에서 매 프레임 카운트다운 계산.

### 편집 중 갱신 (`reconcile`)
- 라이브 중 에디터 저장 시 현재 큐 id 로 위치를 다시 찾음. 큐 삭제 시 같은 Act 의 가까운 큐, Act 삭제 시 STANDBY.

## 4. 서버 / WebSocket

| 항목 | 결정 |
|---|---|
| WebSocket | `@fastify/websocket` 대신 `ws` 를 Fastify 의 http 서버 `upgrade` 이벤트에 직접 연결 (요청서 "WebSocket(ws)"). 경로 `/ws` |
| 상태 보관 | `ShowRuntime` 이 메모리에 엔진 상태 보관. 서버 재시작 시 STANDBY 로 시작 (라이브 위치는 DB 저장 안 함 — 재시작 후 디렉터가 JUMP 로 복귀) |
| 시작 시 로드 | 가장 최근 수정된 행사를 자동 로드. 디렉터 콘솔에서 교체 가능(`POST /api/show/load`) |
| 자동 진행 주기 | 20ms 간격 TICK (SECTION Act 에서만). 박자 기준 시각은 엔진이 보정하므로 타이머 지터는 누적되지 않음 |
| 명령 권한 | WS 에서 `hello.role = director` 인 클라이언트만 GO/BACK/HOLD/JUMP/RESET 허용. CueScreen(cam)은 읽기 전용. 인증은 없음(행사장 내부 LAN 전제) |
| HTTP 명령 | `POST /api/show/command` 추가 — Bitfocus Companion/Stream Deck 의 HTTP 액션으로 GO 버튼 매핑 가능 |
| 시간 동기화 | `ping`/`pong` 으로 서버 시각 오프셋 계산 → 폰 시계가 틀려도 카운트다운 정확 |
| 끊김 감지 | 15초 주기 WS ping/pong, 응답 없으면 정리 (폰 잠금/와이파이 전환 대비). 클라이언트는 자동 재접속 |
| 에디터 저장 | 전체 문서 PUT. 클라이언트가 Act/Cue id 를 유지해 보내면 upsert, 빠진 항목 삭제. 다른 행사 소유 id 는 409 |
| JSON 내보내기 | `{ format: "camcue/service@1", exportedAt, service }`, id 제거(다른 PC로 이식 시 충돌 방지). 가져오기는 래퍼 없는 서비스 객체도 허용 |
| 테스트 DB | Vitest globalSetup 에서 `prisma db push` 로 템플릿 SQLite 생성 → 테스트 파일마다 복사해 독립 사용 |

## 5. 디렉터 콘솔 (`/director`)

- 단축키: `Space`=GO, `Backspace`=BACK, `H`=HOLD 토글. 키 반복(`repeat`)·입력 필드 포커스·조합키(Ctrl/Alt/Meta)는 무시해 오조작 방지.
- 버튼을 마우스로 누른 뒤 Space 를 치면 "버튼 클릭 + 단축키" 로 GO 가 두 번 나가는 문제 → 전송 버튼은 포커스를 받지 않게 처리.
- 런시트(우측)는 **더블클릭**으로 JUMP (한 번 클릭 오조작 방지). 현재 큐 자동 스크롤.
- NEXT 카드에 "자동 전환 0:15" / "수동 GO 대기" 를 구분 표시.
- RESET 은 확인 대화상자 필수.
- 탈리 그리드: ATEM 연결 시 실제 PGM/PVW, 미연결 시 엔진 추정(라벨로 출처 표시).
- 카메라별 고정 색상(1 파랑, 2 초록, 3 노랑, 4 보라, 5 청록, 6 주황, 7 분홍, 8 회색)을 전 화면 공통 사용.

## 6. CueScreen (`/cam/:n`)

- 다크 고정(테마 토글 없음), 모든 크기 `vmin` 기준 → 폰 세로/가로·태블릿 모두 큰 글씨.
- 표시 우선순위: **ON AIR 중이면 "지금 내 샷" + 남은 시간**, 아니면 **"다음 내 샷" + 내 차례까지 카운트다운**. 하단에 "그 다음" 샷.
- 카운트다운 표기: 정확(자동 전환만 남음) `0:12` / 수동 GO 포함 추정 `≈ 0:41+` / 길이 미정 `큐 N개 후`. 5초 이하(정확)일 때 노란색 강조.
- 탈리: PGM = 빨간 두꺼운 테두리 + 배경 붉게 + ON AIR 배지 깜빡임, PVW = 초록 테두리(“곧 내 차례” 준비). ATEM 실제 상태 우선.
- ON AIR 진입 시 진동(안드로이드, 사용자 탭 이후).
- **화면 꺼짐 방지**: 첫 진입 시 "탭해서 시작" 오버레이 → 사용자 제스처로 Wake Lock + 전체화면 요청.
  - Wake Lock API 는 **보안 컨텍스트(HTTPS/localhost)에서만** 동작. 현장 LAN 에서 `http://192.168.x.x` 로 접속하면 사용 불가 → 음소거 반복 비디오(canvas `captureStream`) 재생 폴백(NoSleep 방식, best-effort).
  - 확실히 하려면 `TLS_CERT`/`TLS_KEY` 환경변수로 HTTPS 서비스(README 의 mkcert 안내) 또는 폰 자동 잠금 해제.
- 탭 전환·잠금 후 복귀 시 Wake Lock 재요청 + WebSocket 즉시 재접속.

## 7. 에디터 (`/editor/:id`)

- **타임라인**: Act 마다 가로 레인 1개. 큐 블록 너비 = 계산된 길이(SECTION: 마디·BPM, TIMECODE: 다음 큐 TC 차이, 그 외 durationSec) × 줌. 길이 미정 큐는 고정 폭 + 점선 테두리.
- 블록 상단 색 = 카메라 색, 섹션 라벨 띠 = 섹션 색(CH 빨강, V 파랑, PRE 보라 …). 섹션 블록 시작 큐만 진하게 표시.
- **드래그 정렬**: `@dnd-kit/sortable` (5px 이상 움직여야 드래그 → 클릭 선택과 구분). 키보드 정렬도 지원(`Alt+←/→`).
- **Act 간 큐 이동**은 드래그 대신 인스펙터의 "다른 순서로 이동" 셀렉트로 처리 (레인 간 드래그는 오조작 위험 대비 이득이 작다고 판단).
- 새 큐는 직전 큐의 섹션·마디·카메라를 이어받음 (같은 섹션 연속 입력 속도).
- **저장 모델**: 로컬에서 편집 → `저장`(Ctrl+S) 시 전체 문서 PUT. 미저장 상태 표시 + 페이지 이탈 경고. 라이브 중인 행사면 즉시 런타임에 반영(현재 큐 유지).
- 새 Act/Cue id 는 클라이언트에서 UUID v4 생성. LAN HTTP(비보안 컨텍스트)에서는 `crypto.randomUUID` 가 없으므로 `getRandomValues` 폴백.
- **JSON 내보내기**는 저장된 서버 버전 기준(미저장 시 비활성). **가져오기**는 항상 새 행사로 생성(기존 행사 덮어쓰기 없음).
- 편집 연산은 `src/shared/editorOps.ts` 순수 함수로 분리하고 Vitest 로 검증.
- 정적 파일 서빙은 `@fastify/static` wildcard 모드 (서버 실행 중 `npm run build` 해도 새 자산 즉시 반영).

## 8. ATEM 어댑터 (`src/server/atem`)

| `ATEM_HOST` | 어댑터 | 동작 |
|---|---|---|
| (비움) | `DisabledAtemAdapter` | 장비 제어 없음. 큐 진행·CueScreen 만 사용 |
| `mock` | `MockAtemAdapter` | 가상 스위처(PGM/PVW/DSK/매크로 시뮬레이션, AUTO 1초). 장비 없이 리허설·데모 |
| `192.168.x.x[:port]` | `RealAtemAdapter` | `atem-connection` 으로 실제 장비 제어 (기본 UDP 9910) |

- 공통 인터페이스 `AtemAdapter` + `executeAtemAction()` 변환 함수. 런타임·테스트는 인터페이스에만 의존.
- **atemAction 매핑**

  | 큐 값 | 스위처 명령 | PGM 변경 |
  |---|---|---|
  | `cut` | `changePreviewInput(cam)` → `cut()` | O |
  | `auto` | `changePreviewInput(cam)` → `autoTransition()` (스위처에 설정된 트랜지션/레이트) | O |
  | `macro:n` | `macroRun(n-1)` — n 은 ATEM Software Control 표기(1부터) | X |
  | `dsk:n:on/off` | `setDownstreamKeyOnAir(on, n-1)` | X |

  - camera 번호 = ATEM 입력 번호 (CAM1 = Input 1). 매핑 테이블은 MVP 범위 밖.
  - M/E 는 기본 M/E 1, `ATEM_ME` 로 변경.
- **PVW 자동 준비**: CUT 직후 다음 큐 카메라를 PVW 에 올림(멀티뷰·탈리에서 "다음 차례" 확인). AUTO 직후에는 트랜지션 중 PVW 변경이 전환 대상을 바꿀 위험이 있어 생략.
- **장애 처리**
  - 연결 실패/끊김은 예외로 앱을 멈추지 않음. `status()` 의 `connected=false`, `lastError` 로 UI 에 표시. `atem-connection` 의 자동 재접속에 맡김.
  - 미연결 중의 큐 전환은 ATEM 으로 보내지 않음(엔진 진행은 계속). **재연결 시 현재 큐를 자동 재송출하지 않음** — 그 사이 수동 스위칭했을 수 있으므로 의도치 않은 화면 전환 방지. 디렉터가 필요 시 JUMP/BACK 으로 재송출.
  - 명령 실패는 로그만 남기고 다음 명령은 계속 실행. ATEM 명령은 직렬 큐로 순서 보장.
- `atem-connection` 은 실제 장비 모드에서만 동적 import (mock/disabled 에서는 워커 스레드 미생성).

## 9. 기타

- `.env` 는 git 제외, `.env.example` 커밋. `npm run setup` 이 없으면 복사.
- 기본 `ATEM_HOST=mock` — 처음 실행해도 탈리·PVW 흐름을 바로 확인 가능. 실제 장비는 IP 로 교체.
- GitHub Actions CI(`.github/workflows/ci.yml`): `npm ci → typecheck → test → build` + 안드로이드 앱 JVM 단위 시험(`android-unit`, 0.1.6~).
- Node 20.12+ 요구 (`process.loadEnvFile`).

## 16. 자동 업데이트 (0.1.7~)

| 항목 | 결정 | 이유 |
|---|---|---|
| 확인 위치 | GitHub Releases API (`/repos/ighjwg-coder/mini-cuepilot/releases`, 비인증). 프리릴리스 포함, 초안 제외, `CamCue-Setup-vX.Y.Z-win-x64.exe` 가 올라온(`state=uploaded`) 릴리스만 | 모든 릴리스가 프리릴리스라 `/latest` 는 못 씀. 비인증 한도(시간당 60회)는 6시간 주기면 충분 |
| 무결성 | 릴리스 자산의 `digest`(sha256) 와 받은 파일 대조, 크기도 대조. digest 가 없으면 설치 안 함 | 코드 서명이 없는 배포본이라 최소한 전송 중 손상·바꿔치기를 막음 (GitHub 계정이 털리면 막지 못함 — 한계) |
| 설치 실행 | 서버(일반 권한)가 설치 파일을 detached 로 실행 → Inno Setup 로더가 관리자 권한으로 다시 실행(UAC) | 서버를 관리자로 돌리지 않음. UAC "아니요" = 종료 코드 2 → 안내 후 계속 실행 |
| 서버 종료 순서 | 설치 프로그램 `PrepareToInstall` 이 `{app}\update-stop` 에 PID 를 쓰고 → 서버가 0.5초마다 보고 정상 종료 → 최대 약 15초 기다린 뒤 남아 있으면 `taskkill` | 파일 잠금(node.exe) 없이 교체. Restart Manager 에 맡기면 콘솔 창 닫기 등 동작이 불확실 |
| 다시 실행 | `DeinitializeSetup` 에서 `ExecAsOriginalUser(CamCue.cmd --after-update)` (성공·실패 모두) | 관리자 권한이 아닌 원래 사용자로 실행 (데이터가 `%LOCALAPPDATA%`). 실패해도 캠큐가 꺼진 채로 남지 않게 |
| 결과 확인 | 실행 전 `updates\pending.json {from,to,pid,startedAt,log}` → 다시 켜진 서버가 실제 버전과 `to` 비교. 24시간 지난 기록은 무시 | 설치 프로그램 종료 코드를 서버가 받을 수 없음 (서버가 먼저 꺼짐) |
| 잠금 | 큐가 대기(standby)가 아니면 설치 시작 거부(409), 받는 사이 시작되면 설치 안 함 | 행사 중 서버가 꺼지는 사고 방지 |
| 권한 | 설치 시작은 루프백 접속 + Origin = Host 일 때만 | 같은 Wi-Fi 의 다른 기기·다른 웹사이트가 업데이트를 일으키지 못하게 |
| 폰 앱 | 캠큐 PC 의 `/app`(설치판에 함께 든 같은 버전 APK)에서 받아 `PackageInstaller` 세션 설치. 안드로이드 12+ 는 `USER_ACTION_NOT_REQUIRED` 요청 | 인터넷 없이 Wi-Fi 만으로. 서명이 같은(저장소의 공개 키) 자기 업데이트라 조건이 맞으면 확인 창 없음. 버전 코드가 안내된 버전과 같은지 확인 |
| 폰 화면 | 접속 직후 서버가 `{type:'server', version, apk}` 를 보냄 → 웹 화면 버전과 다르면 한 번 새로고침 (행사 진행 중·내 카메라 송출 중이면 미룸) | 캠큐 PC 만 업데이트되고 폰은 옛 화면으로 남는 것 방지 |

**바꾸면 안 되는 약속** (옛 버전 서버 ↔ 새 설치 프로그램이 만나므로 버전이 바뀌어도 유지):
설치 프로그램 인자 `/SILENT /SUPPRESSMSGBOXES /NORESTART /NOCANCEL /DIR= /LOG= /CAMCUEPID=`,
종료 요청 파일 `{app}\update-stop` (내용 = 서버 PID), 다시 실행 인자 `CamCue.cmd --after-update`,
`%LOCALAPPDATA%\CamCue\updates\pending.json` 형식, 설치 파일 이름 `CamCue-Setup-vX.Y.Z-win-x64.exe`,
앱 브리지 `hasAppUpdate()` · `appUpdateStart(version)` · `appUpdateState()`.

**확인하지 못한 것**: 실제 PC 에서 UAC 창이 바로 뜨는지·작업 표시줄에서 깜빡이는지 (CI 러너는 권한 확인 창이 뜨지 않는 환경),
실제 폰에서 확인 창 없이 설치되는지·"이 출처 허용"이 필요한지 (기기·제조사별 차이 가능), 회사 프록시 환경.

## 15. 인터컴 (0.1.6~)

| 항목 | 결정 | 이유 |
|---|---|---|
| 구조 | 파티라인. 서버는 **섞지 않고 전달만**, 받는 쪽이 사람별로 지연을 흡수한 뒤 섞음 | 서버 처리·지연 최소, 사람별 "말하는 중" 표시 가능. 말하는 사람 1명당 약 0.27 Mbps × 듣는 수 → 카메라 8대 규모에서는 Wi-Fi 부담이 작다고 판단 (실측 아님) |
| 대상 | 0 전체 · 1~8 카메라(받는 폰에 PRIVATE 표시) · 255 방송실. 방송실 참여자는 모든 대상을 들음. 카메라맨은 항상 전체로 말함 | 방송실이 한 카메라에게만 지시하는 경우 |
| 소리 형식 | 16 kHz 모노 s16le PCM, 20ms(320 샘플). 12바이트 헤더 `'C' 'I'`·버전·종류·u32 키·u16 일련번호·u16 aux(대상/표시, 0x100 = 말 시작) | 코덱(Opus 등) 의존성 없이 앱·브라우저·서버가 같은 형식 (`src/shared/intercom.ts` ↔ `IcProtocol.kt`, 바이트 대조 시험) |
| 전송 | 폰 앱 = UDP (HTTP 와 같은 포트 번호), 방송실 PC 화면 = 웹소켓 `/ws/intercom` | UDP 는 늦은 조각을 기다리지 않음(TCP 재전송 지연 없음). 브라우저는 UDP 불가 → 같은 PC(localhost)라 웹소켓으로 충분 |
| 참여 | `POST /api/intercom/join` → u32 토큰. 1초 핑, 8초 무응답이면 제거, 모르는 토큰엔 REJOIN. 같은 기기 ID 로 다시 참여하면 이전 참여 제거 | 앱 재시작·IP 변경 시 유령 참여자 방지 |
| 지연 흡수 | 60ms 시작, 늦은 조각마다 +20ms (최대 240ms), 10초 동안 늦음이 없으면 −10ms. 지연+100ms 넘게 쌓이면 버림. 400ms 넘게 끊기거나 말 시작 표시면 새 발화 | Wi-Fi 흔들림 흡수와 지연 누적 방지의 균형. 웹·앱 같은 알고리즘 (`web/src/lib/intercom.ts`, `JitterMixer.kt`) |
| 누르는 동안 (앱) | 앱 화면(WebView)이 0.5초마다 네이티브 엔진에 hold, 엔진은 1.5초 동안 신호가 없으면 스스로 끔. 화면은 마지막으로 보낸 상태(ref)를 보고만 hold 를 다시 보냄 | 화면이 멈춰도 마이크가 켜진 채 남지 않게. 손을 뗀(off) 직후 타이머가 hold 를 다시 보내 마이크가 다시 켜지는 경쟁 방지 (E2E 로 수정 전 재현·수정 후 통과 확인) |
| 스트림덱 | `POST /api/intercom/ptt` → 마이크를 켠 방송실 PC 화면 중 마지막(또는 "이 화면으로 받기") 화면으로 전달. 떼기 없이 3분이면 자동으로 끔. PIN 규칙 적용 (참여·퇴장만 예외) | Companion 은 소리를 다루지 않음 → 방송실 PC 화면의 마이크를 원격으로 켜고 끔. 떼기 신호 유실 대비 |
| 데스크 마이크 | 소리 감지: 문턱 −40 dB(조절), 0.5초 유지, 앞 60ms 붙임, 받는 소리가 나오는 동안 문턱 +10 dB. 브라우저 자동 음량(AGC) 끔 | 마이크 자체 스위치가 곧 말하기 버튼. AGC 는 조용할 때 잡음을 키워 감지가 저절로 열림 |
| 안드로이드 오디오 | `AudioRecord` VOICE_COMMUNICATION (16k → 48k → 44.1k 순으로 열고, 16k 가 아니면 4차 버터워스 6.5 kHz + 선형 보간으로 변환) + 에코 제거·잡음 억제(있으면), `AudioTrack` VOICE_COMMUNICATION 16k, `MODE_IN_COMMUNICATION` | 통화 경로를 써야 블루투스 이어폰 마이크(HFP)와 에코 제거를 씀 |
| 이어폰 선택 | API 31+ `setCommunicationDevice`, 30 이하 `startBluetoothSco`(시작 횟수만큼 정지) · 스피커폰. 순서: BLE 헤드셋 > 블루투스 SCO > 보청기 > USB > 유선 > (허용 시) 스피커. 없으면 재생 음소거 | 스피커 + 마이크 울림(하울링) 방지 |
| 권한 | RECORD_AUDIO, MODIFY_AUDIO_SETTINGS, FOREGROUND_SERVICE(+_MICROPHONE), POST_NOTIFICATIONS. BLUETOOTH_CONNECT 는 요청 안 함 | 공식 문서상 `startBluetoothSco` 는 MODIFY_AUDIO_SETTINGS 만 명시. 통신 장치 지정에 BLUETOOTH_CONNECT 가 필요한지는 문서에 없음 → **실기 확인 필요** |
| 백그라운드 | 포그라운드 서비스(microphone 유형) + 부분 웨이크락(최대 6시간) + Wi-Fi 잠금(LOW_LATENCY 29+, HIGH_PERF 34 미만) | 화면이 꺼져도 계속. 34+ 는 HIGH_PERF 가 LOW_LATENCY 로 대체되고, LOW_LATENCY 는 화면 켜짐·앱이 앞일 때만 → 화면을 끄면 늦어질 수 있음을 문서화 |
| 아이폰 | 미지원 | 사용자 결정 (앱 배포 제약은 14 절) |
| 보안 | 암호화·인증 없음, 폰 참여는 PIN 없이 | 행사장 내부 LAN 전제 (9 절과 같음). 필요하면 이후 참여 PIN 추가 |
| 검증 | 서버·웹 vitest, 안드로이드 JVM 단위 시험 (실행 중인 서버 대조는 `CAMCUE_IC_URL` 있을 때만), Chromium E2E (가짜 마이크 + WAV, 앱 브리지 흉내) | 에뮬레이터(KVM)·실기 없음 → 실제 폰 오디오·블루투스·화면 꺼짐·지연은 미검증 |

## 14. 안드로이드 앱 · 자동 검색 (0.0.4~)

| 항목 | 결정 | 이유 |
|---|---|---|
| 플랫폼 | 안드로이드만. 아이폰은 브라우저(홈 화면에 추가) | iOS 는 앱스토어 외 배포가 Mac·유료 계정·기기 등록/7일 만료 등으로 과원 배포에 비현실적 |
| 앱 구조 | 네이티브(Kotlin) 껍데기 + WebView 로 서버의 `/cam/N` 표시 | CueScreen 을 한 곳(웹)에서만 관리 → 서버 업데이트가 앱에 바로 반영. 앱은 검색·화면 유지·진동·재접속만 |
| 의존성 | AndroidX·라이브러리 없음 (Activity·WebView·org.json) | 빌드 단순·APK 소형·버전 충돌 없음 |
| 서버 찾기 | ① UDP 브로드캐스트 `CAMCUE_DISCOVER` → 서버가 실제 포트 응답 ② 응답 없으면 /24 대역 `/api/health` 스캔 ③ IP 직접 입력 | 공유기에 따라 브로드캐스트가 막히는 경우 대비. 서버 포트 자동 변경과 무관하게 찾음 |
| 웹 ↔ 앱 연결 | `window.CamCueApp` (vibrate, version). 앱이면 "탭해서 시작" 생략 | 웹 하나로 브라우저·앱 모두 지원 |
| 화면 꺼짐 | `FLAG_KEEP_SCREEN_ON` | 브라우저 Wake Lock 은 HTTPS 필요 → LAN HTTP 에서 불확실했던 문제 해결 |
| 설치 경로 | 배포판에 APK 동봉 → PC 의 `/app` + 홈 화면 QR, Releases 에도 첨부 | 현장에 인터넷이 없어도 설치 가능 |
| 서명 키 | 저장소에 포함한 공개 키(`android/camcue-release.jks`) | 매 빌드 같은 키 → 덮어 설치(업데이트) 가능. 사내 배포 전제. 플레이 스토어 등록 시 비공개 키(GitHub Secrets)로 교체 필요 |
| 빌드 | GitHub Actions(ubuntu) 에서 APK 빌드 → Windows 잡이 받아 동봉 | 개발 환경에 안드로이드 SDK 불필요 |
| 버전 | `package.json` 버전을 그대로 versionName, versionCode = 주×10000+부×100+수 | 단일 버전 기준 유지 |

## 13. 이케가미 라우터 · GPI 연동 (0.0.3~)

현장 장비: Ikegami **MUPS-FRM45** (45×36 라우팅 스위처, 매뉴얼 NN-8324276R) + K2E Tekpoint **TC-3200** 탈리 분배기 (라우터 GPI OUT → TC-3200).

| 항목 | 결정 | 이유 |
|---|---|---|
| 어댑터 구조 | 기존 `AtemAdapter` 인터페이스를 그대로 구현 (`IkegamiRouterAdapter`, `GpiSwitcherAdapter`) | 엔진·런타임·화면 수정 없이 스위처만 교체. 이름은 호환을 위해 유지 |
| 라우터 동작 매핑 | setPreview = 다음 카메라 기억, cut/auto = PGM 출력 크로스포인트 전환, macro/dsk = 미지원 오류 | 라우터에는 PVW·M/E·DSK 가 없음 |
| RS-422 명령 형식 | **템플릿(`IKEGAMI_TAKE`)으로 입력**, 프로토콜을 코드에 넣지 않음 | 매뉴얼에 Sony DVS/BVS·GVG-200 지원만 명시되고 바이트 형식이 없음. 추측으로 구현하면 송출 장비에 잘못된 명령을 보낼 위험 → 제조사 문서를 받으면 프로그램 수정 없이 반영 |
| 통신 기본값 | 38400 / 8 / 1 / ODD | 매뉴얼 p.11 |
| 시리얼 라이브러리 | `serialport` (네이티브, 필요할 때만 동적 import) | Windows COM 포트 표준. 프리빌드 바이너리 포함 → 설치판에 컴파일 불필요. CI 스모크 테스트에서 Windows 로드 확인 |
| 실제 탈리 | GPI 입력 모듈을 **Modbus TCP** 로 폴링(기본 50ms), `TALLY_SOURCE=gpi` 면 스위처 보고값보다 우선 | 라우터 GPI OUT 은 오픈 컬렉터 접점 → PC 가 직접 못 읽음. Modbus TCP 는 산업용 입력 모듈 공통 규격이라 특정 제품에 묶이지 않음. 패널로 직접 컷해도 실제 송출이 반영됨 |
| Modbus 구현 | 자체 최소 클라이언트 (함수 01·02·05), 요청 직렬화, 시간 초과 시 재연결 | 필요한 기능이 3개뿐, 의존성 최소화. 저가 모듈의 동시 요청 문제 회피 |
| 극성 | `GPI_TALLY_INVERT` | 배선(전압 감지 방식)에 따라 ON AIR 가 입력 ON/OFF 어느 쪽일지 현장 측정 전 확정 불가 |
| 큐 불일치 경고 | GPI 실측 PGM ≠ 엔진 PGM 이면 디렉터에 경고 | 패널 수동 컷·명령 실패를 바로 알아챔 |
| 설정 변경 | 장비 연결 화면에서 저장 → config.env 갱신 + **실행 중 재연결** (`SwitchableAdapter` 로 안쪽 어댑터만 교체) | 현장 시험 중 프로그램 재시작 반복 방지. 파일의 주석·다른 값은 보존 |
| 가상 장비 | `IKEGAMI_PORT=mock`, `GPI_HOST=mock` | 장비 없는 곳에서 화면·흐름 시험 |
| 안전 | 시험 컷 버튼은 확인 창, 기본값은 기존과 동일(ATEM mock) | 실제 송출 장비 오조작 방지, 기존 사용자 영향 없음 |

## 12. 범용 용어 (0.0.3~)

| 항목 | 결정 | 이유 |
|---|---|---|
| 화면·문서 용어 | 예배 → **행사**, 찬양/대표기도/설교 → 공연/인사말/강연, 인도자/회중/강대상 → 보컬/객석/연단 | 사용자 요청: 공연·컨퍼런스 등 일반 행사에도 거부감 없이 쓰도록 신앙 용어 제거 |
| 내부 이름 | 코드의 `Service`(DB 모델·API 경로 `/api/services`)는 유지 | 사용자에게 보이지 않고, 바꾸면 저장 데이터·API 호환이 깨짐 |
| 기존 데이터 | 사용자가 이미 만든 큐시트(예전 샘플 포함)는 건드리지 않음 | 사용자 데이터 임의 수정 금지. 예전 샘플은 홈에서 직접 삭제 가능 |
| 변경 이력 | CHANGELOG 의 과거 버전 기록은 당시 표현 그대로 둠 | 이력은 사실 기록 |

## 11. 이름 변경 · 포트 (0.0.2~)

| 항목 | 결정 | 이유 |
|---|---|---|
| 이름 | Mini CuePilot → **CamCue(캠큐)** | "CuePilot" 은 같은 분야(생중계 카메라 큐) 상용 제품(CuePilot ApS) 이름. 공개 배포 시 상표·혼동 시비 소지 제거. "CamCue" 동명 방송 소프트웨어 검색 결과 없음 |
| 업그레이드 | 설치 프로그램 AppId 유지 + 예전 폴더·바로가기·방화벽 규칙 정리, 데이터는 `MiniCuePilot\cuepilot.db` → `CamCue\camcue.db` 복사 | 기존 사용자 큐시트 보존. 예전 데이터 폴더는 삭제하지 않음(롤백 대비) |
| 기본 포트 | **38080** | v0.0.1 기본 3000 이 Hyper-V/WSL/Docker 의 예약 포트 대역(`netsh int ipv4 show excludedportrange`)과 겹쳐 `EACCES` 로 실행 실패한 실제 사례. 사용자 요청으로 5자리, 동적 포트 대역(49152~) 밖 |
| 포트 자동 변경 | EACCES/EADDRINUSE 시 38080 → 38090 → 28080 → 18080 → 48080 → OS 자동(0). 바뀐 포트는 `config.env` 에 저장 | 폰 접속 주소가 실행마다 바뀌지 않게 |
| 중복 실행 | 설정 포트에 CamCue 가 이미 응답하면 새로 띄우지 않고 기존 화면을 엶 | 바로가기 두 번 클릭 시 포트만 바뀐 두 번째 서버가 뜨는 혼란 방지 |
| 검증 | EACCES/EADDRINUSE 분류·후보 순서·저장은 단위 테스트, 실제 Windows 에서는 38080 을 점유한 상태로 자동 전환·`config.env` 저장을 CI 스모크 테스트 | GitHub Windows 러너에서는 Hyper-V 예약과 같은 EACCES 를 만들 수 없음을 확인(`netsh` 관리자 제외는 bind 를 막지 않고, 배타적 점유 소켓은 EADDRINUSE 로 보고됨). 두 오류는 같은 전환 경로를 탐 |

## 10. 버전 관리 · Windows 배포 (0.0.1~)

| 항목 | 결정 | 이유 |
|---|---|---|
| 버전 체계 | SemVer, 정식 전 `0.0.x` | 사용자 요청. `0.` 버전은 Release 에 Pre-release 표시 |
| 버전 기준 | `package.json` 단일 소스 → `src/shared/version.ts` 로 서버·웹에 주입 | 표시 버전과 배포 파일 버전 불일치 방지 |
| 변경 이력 | `CHANGELOG.md` (Keep a Changelog). `npm version` 훅이 `[Unreleased]` → 버전 섹션 이동, 비어 있으면 중단 | 릴리스 노트 자동화 + 기록 누락 방지 |
| 배포 형식 | Inno Setup 설치판 + 포터블 ZIP | 단일 exe(Node SEA/pkg)는 Prisma 네이티브 엔진·atem-connection 워커 스레드 때문에 불안정. 런타임 동봉 폴더 방식이 가장 확실 |
| 빌드 위치 | GitHub Actions `windows-latest` | Windows 용 Prisma 엔진을 정식 경로로 생성. 태그 push 시 Release 자동 게시, PR 에서는 아티팩트만 |
| 런타임 | 빌드에 쓴 Node 22 `node.exe` 동봉 | PC 에 Node 설치 불필요 |
| 데이터 위치 | `%LOCALAPPDATA%\CamCue` (`config.env`, `camcue.db`) | Program Files 는 쓰기 불가, 업데이트/제거 시 큐시트 보존 |
| 첫 실행 | 빌드 시 만든 빈 `template.db` 복사 + 샘플 행사 시드 | 사용자 PC 에서 prisma CLI(스키마 엔진) 실행 불필요 |
| 방화벽 | 설치 옵션으로 `node.exe` 프로그램 기준 인바운드 허용, 모든 프로필 | 행사장 Wi-Fi 가 '공용 네트워크'로 분류되는 경우가 많음. 제거 시 규칙 삭제 |
| 용량 | 런타임 의존성만 + Prisma 미사용 DB 엔진(WASM)·소스맵 제거 | 386MB → 약 200MB(압축 시 약 60MB) |
| 코드 서명 | 미적용 | 인증서 비용. SmartScreen 경고 안내로 대체 |
| 실행기 | `.cmd` + 서버 콘솔 창 | 창이 떠 있어야 "서버 동작 중"이 명확하고, 닫으면 종료되는 직관적 모델 |
