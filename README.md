# You know what?

You know what? is a personal comedy bot for X and Instagram. Give it a peculiar question or a ridiculous claim in a mention, and it drafts a playful reply. The operator can edit drafts and publish them one at a time or select several to publish together.

The app runs as a single Node.js process with SQLite. It periodically polls X for mentions and processes Instagram notifications received through a webhook. A local Codex CLI signed in with ChatGPT can draft replies for both platforms.

## Run locally

Use Node.js 24 or later. The app has no npm dependencies.

```sh
npm start
```

With the default settings, open `http://localhost:8788` to try four sample replies. Open `/operator` to preview answers about a koala's drinking habits, an octopus quitting its job, cats being landlords, and a simple statement. The home page, privacy policy, and data deletion instructions are available without connecting any accounts.

| Path | Purpose |
| --- | --- |
| `/` | App description and examples |
| `/privacy` | Privacy policy |
| `/data-deletion` | Data deletion instructions |
| `/operator` | Account setup, collection status, draft review, and publishing |
| `/webhooks/instagram` | Meta webhook verification and Instagram mention notifications |
| `/auth/x/callback` | X OAuth 2.0 PKCE callback |
| `/healthz` | Health check |

## Test X on a Mac

In the X Developer Console, open **User authentication settings** for the app and use these values for a test on the same Mac as your browser.

| Console field | Value |
| --- | --- |
| App permissions | `Read and write` |
| Type of App | `Web App, Automated App or Bot` |
| Callback URI / Redirect URL | `http://127.0.0.1:8788/auth/x/callback` |
| Website URL | `https://github.com/dkqp/YouKnowWhat` |

Copy `.env.example` to `.env` if you do not already have one. Set `PUBLIC_ORIGIN=http://127.0.0.1:8788` so the generated callback matches the console entry. In the app's **Keys and Tokens** section, find the **OAuth 2.0 Client ID** and **Client Secret**. Paste them into `X_CLIENT_ID` and `X_CLIENT_SECRET` in your local `.env`. Set `X_BOT_USER_ID` to the bot account's numeric user ID and generate `TOKEN_ENCRYPTION_KEY` using the command in `.env.example`. Check the API credit balance in the console. Scheduled reads can consume credits even with publishing disabled. [X app settings](https://docs.x.com/fundamentals/developer-apps) · [User ID lookup](https://docs.x.com/x-api/users/get-user-by-username) · [X API pricing](https://docs.x.com/x-api/getting-started/pricing)

1. Confirm `codex login status` reports a ChatGPT sign-in. Set `CODEX_BIN` to the absolute executable path if Codex is unavailable on the app's `PATH`. Keep `X_ALLOW_PUBLISH=false` and `IG_ALLOW_PUBLISH=false` for a draft-only test. Set `MENTION_INTERVAL_MINUTES=15` to enable Codex drafting and periodic collection. [Codex authentication](https://learn.chatgpt.com/docs/auth)
2. Run `npm start`, then open `http://127.0.0.1:8788/operator`. Select **X 연결** (Connect X) and authorize the bot account. Select **X 멘션 가져오기** (Fetch X mentions) once to establish the starting point for new mentions.
3. From a different public test account, create a new post that starts with the bot's `@handle`. Select **지금 수집하고 초안 만들기** (Collect and draft now) in the operator screen. The draft is ready to review when it shows **검토 가능** (Ready for review).

For X, the app calls `GET /2/users/{id}/mentions` at each scheduled interval. X event subscriptions, webhooks, and streaming rules can stay empty. [X Mentions API](https://docs.x.com/x-api/users/get-mentions)

## Collect, review, and publish

The scheduler runs while the app process is active. Set `MENTION_INTERVAL_MINUTES=0` to disable it. `CODEX_DRAFTS_PER_RUN` caps the number of drafts per run and defaults to five. Failed drafts become eligible for retry after 30 minutes. An operator can retry sooner from `/operator`.

Instagram notifications are queued through the public HTTPS webhook. On its next run, the app fetches the original caption or comment and drafts a reply. The [registration guide in Korean](registration.md) includes Instagram's Facebook Login and webhook setup.

Scheduled drafts use `codex exec` and the local ChatGPT sign-in. The same mode powers operator previews and regeneration. The Codex subprocess receives the text to draft from. It has web search disabled and does not inherit social account credentials. With the schedule disabled, the operator can use built-in examples or configure `OPENAI_API_KEY` and `OPENAI_MODEL` for on-demand Responses API drafts with optional web search. [Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode) · [Responses API web search](https://developers.openai.com/api/docs/guides/tools-web-search)

To publish later, use the operator screen to review and edit each draft. Use the individual publish button or select reviewed drafts and send them together. The buttons require `IG_ALLOW_PUBLISH=true` or `X_ALLOW_PUBLISH=true` for the respective platform. If a publish attempt leaves the result uncertain, check the original post before taking further action.

## Hosting and tests

The HTTP server binds to loopback by default. For an external environment, set `PUBLIC_ORIGIN` to the public HTTPS origin, configure the reverse proxy, and set a contact email and operator password. The operator username is `operator`. Keep `.env` and the SQLite data directory off source control. X connection tokens are encrypted with `TOKEN_ENCRYPTION_KEY`. If you move the existing database to another host, keep its matching key or reconnect X on the new host.

Run `npm test` to check the collection and review flow with a fake Codex executable and mocked platform responses.
