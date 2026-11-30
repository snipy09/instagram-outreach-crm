<div align="center">
  <img src="https://upload.wikimedia.org/wikipedia/commons/e/e7/Instagram_logo_2016.svg" width="75" alt="Instagram Automation Logo" />
  <h1>Instagram AutoPilot</h1>
  <p><b>Smart, stealth, AI-powered Instagram automation and lead pipeline engine with a clean web control center.</b></p>

  <p>
    <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.0-blue.svg" alt="TypeScript" /></a>
    <a href="https://playwright.dev/"><img src="https://img.shields.io/badge/Playwright-Stealth-green.svg" alt="Playwright" /></a>
    <a href="https://sqlite.org/"><img src="https://img.shields.io/badge/SQLite-WAL_Mode-003B57.svg" alt="SQLite WAL" /></a>
    <a href="https://expressjs.com/"><img src="https://img.shields.io/badge/UI-Express_%2B_Tailwind-black.svg" alt="Web UI" /></a>
    <img src="https://img.shields.io/badge/Tests-158+_Passed-brightgreen.svg" alt="Tests" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-gray.svg" alt="License" /></a>
  </p>
</div>

---

## ⚡ Quickstart (Everything via Web UI)

You can manage accounts, log in, configure AI, monitor live logs, and track leads directly from a clean web dashboard:

```bash
# 1. Clone & install
git clone https://github.com/snipy09/instagram-automation.git
cd instagram-automation
npm install
npx playwright install chromium

# 2. Setup environment & build
cp .env.example .env
npm run build

# 3. Launch Dashboard & Control Center
npm run dashboard
```

Open **`http://localhost:3456`** in your browser.

---

## ✨ Features at a Glance

- **🖥️ Complete Web UI**: Manage accounts, log in via session cookies or credentials, inspect real-time logs, and view your lead pipeline without touching the terminal.
- **🤖 Direct AI Integration & Live Studio**: Plug-and-play with OpenAI, Gemini, OpenRouter, OpenClaw, or local Ollama. Test comment generation and intent classification live in the UI.
- **🛡️ Biometric Stealth & Anti-Ban**:
  - Natural **cubic Bézier cursor curves** modeled after Fitts's Law with micro hand-tremor jitter.
  - AudioContext frequency perturbation & Canvas 2D LSB pixel jitter.
  - Quarantined browser contexts with dedicated residential proxy support.
  - Progressive **14-day account warmup schedule**.
  - Circadian sleep windows (default: 11 PM to 8 AM).
- **🔑 Autonomous 2FA & Easy Login**:
  - **Session Cookie Import**: Paste your `sessionid` for instant zero-friction login (ideal for VPS/headless).
  - **Headless Credential Login**: Automatic RFC 6238 TOTP challenge resolution.
  - **Visual Browser Login**: One-click launch for desktop environments.
- **🎯 Growth & Prospecting**:
  - **Competitor Siphoning**: Automatically extract and filter engaged commenters from competitor profiles.
  - **Smart Story Viewer**: Organic story watch times (3–6s) with optional like reactions and daily deduplication.
- **📊 Inbound Lead CRM (Kanban)**:
  - 5-stage pipeline (`NEW` $\rightarrow$ `CONTACTED` $\rightarrow$ `QUALIFIED` $\rightarrow$ `CALL_BOOKED` $\rightarrow$ `CLOSED`).
  - Automatic extraction of prospect budget and intent from incoming DMs.
  - Multi-channel instant webhook alerts (Discord, Telegram, Slack).
- **⚡ Multi-Process Clustering**:
  - Isolated worker processes via `child_process.fork()` with a 512MB RAM ceiling per account.
  - Automatic crash recovery with exponential backoff.
- **🧹 SQLite WAL Database**:
  - Atomic quota ledger guaranteeing accounts never exceed safety limits.
  - Automated 14-day log pruning and WAL truncation to reclaim disk space.

---

## 🖥️ Web Control Center

Navigate between the dedicated tabs at `http://localhost:3456`:

| Tab | What It Does |
|---|---|
| **👥 Accounts & Auth** | Add/edit accounts, view real-time daily quota bars, start/stop background workers, and log in via cookies or credentials. |
| **🤖 AI Studio** | Change AI providers (OpenAI, Gemini, Ollama, etc.) on the fly, customize persona tone instructions, and run live interactive tests. |
| **🎯 Lead CRM** | Interactive 5-stage Kanban board. Update prospect stages with a single click, view extracted deal budgets, and add manual leads. |
| **⚡ Action Queue** | Monitor enqueued tasks (`STORY_VIEW`, `COMPETITOR_SIPHON`, `HASHTAG_ENGAGE`, `POST_ENGAGE`) and enqueue custom jobs. |
| **📜 Live Logs** | Filtered real-time log terminal by account and log level (`INFO`, `WARN`, `ERROR`, `SUCCESS`) with live search. |
| **🛠️ Maintenance** | 1-click database maintenance, 14-day log pruning, SQLite WAL truncation, and safety profile inspector. |

---

## 🔑 How to Log In (3 Simple Methods)

### Method 1: Session Cookie / ID (Recommended for Cloud VPS)
1. In the Web UI, click the **Log In** button on your account card.
2. Under the **Session Cookie** tab, paste your Instagram `sessionid` cookie value (or a JSON array of cookies).
3. Click **Authenticate via Session Cookies** — your account is immediately verified and saved.

