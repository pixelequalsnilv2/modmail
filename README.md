# Modmail

A Discord modmail bot. When a member DMs the bot, it opens a private ticket channel in the server, and staff reply from there. A web dashboard manages the bot, and it is sold by licence at [modmail.online](https://modmail.online).

One process runs many bots. Each licensed server gets its own bot, running on that customer's own token, and a control bot manages the licences.

## Features

**Tickets**
- A DM from a member opens a ticket channel, and messages are relayed both ways, including typing indicators
- A topics menu with descriptions, so members pick what they need help with
- Snippets with `-rename`, `-ping`, `-silent` and `-block` arguments, plus variables in messages
- `?add` and `?remove` give other people access to a ticket
- Anonymous replies that hide the staff member's role
- Blocks with a reason and an end time
- Pause, away hours, staff reminders, ticket limits and channel naming (username, user ID or number)
- Ping on join: new members are pinged in chosen channels, and the ping is deleted afterwards

**Logs and transcripts**
- Transcripts are stored in Firestore, with mentions, reactions and the first message kept
- Search inside transcripts from the dashboard
- Ratings with comments when a ticket closes
- Optional AI summaries of closed tickets (Gemini or Claude)

**Dashboard API**
- An Express API behind a Cloudflare tunnel that serves the website's dashboard
- Every `?config` option can also be set from the dashboard
- Bot profile editing: name, avatar, banner and about me
- Server managers can transfer a licence or change the bot token

**Licensing and payments**
- Control bot slash commands: `/whitelist`, `/extend`, `/unwhitelist`, `/blacklist`, `/unblacklist`, `/licenses`
- Stripe checkout in GBP, with discount codes and refunds; test and live orders are kept apart
- Licences are cancelled automatically when a payment is disputed
- Renewal and expiry notices sent to customers
- Owner stats: revenue, users and top customers
- Outage monitoring for tenant bots

## Stack

Node.js, [discord.js](https://discord.js.org) v14, Express 5, Firebase Admin (Firestore), Stripe, Cloudflare Tunnel, and the Anthropic and Gemini APIs.

| File | Purpose |
| --- | --- |
| `index.js` | Entry point: control bot, licences, starts each tenant bot |
| `modmail.js` | The modmail bot itself: tickets, commands, config |
| `dashboard-api.js` | REST API for the web dashboard |
| `stripe.js` | Checkout, refunds and dispute handling |
| `ai.js` | Ticket summaries |
| `metrics.js`, `ticket-stats.js` | Usage and ticket statistics |
| `outage-monitor.js` | Watches tenant bots and reports outages |
| `license-notices.js` | Renewal and expiry messages |
| `import-logs.js` | One-off import of old GitHub-stored logs into Firestore |

## Setup

Requires Node.js 18 or later and a Firebase project with Firestore.

```bash
npm install
```

Create a `.env` file:

```env
# Control bot
CONTROL_BOT_TOKEN=
OWNER_IDS=                # comma-separated Discord user IDs
SUPPORT_GUILD_ID=
ENCRYPTION_KEY=           # encrypts stored customer bot tokens

# Firebase service account
FIREBASE_PROJECT_ID=
FIREBASE_CLIENT_EMAIL=
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"

# Dashboard API
DASHBOARD_ORIGIN=         # the website's origin, for CORS
DASHBOARD_PORT=
DASHBOARD_HOST=
TUNNEL_TOKEN=             # Cloudflare tunnel
WEBAPP_URL=

# Payments
STRIPE_SECRET_KEY=
STRIPE_WEBHOOK_SECRET=

# AI summaries (optional)
AI_PROVIDER=              # anthropic, or an OpenAI-compatible provider such as Gemini
AI_MODEL=
ANTHROPIC_API_KEY=
GEMINI_API_KEY=
AI_DAILY_LIMIT=

# Licence notices (optional)
RENEW_MESSAGE=
EXPIRED_MESSAGE=

# Only for import-logs.js
GITHUB_TOKEN=
GITHUB_OWNER=
GITHUB_REPO=
```

Then start it:

```bash
npm start
```

Never commit `.env`. It is in `.gitignore`.
