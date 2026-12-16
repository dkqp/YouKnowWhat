# You know what?

인스타그램과 X에서 봇을 직접 멘션해 던진 엉뚱한 질문과 주장에 답하는 코미디 앱이다. 맥에서 주기적으로 멘션을 확인하고 ChatGPT로 로그인한 로컬 Codex가 초안을 작성한다. 운영 화면에서 초안을 편집하고 개별 또는 선택한 답글을 게시할 수 있다.

Node.js 24 이상에서 의존성 설치 없이 실행한다.

```sh
npm start
```

브라우저에서 `http://localhost:8788`을 열면 네 가지 준비된 답변을 볼 수 있다. `/operator`에서는 코알라·문어 질문, 고양이 주장, 상식 문장을 시험할 수 있다. 계정 연결 없이도 공개 페이지, 개인정보 처리방침, 데이터 삭제 안내를 확인할 수 있다.

| 주소 | 용도 |
|---|---|
| `/` | 서비스 소개와 예시 |
| `/privacy` | 개인정보 처리방침 |
| `/data-deletion` | 삭제 요청 방법 |
| `/operator` | 계정 연결, 예약 수집 결과, 초안 검토와 게시 |
| `/webhooks/instagram` | Meta 웹훅 확인 및 멘션 수신 |
| `/auth/x/callback` | X OAuth 2.0 PKCE 콜백 |
| `/healthz` | 서비스 응답 확인 |

`.env.example`을 토대로 `.env`를 설정한다. 시제품은 단일 Node 프로세스와 SQLite를 쓴다. 기본 서버는 루프백에 바인딩한다. 외부 시험에는 실제 HTTPS 주소, 운영자 이메일, 운영 화면 암호, 지속 저장 경로를 사용한다. HTTPS 리버스 프록시는 `PUBLIC_ORIGIN`과 같은 주소로 공개한다. 운영 화면은 사용자 이름 `operator`와 `OPERATOR_PASSWORD`로 접속한다. X 연결 토큰은 SQLite에 암호화해 저장하며 토큰 키를 바꾸면 다시 연결할 수 있게 DB의 기존 연결 기록을 정리해야 한다.

### 맥에서 예약 수집과 Codex 초안 쓰기

1. 현재 맥 사용자로 Codex CLI에 ChatGPT 로그인을 한다. `codex login status`에서 `Logged in using ChatGPT`를 확인한다. 실행 경로에 Codex가 없으면 `.env`의 `CODEX_BIN`에 실행 파일의 절대 경로를 넣는다. [Codex 인증 안내](https://learn.chatgpt.com/docs/auth)
2. `.env`에서 `MENTION_INTERVAL_MINUTES=15`처럼 원하는 간격을 지정하고 앱을 실행한다. 설정 예시의 기본값 `0`은 예약 수집 꺼짐이다. `CODEX_DRAFTS_PER_RUN`은 한 번에 생성할 초안 수이며 기본값은 5건이다. 예약 작업은 앱 프로세스가 실행 중인 동안 동작한다. `/operator`의 **지금 수집하고 초안 만들기**로 한 번 실행할 수도 있다.
3. Instagram은 공개 HTTPS 웹훅으로 받은 알림을 보관하고, 예약 실행 때 해당 원문을 읽는다. X는 예약 실행마다 직접 멘션을 조회한다. X의 첫 조회는 이후에 들어올 멘션을 구분할 기준을 잡는다. 초안 생성 실패 건은 30분 뒤부터 다음 예약 실행의 대상이 되며 운영 화면에서 바로 다시 요청할 수도 있다. [Instagram 멘션](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login/mentions) · [X 멘션 조회](https://docs.x.com/x-api/users/get-mentions)
4. `/operator`에서 최신 상태를 새로고침하고 **검토 가능** 초안의 문구를 읽고 편집한다. **답글 게시**로 한 건을 보내거나, 확인한 답글을 하나씩 선택한 뒤 **선택한 답글 게시**로 모아서 보낸다. 게시 버튼은 해당 플랫폼의 `IG_ALLOW_PUBLISH` 또는 `X_ALLOW_PUBLISH`가 `true`일 때만 열리며, 결과가 불명확한 건은 원글 확인이 필요하다.

예약 실행은 `codex exec`를 통해 로컬 ChatGPT 인증을 사용해 초안까지만 저장하며, SNS 자격증명은 Codex에 전달하지 않는다. 예약 모드의 운영자 미리보기와 재생성도 같은 Codex를 사용한다. Codex 초안 모드의 웹 검색은 꺼져 있다. 예약 간격이 `0`이면 기존처럼 키 없이 예시를 시연하거나, `OPENAI_API_KEY`와 `OPENAI_MODEL`을 설정해 운영자가 요청한 초안에서 OpenAI API와 선택적 웹 검색을 사용할 수 있다. [Codex 비대화형 실행](https://learn.chatgpt.com/docs/non-interactive-mode) · [OpenAI API 웹 검색](https://developers.openai.com/api/docs/guides/tools-web-search)

실계정 연결과 제출에 필요한 입력값은 [인스타그램·X 등록 안내](registration.md)에 있다. `npm test`는 가짜 Codex 실행 파일과 모의 SNS 응답으로 수집·검토 흐름을 시험한다.
