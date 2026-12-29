# You know what?

You know what? is a personal comedy bot for X and Instagram. Give it a peculiar question or a ridiculous claim in a mention, and it drafts a playful reply. The operator can edit drafts and publish them one at a time or select several to publish together.

The app uses Node.js and SQLite. It polls X for mentions and processes Instagram notifications received through a webhook. Replies can use the Claude Agent SDK with OpenAI or OpenRouter, or use preset text.

## Run locally

Use Node.js 24 or later. The SDK bundles a CLI for macOS and Linux. If you choose OpenAI for drafting, also install Python 3.12 and the bridge dependencies.

```sh
npm ci
python3.12 -m venv .venv
.venv/bin/python -m pip install -r model_bridge/requirements.txt
```

Copy `.env.example` to `.env` if needed. Choose a [reply mode](#reply-and-search-providers) and add its credentials. `LITELLM_PYTHON` can point to an absolute Python executable path if you installed the bridge dependencies outside `.venv`.

Run `npm start` and open `http://localhost:8788/operator`. The built-in examples are available with an empty API key. The home page, privacy policy, and data deletion instructions are available without connecting any accounts.

| Path | Purpose |
| --- | --- |
| `/` | Public landing page |
| `/sources` | Public references for published Instagram replies, searchable by reply code |
| `/privacy` | Privacy policy |
| `/terms` | Terms of use |
| `/data-deletion` | Data deletion instructions |
| `/operator` | Filtered review inbox, reply previews, settings, API usage, and account controls |
| `/webhooks/instagram` | Meta webhook verification and Instagram mention notifications |
| `/auth/x/callback` | X OAuth 2.0 PKCE callback |
| `/healthz` | Health check |

## Test X on a Mac

Choose a regular X account to handle public mentions and replies. The operator screen authorizes that account through OAuth 2.0. A Chat bot created under an app in the Developer Console uses its own bot token. Its documented scopes omit `tweet.write`, which the public reply endpoint requires. [X Chat bots](https://docs.x.com/xchat/bots) · [Create a Post](https://docs.x.com/x-api/posts/create-post)

Use `X_CHAT_BOT_USER_ID` for the app-issued Chat bot's numeric ID and `X_BOT_USER_ID` for the regular account's numeric ID. Older DM-only configurations still use `X_BOT_USER_ID` as the Chat bot ID when the Chat-specific setting is empty.

In the X Developer Console, open **User authentication settings** for the app and use these values for a test on the same Mac as your browser.

| Console field | Value |
| --- | --- |
| App permissions | `Read and write` |
| Type of App | `Web App, Automated App or Bot` |
| Callback URI / Redirect URL | `http://127.0.0.1:8788/auth/x/callback` |
| Website URL | `https://github.com/dkqp/YouKnowWhat` |

Copy `.env.example` to `.env` if you do not already have one. Set `PUBLIC_ORIGIN=http://127.0.0.1:8788` so the generated callback matches the console entry. In the app's **Keys and Tokens** section, find the **OAuth 2.0 Client ID** and **Client Secret**. Paste them into `X_CLIENT_ID` and `X_CLIENT_SECRET` in your local `.env`. Set `X_BOT_USER_ID` to the numeric user ID of the regular X account you selected and generate `TOKEN_ENCRYPTION_KEY` using the command in `.env.example`. Check the API credit balance in the console. Scheduled reads can consume credits even with publishing disabled. [X app settings](https://docs.x.com/fundamentals/developer-apps) · [User ID lookup](https://docs.x.com/x-api/users/get-user-by-username) · [X API pricing](https://docs.x.com/x-api/getting-started/pricing)

1. Configure a reply mode as described below. For a draft-only test, leave publishing off in the X connection. To collect periodically, open **계정 및 수집 → X** (Accounts and collection → X), choose scheduled collection, set the interval, and save. You can verify replies first with **미리보기** (Reply preview).
2. Run `npm start`, then open `http://127.0.0.1:8788/operator`. Select **X 연결** (Connect X) and authorize the bot account. Select **X 멘션 가져오기** (Fetch X mentions) once to establish the starting point for new mentions.
3. From a different public test account, create a new post that starts with the bot's `@handle`. Select **지금 수집하고 초안 만들기** (Collect and draft now) in the operator screen. The draft is ready to review when it shows **검토 가능** (Ready for review).

For X, the app calls `GET /2/users/{id}/mentions` at each scheduled interval. X event subscriptions, webhooks, and streaming rules can stay empty. [X Mentions API](https://docs.x.com/x-api/users/get-mentions)

## Collect, review, and publish

Open **계정 및 수집** (Accounts and collection) and select **Instagram**, **X**, or **X DM** to edit that connection. X and X DM each support on-demand collection, scheduled drafting, and an automatic reply mode. X can apply the same selective search rules as Instagram. X DM reads only the configured test conversation and drafts one matching DM per run. Enable `X_CHAT_ALLOW_OPERATOR_SEND=true` to let the operator change the DM reply setting, initially off. `X_CHAT_ALLOW_SEND=true` defaults to on until the operator changes it.

Automatic public replies on X require a connected account, public posting enabled, and an explicit server setting for the operating basis. Use `X_AUTO_REPLY_APPROVED=true` when X gave written approval. An operator choosing to rely on the [X Developer Guidelines](https://docs.x.com/developer-guidelines) can set `X_AUTO_REPLY_POLICY=developer-guidelines`; the app will report the selected basis and the written approval status separately. The [X Automation Rules](https://help.x.com/en/rules-and-policies/x-automation) still state a prior written approval requirement. Automatic X DM replies use their own `X_CHAT_AUTO_REPLY_APPROVED` setting and require sending enabled for the designated test conversation. The scheduler replies once to an eligible mention or test DM created after the mode was enabled, and keeps drafts containing URLs for review. Public calls start with the bot's @handle, whether they are top-level posts or replies. To stop automatic replies, users can send `@youknowwhatbot STOP` publicly or `YouKnowWhat 테스트: STOP` in the configured test DM.

The scheduler runs while the app process is active. Existing `MENTION_INTERVAL_MINUTES` schedules remain in use until a connection's own schedule is saved. `DRAFTS_PER_RUN` caps the number of public drafts per run and defaults to five. Existing `.env` files can still use `CODEX_DRAFTS_PER_RUN`. When the selected model provider has no key, collection queues mentions for review. Failed public drafts become eligible for retry after 30 minutes. An operator can retry sooner from `/operator`.

Instagram notifications are queued through the public HTTPS webhook. On its next run, the app fetches the original caption or comment and drafts a reply. The [registration guide in Korean](registration.md) covers Instagram Unified Login and webhook setup for a test account.

To publish reviewed drafts, open **공개 게시 허용** (Allow public publishing) in the Instagram or X connection. The switches are independent and saved in SQLite. Set `IG_ALLOW_OPERATOR_PUBLISH=true` or `X_ALLOW_OPERATOR_PUBLISH=true` to give the operator access to the corresponding switch, with an initial state of off. Existing `IG_ALLOW_PUBLISH=true` and `X_ALLOW_PUBLISH=true` installations still default to on until changed in the operator screen. Enable X only after confirming the required approval and account access. If a publish attempt leaves the result uncertain, check the original post before taking further action. [X automation rules](https://help.x.com/en/rules-and-policies/x-automation)

Instagram automatic replies default to off. With `IG_ALLOW_PUBLISH=true`, `IG_AUTO_PUBLISH=true`, scheduled collection enabled, and the Instagram public publishing switch on, the app can send a generated reply in the same run to a comment mention received after the current process started. The UI publishing switch alone enables manual publishing. Caption mentions and drafts outside that window stay available for review. An uncertain send is marked for review and the scheduler does not send that item again.

In the **Instagram** connection, the operator can save a separate schedule, choose draft-only or automatic posting, and enable selective web search. The bot agrees cheekily with obvious statements and gives ordinary factual questions a dry, playful response. Automatic search is reserved for defending an improbable claim or a premise already embedded in an odd question, when real evidence can support a surprising angle. Automatic posting requires the Instagram public publishing switch and is limited to comment mentions received after that mode was enabled. Drafts already awaiting review stay in the inbox. Instagram replies with saved sources and source sharing enabled receive a short code. Add the public `/sources` URL to the bot's Instagram profile so readers can look up that reply's references. The operator can override source sharing for a reviewed draft.

To test a single saved Instagram comment, set `IG_AUTO_PUBLISH_TEST_COMMENT_ID` to its numeric comment ID. Keep `IG_ALLOW_PUBLISH` and `IG_AUTO_PUBLISH` off. In the authenticated operator API, send an empty JSON object to `POST /ops/inbox/<item-id>/auto-publish-test`. The route sends only the saved draft for the configured comment, and the test setting suppresses scheduled automatic posting. Remove the test setting after verification.

## Reply and search providers

Open **답글 설정** (Reply settings) at `/operator#settings` to change the reply mode, model, fixed message, search provider or manual search default. Changes are saved in SQLite and apply to new drafts immediately. **서버 기본값 복원** (Restore server defaults) removes the overrides and uses `.env` again. Store API keys in the server environment. Publishing and scheduling use the server settings above.

| Mode | Drafts | Default web search |
| --- | --- | --- |
| `openai` (default) | Claude Agent SDK through the local LiteLLM bridge. Set `OPENAI_API_KEY` and optionally `OPENAI_MODEL` (defaults to `gpt-6-luna`). | OpenAI Responses API web search |
| `openrouter` | Claude Agent SDK through OpenRouter's Anthropic-compatible endpoint. Set `OPENROUTER_API_KEY` and optionally `OPENROUTER_MODEL` (defaults to `~deepseek/deepseek-flash-latest`). | Tavily basic search, up to five results |
| `mechanical` | Preset replies. Set `REPLY_FIXED_TEXT` (up to 135 characters) to apply one message to every input. With it blank, the app uses its saved examples or a short preset based on the input's script. | Off |

The app uses the selected model provider by default. Enable the credit fallback in reply settings or set `REPLY_QUOTA_FALLBACK=true` to switch to the other configured model when credits are exhausted. If that model is unavailable, the bot uses the preset without attaching sources. A search quota error can use the other configured search provider or continue without search. The operator view reports the last fallback. Model drafting runs with SDK tools and session persistence disabled. [Claude Agent SDK options](https://code.claude.com/docs/en/agent-sdk/typescript) · [LiteLLM Messages](https://docs.litellm.ai/docs/anthropic_unified) · [OpenRouter errors](https://openrouter.ai/docs/api_reference/errors-and-debugging)

Use **월 사용 한도** (Monthly spend limits) in reply settings to set an application budget for each provider. Both default to $10. The budgets cover all connections and previews, and the OpenAI budget includes its web searches. Set a provider to $0 to pause its calls. SQLite keeps monthly usage across restarts and setting changes. Each new month begins at midnight Korea Standard Time. The app starts collecting its own usage when this feature is installed.

The app reserves estimated costs before it sends a request, including when several drafts run concurrently. It updates the amount from the response when available and retains the estimate when a billed result cannot be determined. OpenAI costs use reported usage and public model and tool rates. OpenRouter provides the cost in its response. Estimates can differ from the final provider charge. The app uses the same fallback for its budget and a provider's credit or spend-limit error. [OpenAI pricing](https://developers.openai.com/api/docs/pricing) · [OpenRouter usage accounting](https://openrouter.ai/docs/cookbook/administration/usage-accounting)

Previews start with the Instagram automation search setting and apply the same evidence check when search is enabled. An operator can explicitly request search for a manual draft in the review inbox. Both flows display the saved sources when research returns them. Set `WEB_SEARCH_PROVIDER` to `openai`, `tavily`, or `none` to override the default. For Tavily, set `TAVILY_API_KEY` or mount a secret file and point `TAVILY_API_KEY_FILE` to it. The combined environment schedule and X Chat tests skip search. Mechanical mode makes no model or search requests. [OpenAI web search](https://developers.openai.com/api/docs/guides/tools-web-search) · [Tavily Search API](https://docs.tavily.com/documentation/api-reference/endpoint/search)

Platform delivery has a separate limit. If X reports insufficient API credits or a platform explicitly throttles a write, the draft remains available in the review inbox with the reason for the hold. Scheduled requests back off. After restoring credits or the request allowance, the operator can retry a held draft. A send with an uncertain result still requires checking the original conversation. The application does not recharge billing accounts. [X API credits](https://docs.x.com/x-api/getting-started/pricing) · [Meta Graph API request limits](https://developers.facebook.com/docs/graph-api/overview/rate-limiting)

## Hosting and tests

The HTTP server binds to loopback by default. For an external environment, set `PUBLIC_ORIGIN` to the public HTTPS origin, configure the reverse proxy, and set a contact email and operator password. The operator username is `operator`. Keep `.env` and the SQLite data directory off source control. X connection tokens are encrypted with `TOKEN_ENCRYPTION_KEY`. If you move the existing database to another host, keep its matching key or reconnect X on the new host.

If the operator is behind a separate private ingress, set `PUBLIC_SITE_ORIGIN` to the public HTTPS origin used by the **공개 페이지** (Public site) link. Use `publicIngress` from `src/public-ingress.mjs` for the separate public listener. Its optional operator routes require the app's public administrator session. An owner-authenticated private listener can pass the trusted `tailnet` surface to enable initial-password retrieval. That surface must come from the server-side listener and verified owner identity.

### Administrator and API usage

Enable `PUBLIC_ADMIN_ENABLED=true` on the public HTTPS instance and run `node --env-file-if-exists=.env scripts/create-admin.mjs admin` as the application owner. The command prints a status only. Read the initial password from the owner-only `ADMIN_DB_PATH.initial` file (by default `data/admin.sqlite.initial`) or retrieve it once in **관리자 계정** on the owner-authenticated private console. Protect and back up `ADMIN_DB_PATH` separately from the inbox database. Use `/admin/login` to sign in and **관리자 계정** to change the username or password. Existing sessions expire after a credential change. When X OAuth is configured with a separate private origin, the public operator sends the operator to that private origin for reconnection.

**API 사용량** shows requests, reported tokens and metered costs grouped by connection, account, provider, model and task. The period follows Korea Standard Time. This dashboard measures the model and web search requests made by this deployment. Shared-key activity from other apps and social-platform charges are outside its ledger. Tavily search calls show without pricing. Costs already tracked by the monthly budget before connection breakdown are shown as a separate amount.

Run `npm test` to check draft validation, collection, search, and review using mocked platform and model responses.
