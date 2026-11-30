<div align="center">
  <img src="https://upload.wikimedia.org/wikipedia/commons/e/e7/Instagram_logo_2016.svg" width="90" alt="Instagram Automation Logo" />
  <h1>Instagram AutoPilot & Client Acquisition Swarm OS</h1>
  <p><b>Enterprise-Grade, Anti-Ban Multi-Account Automation Engine & Autonomous Lead Acquisition Infrastructure.</b></p>

  <p>
    <img src="https://img.shields.io/badge/Language-TypeScript_5.0-3178c6.svg" alt="TypeScript" />
    <img src="https://img.shields.io/badge/Engine-Playwright_Extra-2EAD33.svg" alt="Playwright" />
    <img src="https://img.shields.io/badge/Database-SQLite_WAL-003B57.svg" alt="SQLite WAL" />
    <img src="https://img.shields.io/badge/Process-Fork_Cluster-FF6F00.svg" alt="Cluster" />
    <img src="https://img.shields.io/badge/Telemetry-Express_5.0-000000.svg" alt="Express" />
    <img src="https://img.shields.io/badge/Tests-122+_Passed-brightgreen.svg" alt="Tests" />
    <img src="https://img.shields.io/badge/License-MIT-gray.svg" alt="License" />
  </p>
</div>

---

## 📑 Table of Contents

