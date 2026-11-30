<div align="center">
  <img src="https://upload.wikimedia.org/wikipedia/commons/e/e7/Instagram_logo_2016.svg" width="100" />
  <h1>The Client Acquisition Operating System (IG)</h1>
  <p><b>How We Recover $10,000 to $30,000/Month in Leaked Pipeline for $3,000+ Coaches & Agencies in Under 30 Days — Without Spending an Extra Dollar on Ads.</b></p>
</div>

---

## 🚫 The Agency Death Spiral

Cold DM spam is dead. Dropping Calendly links in inboxes destroys your authority.

Every day you spend 4 hours manually scrolling hashtags, double-tapping posts, and leaving forced "great post 🔥" comments. Or worse, you hire a $500/mo VA who gets your account shadowbanned within two weeks because they copy-paste the same 4 comments on 200 posts an hour.

You open your calendar and find 3 no-shows and a lead asking for a discount 5 minutes in.

We don't sell hype or chat toys. We install hardened, backend infrastructure that recovers dead pipeline, engages organically, and filters out broke leads.

---

## ⚙️ The Proprietary Mechanism: Multi-Account Swarm OS

**The Client Acquisition Operating System** isn't a simple bot script. It is an enterprise-grade, multi-account orchestration engine built on isolated Playwright browser contexts and transactional SQLite.

### Why This Evades Bans When Everything Else Fails:
1. **Isolated Browser Contexts**: Each account receives an entirely quarantined signature (`data/accounts/<id>/profile`). No shared cookies. No shared `navigator.webdriver` footprint.
2. **SQLite WAL Quota Enforcement**: Atomic database transactions guarantee your accounts never exceed exactly 70 likes and 25 comments per day. No write-lock race conditions.
3. **The Humanizer Typist**: The bot types character-by-character with 50ms–150ms Gaussian jitter. It scrolls unpredictably.
4. **Circadian Sleep Cycles**: The engine forces dormancy between 11 PM and 8 AM local time.
5. **Contextual LLM Engagement**: Integrated with OpenAI, Gemini, and OpenClaw. The AI reads the target's caption and generates a highly specific, 1-2 sentence response. *Zero duplicated comments, ever.*

---

## 🏗️ Multi-Account Isolated Architecture

```text
                    ACCOUNT REGISTRY (AccountRegistry)
                                   |
                                   v
                      JOB / TASK QUEUE (ActionQueue)
                                   |
              +--------------------+--------------------+
              |                    |                    |
              v                    v                    v
          ACCOUNT A            ACCOUNT B            ACCOUNT C
        (AccountWorker)      (AccountWorker)      (AccountWorker)
              |                    |                    |
          Browser A            Browser B            Browser C
       data/accounts/       data/accounts/       data/accounts/
      account_01/profile   account_02/profile   account_03/profile
              |                    |                    |
              +--------------------+--------------------+
                                   |
                                   v
                        TRANSACTIONAL SQLITE DB
                       (data/accounts/instagram.db)
```

---

## ⚡ Deployment & Operator Instructions

*You won't touch a single line of config during operation. We build the architecture, monitor uptime, and maintain the workflows. You just take the qualified calls.*

### 1. Bare-Metal Dependencies
```bash
git clone https://github.com/snipy09/instagram-automation.git
cd instagram-automation
npm install
npx playwright install chromium
```

### 2. Provision Each Account (feed it its own data)

Every account carries its **own** offer, hashtags, safety profile and modules — stored in `data/accounts/<id>/state.json` and loaded per worker. Nothing is shared between accounts.

```bash
# Create the account
npm run account -- add --id agency_alpha --username your_handle --profile safe

# Feed it its data — this is the field that matters most
npm run account -- set --id agency_alpha \
  --context "We run paid ads for B2B SaaS founders, \$5k-15k/mo retainers" \
  --hashtags saas,b2b,founders \
  --modules hashtagLike,hashtagComment,dmReply

# A second account with a completely different offer
npm run account -- add --id founder_beta --username other_handle --profile balanced
npm run account -- set --id founder_beta \
  --context "Online fitness coaching for busy execs, \$300/mo" \
  --hashtags fitness,gym

npm run account -- list          # audit every account's config
npm run account -- show    --id agency_alpha
npm run account -- disable --id founder_beta
```

**`--context` is the highest-leverage field.** It grounds every AI comment, every intent classification, and every DM reply. Leave it empty and the account falls back to the global `.env` and sends obviously-botted generic messages.

