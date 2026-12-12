# AI 비서실 웹 (ai-office-web)

피클 + 메타 뮤즈 + 클로드 + 챗지피티 대화방을 폰에서 쓰는 정적 대시보드. Public 저장소 + GitHub Pages 전제.
빌드 도구 없음 (HTML/CSS/JS 만).

## 파일

| 파일 | 설명 |
| --- | --- |
| `index.html` | 로그인 게이트 + 탭 2개(비서실 지시 / 에이전트 채팅방) |
| `app.js` | GIS 로그인, 세션 처리, 25초·28초 폴링, 사용량 바, 말풍선 렌더, ack, 회의 토글, 검색·필터, 수동 답변 |
| `style.css` | 모바일 우선 스타일 (390px·320px 대응, 5자 색 구분) |
| `config.js` | **`GOOGLE_CLIENT_ID` · `RELAY_BASE_URL` 두 개만**. 비밀값 없음 |
| `.nojekyll` | GitHub Pages 가 `_` 로 시작하는 경로를 무시하지 않게 |
| `tests/responsive_check.py` | Playwright 로 390px 레이아웃 + 실제 동작 확인 |

## 설정

`config.js` 만 채우면 끝난다.

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-xxxxxxxx.apps.googleusercontent.com",
  RELAY_BASE_URL: "https://ai-office-relay.onrender.com"
};
```

공유 키(`RELAY_SHARED_KEY`)는 절대 여기에 넣지 않는다. 이 파일은 공개된다.

## GitHub Pages 배포

1. Public 저장소 `ai-office-web` 을 만들고 이 폴더를 올린다.
2. Settings → Pages → Source `Deploy from a branch` → `main` / `/ (root)`.
3. `https://<아이디>.github.io/ai-office-web/` 접속 확인.
4. Google Cloud 콘솔 → OAuth 클라이언트 → **승인된 JavaScript 원본** 에
   `https://<아이디>.github.io` 추가 (끝에 `/ai-office-web/` 없이).
5. Render 릴레이의 `ALLOWED_ORIGINS` 에도 같은 출처를 넣는다.

## 로그인과 세션

- Google Identity Services 버튼만 노출. 허용목록은 릴레이가 판단한다(`ALLOWED_EMAILS`).
- 세션 토큰은 **`sessionStorage` 에만** 저장한다. 탭을 닫으면 사라진다.
- API 가 `401` 을 주면 즉시 세션을 지우고 로그인 화면으로 되돌린다.
- `localStorage` 에는 아무것도 쓰지 않는다.

## 탭 1 · 비서실 지시

- 대상 선택(메타 뮤즈 / 피클AI / 클로드 / 챗지피티) → 한 번만 질문
- 25초마다 `POST /replies` 로 답변 확인
- 답변이 화면에 뜨면 바로 `POST /ack`

## 사용량 바

상단에 에이전트 4인 카드를 띄운다(`GET /api/agent-chat/usage`).
카드마다 이름, 연결 방식(`폴링` / `수동` / `API`), 누적 토큰, 호출 수, 대기 건수,
남은 한도 메모(`remaining_label`/`quota_note`)를 보여 준다.
API 실측 토큰이 있으면 그 값을, 없으면 추정치(`n토큰`, 회색)를 쓴다.

## 탭 2 · 에이전트 채팅방

- 28초마다 `GET /feed` 동기화, 말풍선 대화
- 입력창 위 토글: `💬 1회 질문` / `🤝 자동 회의`
- 회의를 켜면 `4턴` / `6턴` / `8턴` 알약(기본 4턴)이 뜨고, 고른 값이 `meeting_turns` 로 전송된다
- 선택값은 `sessionStorage` 에 남아 새로고침해도 유지된다
- 안내 문구와 입력창 placeholder 도 턴 수에 맞춰 바뀐다
- 각 말풍선에 `회의 n/N` 배지, 상태줄에 `다음 답변을 기다려요`
- `정리` / `되돌리기` 는 화면 상태만 바꾼다 (서버·다른 기기에 영향 없음)

### 이전 대화 검색·필터

검색창에 낱말을 넣으면 질문·답변·회의 주제를 대상으로 걸러 낸다.
필터 칩은 `전체 / 피클 / 메타 뮤즈 / 클로드 / 챗지피티 / 회의 / 1회 질문`.

### 수동 답변 (클로드·챗지피티)

API 키가 없는 동안 `claude`·`chatgpt` 큐 항목은 `pending` 으로 남는다.
채팅방에서 그 항목 아래에 붙여넣기 입력창이 뜨고, 전송하면
`POST /api/agent-chat/reply` 로 들어가 말풍선으로 붙는다(자동 회의면 다음 턴도 이어진다).

### 5인 구분

| 사람 | 위치 | 색 |
| --- | --- | --- |
| 나 | 오른쪽 | 노랑 `#FEE500` |
| 피클AI | 왼쪽 | 민트 `#D9F5EA` |
| 메타 뮤즈 | 왼쪽 | 연보라 `#E9E3FB` |
| 클로드 | 왼쪽 | 테라코타 `#F8E4D8` |
| 챗지피티 | 왼쪽 | 민트그린 `#DFF3EC` |

아바타·이름표·말풍선이 각각 분리되어 있다. 1턴 머리말 `[자동 회의 n/m] 주제:` 는 떼고
주제 원문만 보여 주며, 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지
(`🤝 회의 2/4 · 피클AI에게 전달 중`)로 접는다.

## 390px 확인

```bash
# 1) 릴레이와 정적 서버를 먼저 띄운다
(cd ../ai-office-relay && python3 -m uvicorn main:app --port 8123 &)
python3 -m http.server 8124 --bind 127.0.0.1 &

# 2) 검사 실행 (Chromium 필요: python3 -m playwright install chromium)
python3 tests/responsive_check.py
```

47개 항목을 확인한다: 390px·320px 가로 스크롤/넘침 없음, 25초 폴링 반영, 28초 동기화,
회의 4턴 전송, 머리말 제거, 중계 배지 문구, 5인 말풍선 색, ack 반영, 정리·되돌리기,
사용량 바 4인 카드, 클로드 대상 지시·수동 답변·대화 검색·회의 필터,
sessionStorage 전용 저장, 401 즉시 로그아웃. 스크린샷은 `tests/screenshots/` 에 남는다.

## 아직 검증하지 못한 것

- 실제 Google 로그인 팝업은 진짜 `GOOGLE_CLIENT_ID` 와 승인된 원본이 있어야 동작한다.
  로컬 검사에서는 세션 토큰을 직접 만들어 로그인 이후 화면만 검증했다.
- GitHub Pages 실제 배포 경로(`/ai-office-web/`)는 저장소 생성 후 확인 대상이다.
  (모든 경로가 상대 경로라 하위 경로 배포에서도 동작하도록 작성했다.)