### Method 2: Headless Credential Login (+ Auto-2FA)
1. Select the **Credentials** tab in the login modal.
2. Enter your Instagram username and password.
3. If you configured a 2FA TOTP secret, the system automatically derives the 6-digit OTP code and submits the challenge.

### Method 3: Visual Browser Login (Local Desktop)
1. Select the **Visual Browser** tab.
2. Click **Open Browser Window** — a visible Chromium browser opens.
3. Log into Instagram and close the window when your feed appears.

---

## 🤖 Direct AI Integration & Studio

The engine connects to any OpenAI-compatible endpoint or LLM provider:

```env
AI_PROVIDER=openai             # openai, gemini, openrouter, openclaw, ollama, none
AI_API_KEY=your_api_key_here
AI_MODEL_NAME=gpt-4o-mini      # or gemini-2.0-flash, llama3.1, etc.
AI_TONE_INSTRUCTION=Act as a friendly creator. Keep comments short (1-2 sentences), specific, genuine.
```

You can also update AI settings and test prompts directly inside the **AI Studio** tab in the Web UI:
- **Comment Generator**: Generates humanized comments tailored to the specific post caption.
- **DM Classifier**: Evaluates intent (`HOT_LEAD`, `WARM_LEAD`, `QUESTION`, `SPAM`, `ABUSE`).
- **DM Reply**: Drafts context-grounded responses without repeating previous answers.

---

## 🛡️ Anti-Ban Safety Profiles

Quotas are enforced atomically in SQLite:

| Profile | Daily Likes | Daily Comments | Daily DMs | Cooldown Jitter |
|---|---|---|---|---|
| `safe` | 30 | 10 | 15 | 45 – 120 sec |
| `balanced` | 70 | 25 | 30 | 30 – 90 sec |
| `active` | 150 | 50 | 60 | 15 – 45 sec |

*New accounts with `--warmup` enabled follow an automated progressive ramp: Phase 1 (Days 1–3: 5 likes), Phase 2 (Days 4–7: 15 likes), Phase 3 (Days 8–14: 30 likes), graduating to full limits on Day 15.*

---

## 💻 Optional CLI Commands

While everything can be done through the Web UI, an operator CLI is available:

```bash
# Register account with warmup & proxy
npm run account -- add --id acct_01 --username your_brand --profile safe \
  --proxy "http://user:pass@proxy.com:8080" --warmup

# Set business context for grounded AI replies
npm run account -- set --id acct_01 \
  --context "B2B SaaS outbound marketing agency" \
  --hashtags "saas,startups,b2b"

# List and audit accounts
npm run account -- list
npm run account -- show --id acct_01
```

---

## 🌐 REST API Reference

The dashboard includes a JSON REST API for custom automations:

| Endpoint | Method | Description |
|---|---|---|
| `/api/status` | `GET` | Fleet aggregate metrics & daemon status |
| `/api/accounts` | `GET`, `POST` | List accounts or register a new account |
| `/api/accounts/:id` | `GET`, `PATCH`, `DELETE` | Inspect, update, or remove an account |
| `/api/accounts/:id/start` | `POST` | Start background worker for account |
| `/api/accounts/:id/stop` | `POST` | Stop background worker for account |
| `/api/accounts/:id/login/cookie` | `POST` | Inject sessionid/cookies for authentication |
| `/api/accounts/:id/login/credentials`| `POST` | Automated headless login with TOTP support |
| `/api/accounts/:id/login/status` | `GET` | Verify account authentication status |
| `/api/leads` | `GET`, `POST` | Query or create CRM leads |
| `/api/leads/:id` | `PATCH`, `DELETE` | Update lead stage or delete lead |
| `/api/jobs` | `GET`, `POST` | View action queue or enqueue custom job |
| `/api/jobs/:id` | `DELETE` | Cancel enqueued action job |
| `/api/ai/config` | `GET`, `POST` | Read or update runtime AI provider and model |
| `/api/ai/test` | `POST` | Run live comment or intent classification test |
| `/api/logs` | `GET` | Query unified logs (`?accountId=&level=&search=`) |
| `/api/maintenance/prune` | `POST` | Trigger 14-day log pruning & WAL truncate |

---

## 🧪 Testing & Verification

The test suite covers atomic SQLite transactions, quota gates, TOTP derivation, Bézier trajectory curves, story viewer deduplication, and all UI API routes:

```bash
npm test
```

```text
======================================================================
TEST SUITE SUMMARY:
  • tests/dm-engine.test.ts          32 PASSED,  0 FAILED
  • tests/dm-e2e.test.ts             21 PASSED,  0 FAILED
  • tests/multi-isolation.test.ts    17 PASSED,  0 FAILED
  • tests/multi-account.test.ts       4 PASSED,  0 FAILED
  • tests/enhancements.test.ts       22 PASSED,  0 FAILED
  • tests/advanced-features.test.ts  26 PASSED,  0 FAILED
  • tests/dashboard-api.test.ts      36 PASSED,  0 FAILED
----------------------------------------------------------------------
TOTAL:                              158 PASSED,  0 FAILED (100% Passing)
======================================================================
```

---

## ⚖️ Disclaimer & License

- **Disclaimer**: Automating Instagram user actions violates Instagram's Terms of Service. This software is provided strictly for educational and research purposes exploring browser automation, anti-fingerprinting techniques, and distributed worker architectures. Operators are responsible for their own compliance and proxy setups.
- **License**: Released under the [MIT License](LICENSE).