| Field | Flag | Effect |
|---|---|---|
| Offer / business context | `--context` | Grounds all AI output. Prevents invented pricing. |
| Hashtag targets | `--hashtags` | Which feeds this account works. |
| Safety profile | `--profile` | `safe` (40/15) · `balanced` (70/25) · `active` (120/40) per day |
| Proxy endpoint | `--proxy` | `http://user:pass@host:port` dedicated residential proxy |
| Warmup mode | `--warmup` | Progressive quota ramp (Days 1–3: 5 likes, Days 4–7: 15 likes) |
| Enabled modules | `--modules` | `feedLike` `feedComment` `hashtagLike` `hashtagComment` `dmReply` |

### 3. Log Into Each Account (one time, per account)

Each login lands in a **quarantined** browser profile at `data/accounts/<id>/profile` — separate cookies, separate fingerprint.

```bash
npm run login -- --account agency_alpha
npm run login -- --account founder_beta
```

### 4. Ignite The Swarm
```bash
npm run build
npm start
```

### 5. Live Command Center (Operator GUI)
```bash
npm run dashboard
# Dashboard live at http://localhost:3456
```

*Windows one-click alternative: Double-click `5-Dashboard.bat`.*

Open your web browser and navigate to:
```
http://localhost:3456
```

---

## Configuration Reference

| Variable | Type | Default | Description |
| --- | --- | --- | --- |
| `AI_PROVIDER` | string | `openclaw` | AI backend provider: `openclaw`, `openai`, `gemini`, `openrouter`, `ollama`, or `none`. |
| `AI_API_KEY` | string | `""` | API authentication key for the selected AI provider (not required for `none` or local `ollama`). |
| `AI_MODEL_NAME` | string | `gpt-4o-mini` | LLM model identifier (e.g. `gpt-4o-mini`, `gemini-2.0-flash`, `llama3.1`). |
| `AI_TONE_INSTRUCTION` | string | `Act as a friendly...` | Persona instruction guiding the tone and constraints of generated comments and messages. |
| `SAFETY_PROFILE` | string | `balanced` | Safety limit preset: `safe`, `balanced`, or `active`. |
| `SLEEP_START_HOUR` | number | `23` | Hour in 24h format (0-23) when daemon enters sleep mode. |
| `SLEEP_END_HOUR` | number | `8` | Hour in 24h format (0-23) when daemon resumes activity. |
| `TARGET_HASHTAGS` | string | `tech,coding,software...` | Comma-separated list of hashtag strings without the `#` symbol. |
| `ENABLE_AUTO_LIKE_FEED` | boolean | `true` | Enables liking posts within the main feed. |
| `ENABLE_AUTO_COMMENT_FEED` | boolean | `true` | Enables commenting on posts within the main feed. |
| `ENABLE_AUTO_LIKE_HASHTAGS` | boolean | `true` | Enables liking posts discovered through target hashtag exploration. |
| `ENABLE_AUTO_COMMENT_HASHTAGS` | boolean | `true` | Enables generating and publishing comments on hashtag posts. |
| `ENABLE_DM_AUTO_REPLY` | boolean | `true` | Enables automated responses to incoming direct messages. |
| `ACCOUNT_CONTEXT` | string | `""` | Text description of the business, brand, or account domain for relevance scoring. |
| `STRICT_RELEVANCE_CHECK` | boolean | `false` | When true, skips posts deemed unrelated to `ACCOUNT_CONTEXT` by the LLM. |
| `DASHBOARD_PORT` | number | `3456` | Local HTTP port used by the dashboard server. |

---

## Safety Profiles & Anti-Ban Specifications

The system applies safety controls to prevent account restrictions:

| Profile | Daily Likes | Hourly Likes | Daily Comments | Hourly Comments | Daily DMs | Hourly DMs | Action Cooldown (Jitter) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `safe` | 30 | 8 | 10 | 3 | 15 | 4 | 45 – 120 sec |
| `balanced` | 70 | 15 | 25 | 6 | 30 | 8 | 30 – 90 sec |
| `active` | 150 | 25 | 50 | 12 | 60 | 15 | 15 – 45 sec |

### Safety Engine Behaviors

- Randomized Delays: Every interaction step executes with non-deterministic gaussian delays.
- Humanized Input: Comment text is entered character-by-character with variable keystroke timings rather than instant DOM value assignment.
- Sleep Interval Simulation: Automated pausing during configured nighttime hours to mirror natural usage.
- Duplicate Filtering: Interacted post IDs are recorded in `data/stats.json` (bounded to the last 500 records) to prevent duplicate actions.