- [Overview & Value Proposition](#-overview--value-proposition)
- [Enterprise Architecture](#-enterprise-architecture)
- [Key Features & Capability Matrix](#-key-features--capability-matrix)
- [Anti-Ban & Biometric Stealth Engineering](#-anti-ban--biometric-stealth-engineering)
- [Growth & Prospecting Engines](#-growth--prospecting-engines)
- [Conversational AI & Lead Qualification](#-conversational-ai--lead-qualification)
- [Autonomous 2FA & Session Recovery](#-autonomous-2fa--session-recovery)
- [Multi-Process Worker Clustering](#-multi-process-worker-clustering)
- [Interactive Dashboard & Lead CRM](#-interactive-dashboard--lead-crm)
- [Installation & Quickstart](#-installation--quickstart)
- [Account Provisioning & CLI Reference](#-account-provisioning--cli-reference)
- [REST API Reference](#-rest-api-reference)
- [Database Maintenance & Retention Pruning](#-database-maintenance--retention-pruning)
- [Environment Configuration Guide](#-environment-configuration-guide)
- [Testing & Quality Assurance](#-testing--quality-assurance)
- [Project Directory Layout](#-project-directory-layout)
- [Disclaimers & Integrity](#-disclaimers--integrity)

---

## 💡 Overview & Value Proposition

Traditional Instagram bots rely on naive HTTP endpoints, generic static selectors, or primitive delays that result in immediate shadowbans, action blocks, and compromised account reputations.

**Instagram AutoPilot** is a distributed client acquisition engine built from the ground up to emulate authentic human physiology and operator behavior:
- **Zero Shared Footprints**: Every account runs inside its own isolated persistent Chromium profile (`data/accounts/<id>/profile`) with dedicated proxy routing, device profile spoofing, and quarantined cookie sessions.
- **Biometric Cursor Physics**: Mouse trajectories follow natural cubic Bézier curves modeled after **Fitts's Law**, incorporating velocity ease-in/ease-out and organic hand-tremor jitter.
- **Deep Browser Stealth**: Injected scripts add micro-frequency noise to `AudioContext`, inject low-order bit jitter into `Canvas 2D`, eliminate `navigator.webdriver`, and scrub Playwright/CDP execution artifacts from the global window scope.
- **Self-Healing Infrastructure**: Equipped with a zero-dependency RFC 6238 TOTP engine for autonomous 2FA challenge resolution, automated process clustering capped at 512MB RAM per worker, and progressive 14-day warmup ramping.
- **Built-in Pipeline Mini-CRM**: Incoming direct messages are semantically classified via LLMs (OpenAI, Gemini, OpenClaw). High-value prospects trigger instant multi-channel webhook alerts (Discord, Slack, Telegram) and flow directly into a real-time Kanban CRM dashboard.

---

## 🏗️ Enterprise Architecture

```text
                               +-------------------------------------+
                               |   Operator CLI & Kanban Dashboard   |
                               | (account-cli.ts / standalone.ts)    |
                               +------------------+------------------+
                                                  |
                                                  v
                               +-------------------------------------+
                               |           AccountRegistry           |
                               |  - Per-account state & proxies      |
                               |  - Dynamic limit & warmup resolver  |
                               +------------------+------------------+
                                                  |
                     +----------------------------+----------------------------+
                     |                                                         |
                     v                                                         v
    +----------------------------------+                      +----------------------------------+
    |      Worker Process Cluster      |                      |       Central Action Queue       |
    |      (ClusterManager - Fork)     |                      |       (ActionQueue / SQLite)     |
    |  - 512MB V8 Memory Cap           |                      |  - Prioritized dispatch          |
    |  - Auto-restart on exit code     |                      |  - STORY_VIEW & SIPHON jobs      |
    |  - Dedicated IPC Communication   |                      |  - POST_ENGAGE & HASHTAG_ENGAGE  |
    +----------------+-----------------+                      +----------------+-----------------+
                     |                                                         |
        +------------+------------+                                            |
        |                         |                                            |
        v                         v                                            |
+---------------+         +---------------+                                    |
|   Worker 1    |         |   Worker 2    |<-----------------------------------+
|  (agency_01)  |         |  (coach_02)   |
+-------+-------+         +-------+-------+
        |                         |
        | [Isolated Profile]      | [Isolated Profile]
        | [Residential Proxy A]   | [Residential Proxy B]
        | [RFC 6238 TOTP Auto]    | [RFC 6238 TOTP Auto]
        |                         |
        v                         v
+---------------+         +---------------+
|   Chromium    |         |   Chromium    |
| (Playwright)  |         | (Playwright)  |
+-------+-------+         +-------+-------+
        |                         |
        +------------+------------+
                     |
                     v
   +------------------------------------+
   |     SQLite WAL Database Engine     |
   |   (data/accounts/instagram.db)     |
   |  - Accounts & Credentials          |
   |  - QuotaLedger (Atomic Budgets)    |
   |  - Deduplication & Action Logs     |
   |  - Mini-CRM Qualified Leads Table  |
   +------------------------------------+
```

---

## 🚀 Key Features & Capability Matrix

| System Domain | Capabilities | Production Safeguard |
|---|---|---|
| **Multi-Account Fleet** | Quarantined profiles, unique residential proxy configurations, individual device viewports/locales, per-account niche & business context grounding. | Zero cookie or cache cross-contamination between accounts. |
| **Biometric Stealth** | Cubic Bézier mouse paths, Fitts's Law acceleration modeling, hand-tremor jitter, randomized click bounding boxes, variable human typing cadence. | Eliminates linear/instant mechanical click patterns. |
| **Fingerprint Evasion** | AudioContext frequency noise injection, Canvas 2D LSB pixel jitter, `navigator.webdriver` removal, Playwright/CDP marker stripping. | Bypasses advanced browser fingerprinting heuristics. |
| **Autonomous 2FA** | Native RFC 6238 TOTP generator (HMAC-SHA1 + Base32), auto-detection of challenge checkpoints, automated OTP input. | Zero external package dependencies (`otplib`-free). |
| **Progressive Warmup** | 4-phase adaptive warmup scheduler (Phase 1: 5 likes/0 DMs; Phase 2: 15 likes/5 comments; Phase 3: 30 likes/10 comments; Phase 4: Full). | Guards new accounts against trigger-happy algorithmic filters. |
| **Competitor Siphon** | Automated post commenter extraction, handle filtering, prospect deduplication, automated action queue dispatch. | Expands lead targeting to active, engaged competitor audiences. |
| **Story Viewer Engine** | Simulates human story views (3–6s watch duration), optional story like reactions, daily deduplication guard. | High-visibility top-of-funnel engagement with zero comment friction. |
| **Transactional Ledger** | SQLite in WAL mode with atomic transactional quota checks, hourly rollbacks, and hard daily caps. | Workers fail closed rather than double-spending quota. |
| **Conversational AI** | LLM-based intent classification (`HOT_LEAD`, `WARM_LEAD`, `QUESTION`, `SPAM`), context-grounded response generation, zero repeated DMs. | Strict reply cooldowns; high-value leads escalated to humans. |
| **Omnichannel Alerts** | Real-time webhook notifications across Discord (rich embeds), Telegram (Markdown), Slack, and generic HTTP endpoints. | Operators are alerted within seconds of a hot inbound lead. |
| **Worker Sandboxing** | Multi-process clustering via `child_process.fork()` with hard `--max-old-space-size=512` memory limits and exponential backoff recovery. | Prevents browser memory leaks from crashing the host daemon. |
| **Database Hygiene** | Automated 14-day log pruning, 60-day interaction deduplication cleanup, and on-demand WAL truncation (`PRAGMA wal_checkpoint(TRUNCATE)`). | Maintains constant DB query speeds and low disk utilization. |

---

## 🛡️ Anti-Ban & Biometric Stealth Engineering

### 1. Bézier Curve Mouse Trajectories (Fitts's Law)
Automated browsers typically jump the cursor directly between coordinates in straight lines with uniform velocity. Instagram's client-side behavioral telemetry detects this pattern instantly.

The engine uses `Humanizer.generateBezierCurve(start, end, steps)`:
- Computes cubic Bézier curves with randomized dynamic control points (`cp1`, `cp2`).
- Applies quadratic ease-in-out velocity modulation ($t < 0.5 \implies 2t^2$, otherwise $-1 + (4 - 2t)t$) mimicking muscle acceleration and deceleration.
- Adds random sub-pixel hand-tremor jitter ($< 1.5\text{px}$) to every intermediate coordinate point.
- Target clicks (`humanClick`) sample a random coordinate within a bounded $20\%\text{--}80\%$ box offset inside the target element.

### 2. Audio & Canvas Fingerprint Randomization
At startup, `BrowserEngine.launch()` injects pre-navigation browser scripts:
- **AudioContext**: Adds low-amplitude floating-point micro-noise ($10^{-7}$) to audio buffer channel data and frequency outputs.
- **Canvas 2D**: Intercepts `CanvasRenderingContext2D.prototype.getImageData` and shifts RGB color byte values by $\pm 1$ bit at pseudorandom pixel intervals.
- **CDP Scrubber**: Removes `window.navigator.webdriver` and deletes internal references like `window.__playwright` and `window.__pw_manual`.

### 3. Progressive 14-Day Account Warmup Scheduler
When `--warmup` is enabled on an account, `QuotaLedger.resolveEffectiveLimits` calculates the account's operational age and scales activity strictly:

| Warmup Phase | Days Elapsed | Daily Likes | Daily Comments | Daily DMs | Cooldown Jitter |
|---|---|---|---|---|---|
| **Phase 1: Lurk & Warm** | Days 1 – 3 | 5 | 0 | 0 | 60 – 150 sec |
| **Phase 2: Light Engagement** | Days 4 – 7 | 15 | 5 | 0 | 45 – 120 sec |
| **Phase 3: Ramp-Up** | Days 8 – 14 | 30 | 10 | 5 | 30 – 90 sec |
| **Phase 4: Full Profile** | Day 15+ | *Profile limit* (70–150) | *Profile limit* (25–50) | *Profile limit* (30–60) | *Profile standard* |

---

## 🎯 Growth & Prospecting Engines

### 1. Competitor Follower & Commenter Siphoning
The `CompetitorSiphon` engine (`src/engine/competitor-siphon.ts`) allows operators to siphon engaged prospects from direct competitors:
1. Navigates to a competitor's profile page.
2. Identifies and opens recent post dialogs (`article a[href^="/p/"]`).
3. Extracts commenters from comment lists while filtering out bot accounts, common directory handles (`explore`, `reels`), competitor handles, and self handles.
4. Checks each prospect against the SQLite deduplication table (`prospect_<handle>`).
5. Enqueues discovered prospects into the central `ActionQueue` as targeted `STORY_VIEW` or engagement jobs.

### 2. Smart Story Viewing Engine
The `StoryEngine` (`src/engine/story-engine.ts`) executes non-intrusive top-of-funnel interactions:
1. Checks the SQLite ledger for a daily deduplication key (`story_<handle>_YYYY-MM-DD`).
2. Navigates to `https://www.instagram.com/stories/<username>/`.
3. Verifies story availability (detects redirects to profile or "Story unavailable" dialogs).
4. Watches stories for a randomized human duration ($3\text{--}6\text{s}$).
5. Optionally triggers an organic like reaction on the story tray.
6. Cleanly exits the story modal via keyboard `Escape` simulation.

---

## 💬 Conversational AI & Lead Qualification

### 1. Structured Intent Classification
Every incoming DM is analyzed by `AIBrain.classifyDMIntentDetailed(threadText)`:
```json
{
  "intent": "HOT_LEAD",
  "confidence": 0.95,
  "extractedBudget": "$5,000/mo",
  "extractedNeed": "Paid ads management for B2B SaaS",
  "suggestedAction": "ESCALATE_TO_HUMAN"
}
```

### 2. Intent Action Policy
- **`HOT_LEAD`**: High-value prospect identified. The bot halts automated responses, records the lead in the `leads` table, and triggers immediate webhook alerts to the human operator.
- **`WARM_LEAD` / `QUESTION`**: Generates a context-grounded response using the account's `--context` configuration, respecting hourly and daily DM quota limits.
- **`SPAM` / `ABUSE` / `SALES_PITCH`**: Silently skipped. Consumes zero quota.

### 3. Multi-Channel Webhook Notifier
`Notifier` (`src/utils/notifier.ts`) delivers real-time notifications to external channels:
- **Discord**: Rich color-coded embed with username, account context, and extracted deal specifics.
- **Telegram**: Markdown-formatted push alert.
- **Slack**: Formatted block notification.
- **Generic Webhook**: JSON POST payload for Zapier, Make, or custom CRM integrations.

---

## 🔑 Autonomous 2FA & Session Recovery

The platform includes a built-in, zero-dependency RFC 6238 TOTP engine (`src/utils/totp.ts`):
- **Base32 Decoder**: RFC 4648 standard compliant bitwise decoder.
- **HMAC-SHA1 Hash**: Derives time-based 6-digit OTP codes using native Node.js `crypto`.
- **Drift Tolerance**: Handles $\pm 1$ time interval drift (30-second windows).

### Automated Checkpoint Flow
When an account hits an Instagram two-factor security checkpoint during background runs:
1. `handle2FACheckpoint` detects 2FA input selectors (`input[name="verificationCode"]`, `input[type="tel"]`).
2. Pulls the account's registered `totpSecret`.
3. Generates the live 6-digit OTP code.
4. Enters the code with humanized keystroke pacing and submits the form.
5. Saves refreshed cookies back to `data/accounts/<id>/auth.json`.

---

## 🖥️ Multi-Process Worker Clustering

For large-scale deployments, the engine supports process sandboxing via `ClusterManager` (`src/workers/cluster-manager.ts`):
- **Process Isolation**: Each account worker runs in its own child process spawned via `child_process.fork()`. A Chromium crash in Account A cannot crash Account B or the host process.
- **Hard Memory Limits**: Child processes are executed with `--max-old-space-size=512`. Node.js enforces a 512MB RAM ceiling, preventing long-running headless browser memory leaks.
- **IPC Telemetry**: Workers stream status updates (`RUNNING`, `STOPPED`, `CRASHED`) and heartbeats to the host cluster manager.
- **Automatic Crash Recovery**: If a child process terminates unexpectedly, `ClusterManager` automatically re-spawns the worker with exponential backoff (up to 3 restart attempts).

---

## 📊 Interactive Dashboard & Lead CRM

The real-time telemetry dashboard runs on Express at `http://localhost:3456`:

- **Real-Time Fleet Overview**: Live metrics for total accounts, active workers, daily likes, comments, and DMs.
- **5-Stage Lead Kanban Board**: Visual drag/status pipeline for inbound leads:
  - `NEW` $\rightarrow$ `CONTACTED` $\rightarrow$ `QUALIFIED` $\rightarrow$ `CALL_BOOKED` $\rightarrow$ `CLOSED`
- **Lead Status Transitions**: Update lead qualification status directly from the interface.
- **On-Demand Action Job Dispatcher**: Modal interface to manually enqueue targeted jobs (`STORY_VIEW`, `COMPETITOR_SIPHON`, `HASHTAG_ENGAGE`, `POST_ENGAGE`).
- **Database Maintenance Utility**: One-click SQLite WAL checkpointing and historical log pruning.

---

## ⚙️ Installation & Quickstart

### 1. Prerequisites
- **Node.js**: v18.0.0 or higher
- **Operating System**: Linux, macOS, or Windows
- **Display**: Supports headless operation on cloud VPS instances (Ubuntu/Debian)

### 2. Clone & Install Dependencies
```bash
git clone https://github.com/snipy09/instagram-automation.git
cd instagram-automation
npm install
npx playwright install chromium
```

### 3. Environment Setup
Copy the sample configuration file:
```bash
cp .env.example .env
```
Edit `.env` to configure your AI provider (OpenAI, Gemini, OpenClaw, or OpenRouter) and notification webhooks.

### 4. Build the Project
```bash
npm run build
```

---

## 🧑‍💻 Account Provisioning & CLI Reference

The fleet is managed via `account-cli.ts` (`npm run account`):

### Add an Account
```bash
# Basic setup with a balanced profile
npm run account -- add --id agency_alpha --username your_handle --profile balanced

# Provision with dedicated proxy and progressive warmup
npm run account -- add --id outreach_beta --username growth_handle --profile safe \
  --proxy "http://username:password@proxy.example.com:8080" \
  --warmup
```

### Configure Business Context & Targeting
```bash
npm run account -- set --id agency_alpha \
  --context "B2B SaaS outbound marketing agency closing \$5,000/mo retainer clients" \
  --hashtags "b2b,saas,growthhacking,startups" \
  --modules "hashtagLike,hashtagComment,dmReply" \
  --totp "JBSWY3DPEHPK3PXP"
```

### Interactive Login (One-Time per Account)
```bash
# Opens Chromium to complete manual login or solve initial CAPTCHA
npm run login -- --account agency_alpha
```

### Account Management Commands
```bash
npm run account -- list                    # List all registered accounts with status & proxy
npm run account -- show --id agency_alpha  # Detailed account inspection
npm run account -- enable --id agency_alpha
npm run account -- disable --id agency_alpha
npm run account -- reset-limits --id agency_alpha
```

### Launch the Daemon
```bash
# Run multi-account daemon
npm start

# Launch the telemetry dashboard & Kanban CRM
npm run dashboard
```

---

## 🌐 REST API Reference

The dashboard server exposes a comprehensive JSON REST API:

| Method | Endpoint | Description | Sample Request Body |
|---|---|---|---|
| `GET` | `/api/status` | Global aggregate fleet statistics | — |
| `GET` | `/api/accounts` | Detailed account metrics, quotas, and worker states | — |
| `POST` | `/api/accounts/:id/start` | Start an individual account worker | — |
| `POST` | `/api/accounts/:id/stop` | Stop an individual account worker | — |
| `POST` | `/api/accounts/:id/restart` | Gracefully restart an account worker | — |
| `GET` | `/api/accounts/:id/logs` | Fetch recent log tail for a specific account | — |
| `GET` | `/api/leads` | Query leads (`?accountId=...&status=...`) | — |
| `POST` | `/api/leads` | Create or update a lead in the CRM | `{"accountId":"a1","instagramUser":"lead1","intent":"HOT_LEAD"}` |
| `PATCH` | `/api/leads/:id` | Update lead status (`NEW`, `CONTACTED`, `QUALIFIED`, `CLOSED`) | `{"status":"QUALIFIED"}` |
| `POST` | `/api/jobs` | Enqueue a custom action job | `{"type":"STORY_VIEW","payload":{"username":"prospect1"}}` |
| `POST` | `/api/maintenance/prune` | Trigger DB log pruning & WAL truncation | `{"daysToKeepLogs":14,"daysToKeepInteractions":60}` |
| `GET` | `/api/cluster/workers` | Retrieve status of all multi-process cluster workers | — |

---

## 🧹 Database Maintenance & Retention Pruning

SQLite WAL files (`instagram.db-wal`) can grow over time during high-volume engagement cycles. The platform provides automated maintenance routines:

```typescript
import { pruneOldData, checkpointWal } from './storage/db';

// Delete logs older than 14 days and interaction dedupe records older than 60 days
const result = pruneOldData(14, 60);
console.log(`Pruned ${result.logsDeleted} logs and ${result.interactionsDeleted} interactions`);

// Checkpoint and truncate WAL file
checkpointWal();
```

Can also be triggered via HTTP:
```bash
curl -X POST http://localhost:3456/api/maintenance/prune \
  -H "Content-Type: application/json" \
  -d '{"daysToKeepLogs": 14, "daysToKeepInteractions": 60}'
```

---

## 🔧 Environment Configuration Guide

Comprehensive reference for `.env` variables:

### AI Intelligence
| Key | Default | Description |
|---|---|---|
| `AI_PROVIDER` | `openclaw` | AI provider: `openclaw`, `openai`, `gemini`, `openrouter`, or `none`. |
| `AI_API_KEY` | `""` | API key for the selected AI service. |
| `AI_MODEL_NAME` | `gpt-4o-mini` | Model identifier (e.g. `gpt-4o-mini`, `gemini-2.0-flash`). |
| `AI_TONE_INSTRUCTION` | *Creator tone* | System prompt guiding comment style and length. |

### Anti-Ban & Pacing
| Key | Default | Description |
|---|---|---|
| `SAFETY_PROFILE` | `balanced` | Global profile fallback: `safe`, `balanced`, or `active`. |
| `SLEEP_START_HOUR` | `23` | Hour in 24h format (0–23) when daemon enters sleep mode. |
| `SLEEP_END_HOUR` | `8` | Hour in 24h format (0–23) when daemon resumes activity. |
| `IG_PACING_SCALE` | `1` | Pacing multiplier. Set to `0` **only during unit tests**. |

### Conversational DM Engine
| Key | Default | Description |
|---|---|---|
| `ENABLE_DM_AUTO_REPLY` | `true` | Enables automatic direct message processing. |
| `DM_MAX_THREADS_PER_SWEEP` | `5` | Maximum message threads inspected per sweep. |
| `DM_MAX_THREAD_AGE_HOURS` | `48` | Ignores threads inactive beyond this window. |
| `DM_REPLY_COOLDOWN_MINUTES`| `180` | Cooldown period before an account can reply to the same thread. |
| `DM_HANDOFF_ON_HOT_LEAD` | `true` | Halts automated AI responses on high-value qualified leads. |
| `DM_NEVER_REPLY_INTENTS` | `SPAM,ABUSE` | Comma-separated intent blocklist. |

### Alert Webhooks
| Key | Default | Description |
|---|---|---|
| `DISCORD_WEBHOOK_URL` | `""` | Discord channel webhook for rich embed alerts. |
| `TELEGRAM_BOT_TOKEN` | `""` | Telegram bot API token for alerts. |
| `TELEGRAM_CHAT_ID` | `""` | Telegram chat/channel destination ID. |
| `SLACK_WEBHOOK_URL` | `""` | Slack Incoming Webhook URL. |
| `GENERIC_WEBHOOK_URL` | `""` | Generic HTTP endpoint receiving JSON POST notifications. |

---

## 🧪 Testing & Quality Assurance

The codebase includes an extensive suite of automated tests exercising atomic database transactions, anti-ban pacing limits, quota enforcement, intent classification, and biometric physics.

```bash
# Run complete test suite (all 6 test files)
npm test

# Run specific domain suites
npm run test:dm            # DM Engine & E2E integration tests
npm run test:enhancements  # Mini-CRM, Proxies, Warmup & Dispatch tests
npm run test:advanced      # TOTP, Bézier curves, Siphon, Story & Cluster tests
```

### Verified Test Coverage
```text
======================================================================
TEST SUITE SUMMARY:
  • tests/dm-engine.test.ts          32 PASSED,  0 FAILED
  • tests/dm-e2e.test.ts             21 PASSED,  0 FAILED
  • tests/multi-isolation.test.ts    17 PASSED,  0 FAILED
  • tests/multi-account.test.ts       4 PASSED,  0 FAILED
  • tests/enhancements.test.ts       22 PASSED,  0 FAILED
  • tests/advanced-features.test.ts  26 PASSED,  0 FAILED
----------------------------------------------------------------------
TOTAL:                              122 PASSED,  0 FAILED (100% Passing)
======================================================================
```

---

## 📂 Project Directory Layout

```text
instagram-automation/
├── src/
│   ├── index.ts                     # Main daemon entry point
│   ├── account-cli.ts               # Account management CLI
│   ├── config.ts                    # Global configuration & safety limit presets
│   ├── login-helper.ts              # Interactive login & session verification
│   ├── accounts/
│   │   └── registry.ts              # Multi-account state discovery & profile manager
│   ├── ai/
│   │   └── brain.ts                 # LLM client & structured intent classification
│   ├── dashboard/
│   │   ├── standalone.ts            # Express telemetry & CRM server
│   │   └── public/
│   │       └── index.html           # Real-time Lead Kanban CRM interface
│   ├── engine/
│   │   ├── browser.ts               # Stealth Playwright browser launcher & proxies
│   │   ├── competitor-siphon.ts     # Commenter extraction & prospect discovery
│   │   ├── dm-engine.ts             # Direct message inbox reader & responder
│   │   ├── humanizer.ts             # Bézier curves, typing cadence & pacing
│   │   └── story-engine.ts          # Story viewing & like automation
│   ├── queue/
│   │   └── scheduler.ts             # SQLite-backed ActionQueue dispatcher
│   ├── storage/
│   │   ├── db.ts                    # SQLite WAL connection, migrations & maintenance
│   │   └── quota-ledger.ts          # Atomic transactional quota tracking
│   ├── utils/
│   │   ├── logger.ts                # Account-scoped logging with file transports
│   │   ├── notifier.ts              # Multi-channel webhooks (Discord/Telegram/Slack)
│   │   ├── totp.ts                  # RFC 6238 TOTP two-factor authentication generator
│   │   └── validate-config.ts       # Runtime configuration validator
│   └── workers/
│       ├── cluster-manager.ts       # Multi-process fork manager (512MB RAM cap)
│       ├── manager.ts               # In-process worker orchestration
│       ├── worker-runner.ts         # Child process execution wrapper
│       └── worker.ts                # Account execution loop & action handler
├── tests/
│   ├── advanced-features.test.ts    # TOTP, Bézier, Siphon, Story & Cluster tests
│   ├── dm-e2e.test.ts               # End-to-end direct message simulation
│   ├── dm-engine.test.ts            # Quota caps, thread cooldowns & intent routing
│   ├── enhancements.test.ts         # Mini-CRM, Warmup limits & Proxy tests
│   ├── multi-account.test.ts        # Fleet execution & SQLite WAL concurrency
│   └── multi-isolation.test.ts      # Context isolation & offer prompt verification
├── data/                            # Persistent runtime storage (gitignored)
│   ├── accounts/                    # Per-account browser profiles & state.json
│   │   └── instagram.db             # Shared SQLite WAL database
│   ├── app.log                      # Global daemon log file
│   └── stats.json                   # Aggregate telemetry cache
├── package.json
└── tsconfig.json
```

---

## ⚖️ Disclaimers & Integrity

- **Terms of Service**: Automating user actions on Instagram violates Instagram's Terms of Use. This software is engineered strictly as an educational research framework and proof-of-concept for browser telemetry evasion, distributed system concurrency, and autonomous client acquisition workflows.
- **Operator Responsibility**: The developers assume no liability for account suspensions, shadowbans, or action blocks incurred during production use. Always run accounts on dedicated residential proxies with conservative safety limits (`safe` profile) and progressive warmup enabled.

---

<div align="center">
  <b>Built for High-Ticket Agencies, Consultancies & Growth Engineers.</b>
</div>
