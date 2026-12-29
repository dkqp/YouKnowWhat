# 인스타그램·X 등록과 연결 시험

인스타그램과 X 앱 연결 절차다. 예약 수집과 검토 방식은 [README](README.md)에 있다.

## 콘솔에 입력할 값

| 항목 | 값 |
|---|---|
| 앱 이름 | You know what? |
| 앱 아이콘 | [1024×1024 PNG](assets/app-icon.png) |
| Website | `https://<운영 도메인>/` |
| Privacy Policy | `https://<운영 도메인>/privacy` |
| Terms of Service URL | `https://<운영 도메인>/terms` |
| Data Deletion Instructions URL | `https://<운영 도메인>/data-deletion` |
| Instagram webhook callback | `https://<운영 도메인>/webhooks/instagram` |
| Instagram verify token | `.env`의 `META_VERIFY_TOKEN` 값 |
| X OAuth redirect URI | `https://<운영 도메인>/auth/x/callback` |
| 운영 연락처 | `.env`의 `CONTACT_EMAIL`과 동일하게 지정 |

개발자 콘솔 용도 설명 초안.

> You know what? is a comedy reply app managed by a single operator. People can summon the bot by writing @bot_handle followed by a question or statement. A scheduled job collects mentions and prepares playful drafts. The operator reviews and can edit each draft, then submits it once as a reply to the original post or comment. The public site describes the service and how to request deletion.

실제 HTTPS 주소를 배정한 뒤 표의 예시를 치환한다. 개인정보 페이지의 데이터 처리 내용과 연락처는 실제 운영 설정과 맞춰 검토한다. 삭제 안내 URL은 안내 방식으로 선택한다. Meta가 이 앱 설정에서 서명된 삭제 콜백을 별도로 요구하는지는 실제 콘솔에서 확인한다.

## Instagram 연결