---

## Tech Stack

| Library / Tool | Role |
| --- | --- |
| TypeScript | Type-safe application development |
| Playwright | Headless browser automation framework |
| Playwright Extra | Plugin framework extending Playwright |
| Puppeteer Extra Stealth | Evasion techniques for automated browser fingerprint detection |
| Express | HTTP API server for dashboard metrics and log streaming |
| Axios | HTTP client for REST-based AI API providers |
| Chalk & Ora | Terminal styling and logging utilities |
| Tailwind CSS | Dashboard UI styling |

---

## Available Scripts

| Command | Action |
| --- | --- |
| `npm run build` | Compiles TypeScript source files into `dist/` and copies dashboard static assets. |
| `npm start` | Runs the compiled production daemon (`dist/index.js`). |
| `npm run dev` | Runs the daemon directly from source via `ts-node`. |
| `npm run login` | Opens an interactive Chromium browser for session authentication. |
| `npm run dashboard` | Starts the Express telemetry server on the configured port. |
| `npm run clean` | Removes the compiled `dist/` output directory. |

---

## 📊 Dashboard REST API Endpoints

Complete programmatic control over your deployed fleet:

| Endpoint | Method | Response |
|---|---|---|
| `/api/status` | `GET` | Global aggregate metrics and active worker count. |
| `/api/accounts` | `GET` | Live quotas, daily execution stats, and worker states. |
| `/api/accounts/:id/start` | `POST` | Safely awake an account drone. |
| `/api/accounts/:id/stop` | `POST` | Safely sleep an account drone. |
| `/api/accounts/:id/restart`| `POST` | Graceful worker cycle. |
| `/api/accounts/:id/logs` | `GET` | Filtered, account-specific tail logs. |
| `/api/leads` | `GET` | **Inbound qualified leads table (Mini-CRM).** Filter by `?status=` or `?accountId=`. |
| `/api/leads/:id` | `PATCH` | Update lead qualification status (`NEW`, `CONTACTED`, `CLOSED`). |
| `/api/jobs` | `POST` | Enqueue custom targeted action job (`POST_ENGAGE`, `HASHTAG_ENGAGE`). |
| `/api/dm/escalations` | `GET` | **Hot leads flagged for human follow-up.** |
| `/api/dm/activity` | `GET` | Recent DM engine activity across the fleet. |

---

## 📬 The DM Engine

Inbound DMs are classified **before** anything is sent:

| Intent | Action |
|---|---|
| `HOT_LEAD` | **Escalated to a human.** The bot will not negotiate your $1k–$10k deal. Surfaces on `/api/dm/escalations`. |
| `WARM_LEAD` / `QUESTION` | Context-grounded reply, quota-gated. |
| `SPAM` / `ABUSE` / `SALES_PITCH` | **Silence.** Blocklisted intents are never answered. |

Hard guarantees, each covered by a test:
- **Never replies twice** to the same message (per-thread cooldown + SQLite dedupe).
- **Never replies when it's our turn** — skips threads where we sent the last message.
- **Stays silent on AI outage** instead of posting a canned template.
- **Consumes zero quota** on skipped threads.

Tune via `.env`: `DM_MAX_THREADS_PER_SWEEP`, `DM_REPLY_COOLDOWN_MINUTES`, `DM_HANDOFF_ON_HOT_LEAD`, `DM_NEVER_REPLY_INTENTS`.

---

## 🧪 Test Suite

```bash
npm test
```
```
DM SUITE:                  32 PASSED, 0 FAILED
DM E2E SUITE:              21 PASSED, 0 FAILED
MULTI-ACCOUNT ISOLATION:   17 PASSED, 0 FAILED
LEGACY SUITE:               4 PASSED, 0 FAILED
ENHANCEMENTS SUITE:        22 PASSED, 0 FAILED
TOTAL:                     96 PASSED, 0 FAILED
```

Isolation is proven on the **actual prompt text** sent to the LLM — account B's offer provably cannot appear in account A's DMs.

> `IG_PACING_SCALE=0` (tests only) removes human delays. Unset in production, where pacing is the anti-ban budget: ~68s cooldowns, 40–150ms keystrokes.

---

## ⚖️ Disqualification & Integrity

Strictly for B2B offers priced **$1,000 to $10,000+**. 
**Do NOT clone or apply this setup if you are a pre-revenue beginner.**

Automating Instagram actions violates their Terms of Service. This software is provided as an infrastructural framework for educational proof-of-concept design. It is not licensed for commercial resale without establishing proper operator liability coverage.