Facebook 페이지 없이 **Instagram API with Unified Login**으로 연결할 수 있다. Meta 앱을 소유할 비즈니스 포트폴리오와 Instagram Creator 또는 Business 계정이 필요하다. 일반 Instagram 계정은 **계정 유형 및 도구 → 프로페셔널 계정으로 전환**에서 전환한다. [Unified Login 개요](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login) · [Meta 계정 전환 안내](https://business-auth.facebook.com/business/learn/lessons/setting-up-instagram-business-account)

1. [Meta 앱 대시보드](https://developers.facebook.com/apps/)에서 비즈니스 포트폴리오 소유 앱을 만들거나 연다. **Use cases → Manage messaging & content on Instagram → Customize → API setup with Unified login**으로 들어간다. [Unified Login 설정](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started)
2. **Configure your app → Create new configuration → Edit permissions**에서 `instagram_basic`과 `instagram_manage_comments`를 확인한다. Meta 기본 구성에서 `instagram_manage_messages`는 필수다. 선택 항목인 광고 권한과 `instagram_content_publish`는 이번 시험에서 해제한다. **Use this configuration**을 눌러 Configuration ID가 표시되는지 확인한다. [구성 만들기](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started#configuration) · [권한 목록](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/permissions)
3. 구성 저장 후 개발 모드에서 **Generate access tokens → Add account**로 봇 계정을 Instagram Tester로 초대한다. 그 계정으로 Instagram 웹의 **Settings → Website permissions → Apps and websites → Tester Invites**에서 수락한 뒤 콘솔에서 **Generate token**을 누른다. 대시보드에서 테스트 토큰을 발급하는 동안 이 단계가 활성화되어 있다면 Redirect URL은 비워 둔다. 자체 로그인 버튼을 연결할 때는 Meta의 HTTPS 리디렉션 절차를 따른다. 테스트 토큰을 로컬 `.env`의 `IG_ACCESS_TOKEN`에, Meta 앱의 App Secret을 `META_APP_SECRET`에 설정한다. 토큰으로 `GET /me/assigned_instagram_accounts?fields=id,username`을 조회해 봇의 숫자 계정 ID를 `IG_ACCOUNT_ID`에 설정하고, `IG_HANDLE`에는 `@`를 뺀 핸들을 사용한다. [테스트 토큰과 계정 ID](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started)
4. **Configure webhooks**에서 공개 HTTPS callback과 로컬 `META_VERIFY_TOKEN`을 입력해 검증하고 `mentions`를 선택한다. 계정도 구독해야 한다. Unified Login에서는 해당 토큰으로 `graph.facebook.com`의 `POST /{instagram-account-id}/subscribed_apps`에 `subscribed_fields=mentions`를 보낸다. [웹훅 설치](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup) · [웹훅 필드](https://developers.facebook.com/documentation/instagram-platform/webhooks/fields)
5. `IG_ALLOW_PUBLISH=false`로 실행하고, 앱 역할이 있는 별도 공개 테스트 계정으로 다른 사람의 공개 게시물에 `@봇핸들 코알라가 왜 술을 잘 마실까?`로 시작하는 댓글을 단다. `/operator`에서 **지금 수집하고 초안 만들기**를 눌러 실제 원문과 초안을 확인한다. 댓글 멘션의 답글은 원댓글 아래에 달린다. 별도 게시 시험은 플래그를 켜고 운영 화면에서 초안을 승인할 때 진행한다. [멘션 수신과 답글](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-facebook-login/mentions)

콘솔 샘플 알림과 실제 멘션은 별도로 시험한다. 앱 역할과 권한 수준에 따라 실제 알림이 제한될 수 있다. 공개 운영 전 필요한 권한과 심사 범위를 앱 대시보드에서 확인한다. [웹훅 시험](https://developers.facebook.com/documentation/instagram-platform/webhooks/setup) · [Meta App Review](https://developers.facebook.com/documentation/instagram-platform/app-review)

## X 연결

1. [X Developer Console](https://console.x.com)에서 앱을 생성하고 본인 봇 계정으로 사용할 서버 앱을 등록한다. OAuth 2.0 설정에서 callback을 넣고, Client ID·Secret 및 봇의 숫자 사용자 ID를 환경값에 설정한다. `.env.example`의 방법으로 만든 토큰 암호화 키도 넣는다. OAuth 요청 범위는 `tweet.read`, `users.read`, `tweet.write`, `offline.access`다. [X 앱 설정](https://docs.x.com/fundamentals/developer-apps) · [OAuth 2.0 PKCE](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code)
2. 공개 답글에 사용할 일반 X 계정을 정하고 그 계정의 숫자 ID를 `X_BOT_USER_ID`에 넣는다. `/operator`에서 **X 연결**을 누르고 그 계정으로 승인한다. OAuth 콜백이 `/2/users/me`로 승인 계정을 확인한다. Developer Console의 앱 아래에서 발급하는 X Chat 봇은 전용 토큰으로 동작하며, 문서상 공개 답글에 필요한 `tweet.write` 권한을 발급하지 않는다. [자동화 계정 라벨](https://help.x.com/en/using-x/automated-account-labels) · [X Chat 봇](https://docs.x.com/xchat/bots) · [게시 권한](https://docs.x.com/x-api/posts/create-post)
3. **X 멘션 가져오기**를 처음 누르면 기준을 설정한다. 그 뒤 테스트 계정으로 `@봇핸들 문어는 왜 퇴사를 못 할까?`를 새로 작성하고 다시 가져온다. 이 시제품은 공개 프로필 작성자의 직접 호출만 담는다. 초안 검토 후 게시 시험에서는 `X_ALLOW_PUBLISH=true`를 설정하고 원글 아래에 게시한다. 초기 답글은 링크 없이 시험한다. [멘션 조회](https://docs.x.com/x-api/users/get-mentions) · [호출에 대한 답글](https://docs.x.com/x-api/posts/manage-tweets/introduction)
4. API 사용 전 콘솔에서 크레딧과 지출 상한을 확인한다. [X 요금](https://docs.x.com/x-api/getting-started/pricing)

공개 AI 답글의 사전 서면 승인은 [영문 신청 초안](x-ai-reply-approval.md)을 사용한다. X의 서면 답변을 확인하기 전에는 공개 게시를 비활성화한다. [X 자동화 규칙](https://help.x.com/en/rules-and-policies/x-automation)

## X Chat 멤버 테스트

`.env`에 X Chat 봇의 숫자 ID `X_CHAT_BOT_USER_ID`, 앱에서 발급한 `X_CHAT_BOT_TOKEN`, 해당 봇의 기존 암호화 백업용 `X_CHAT_BOT_PIN`, 참여자 한 명의 숫자 ID `X_CHAT_TEST_USER_ID`를 설정한다. 공개 답글용 일반 계정의 숫자 ID는 `X_BOT_USER_ID`에 둔다. PIN과 토큰은 로컬 설정에 보관한다. 이미 등록된 봇 키는 Chat XDK의 기존 키 복구 기능으로 연다. [X Chat 봇](https://docs.x.com/xchat/bots) · [Chat XDK](https://docs.x.com/xchat/chat-xdk/overview)

지정한 참여자가 봇에게 1:1 DM으로 `YouKnowWhat 테스트: 코알라가 왜 술을 잘 마실까?`를 보낸다. `/operator`에서 **X 테스트 DM 가져오기**를 누르면 해당 참여자가 보낸 테스트 문구만 검토함에 들어온다. `OPENAI_API_KEY`가 설정된 경우 한 건의 초안도 만든다. 발송까지 시험하려면 `X_CHAT_ALLOW_SEND=true`로 실행한다. 운영 화면의 **DM 답장 보내기**를 누르면 봇이 원본 메시지에 암호화된 답장을 보낸다. 이 설정은 X 공개 답글 및 Instagram 게시 설정과 별개다. [X Chat 메시지 발송](https://docs.x.com/x-api/chat/send-chat-message)

검증 순서는 `멘션 → 앱의 수신 목록 → 원문과 초안 → 운영자 승인 → SNS의 실제 답글 ID 확인`이다. X는 최초 조회 이후 새 멘션을 사용한다. Instagram에서 콘솔의 샘플 알림은 웹훅 연결 확인에 쓰고, 원문 읽기와 답글은 실제 공개 테스트 글로 확인한다.

공개 URL, 콘솔 앱 ID, 계정 권한, 실제 로그인을 사용한 왕복 검증은 로컬 제작 이후 연결 단계에서 진행한다. 심사에 제출할 녹화는 실제 계정의 시험 결과를 사용한다.

로컬 검증에서 데스크톱과 모바일 예시, 운영자 미리보기, 개인정보·삭제 안내 페이지를 확인했다. 플랫폼 응답을 모의로 연결해 Instagram 서명 검증·댓글/캡션 수신·중복 게시 방지, X OAuth 상태 검증·멘션 조회·게시 오류 시 재전송 방지를 확인했다. 실계정 API의 검증 기록과 구분한다.
