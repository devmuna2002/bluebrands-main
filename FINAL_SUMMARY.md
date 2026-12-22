# Tarisai Digital - Complete Website with AI APIs Integration

## Project Overview
Full-featured AI-powered digital generation website with Shona naming, BlueBrands Zimbabwe integration, user authentication, and multiple AI API integrations.

### Catchy Shona Name
- **Tarisai** - Shona word for "Blessings"
- **Tarisai Digital** = "Blessed Digital"

### Directory Structure
```
C:\Users\Munashe\Desktop\AI app\
├── index.html          # Complete website with APIs (29KB)
├── package.json        # Project config
├── README.md           # Documentation
├── FINAL_SUMMARY.md    # This comprehensive summary
├── assets/
│   └── icons/
│       └── tarisai.svg # Favicon
└── node_modules/       # Dependencies
```

## ✨ Features

### User Authentication (backend — `server.js`)
- **Accounts**: Created in-app (email + password, min 6 chars) — demo login removed
- **Passwords**: scrypt-hashed with per-user salt (stored in `data/db.json`)
- **Sessions**: Random token per login, valid 30 days, sent as `X-Auth-Token`
- **Auto-login**: Session restored on reload via `GET /api/auth/me`
- **Protected AI Chat**: Chat disabled until user is authenticated

### AI Generation APIs Integrated

#### 1. Pollinations AI (Image & Text Generation)
- **Image Generation**: `GET /image/{prompt}` - Generates images from text
- **Models**: black-forest-labs/flux.1-schnell, stability-ai/stable-diffusion-3.5-large, etc.
- **Use case**: Pictures, flier backgrounds, visual assets
- **Fallback**: Free cached images without API key

#### 2. ChilledSites API (Website Generation)
- **Endpoint**: POST /generate_website
- **Features**: Natural language → complete production-ready website
- **Includes**: Design, copy, layout, responsive code, CDN deployment
- **Use case**: Full website generation from prompts

#### 3. Newly AI (App Generation)
- **Feature**: Text to native iOS/Android apps
- **Tech**: React Native + Expo
- **Output**: Complete source code, backend, deployment-ready
- **Use case**: Mobile app concepts and UI designs

### AI Chat Features
- **Keyword-triggered responses**: "flier", "website", "app", "picture"
- **API integration attempts**: Real API calls with fallbacks
- **Welcome messages**: Conditional based on auth status
- **API status display**: Shows generated URLs and prompts

### Design Style
- **Tangai Digital inspiration** - Zimbabwean digital agency aesthetic
- **Dark theme**: #1a1a2e primary, #16213e secondary
- **Accents**: #e94560 coral, #4cc9f0 cyan
- **Fonts**: Shizuru (headings), Inter (body)
- **Responsive**: Mobile-first, works on all devices

### Sections Included
1. **Hero** - Main headline with 4 generation type cards + CTA
2. **AI Chat** - Interactive chat with API integration (auth required)
3. **Services** - Web dev, mobile apps, AI automation, branding (linked to BlueBrands)
4. **BlueBrands Section** - Full service catalog with contact info
5. **Footer** - Contact information and year

### How to Run
```bash
node server.js
```
Website: **http://localhost:3001** (static site + `/api/*` backend in one process — zero npm dependencies)

### Authentication, Usage & Billing
1. Visit the site and create an account or sign in.
2. Starter includes **30 messages, 8 images and 3 videos per day**. The API server enforces each cap; further requests are blocked with HTTP 429 until the daily reset.
3. Paid includes **600 messages, 150 images and 40 videos per day** for 30 days after a verified payment. When `paidUntil` expires, the account automatically returns to Starter limits.
4. Paid access is activated only after the backend verifies the Paynow signature against a pending checkout. Browser-provided `SUCCESS` claims and sandbox simulations cannot unlock it.
5. Sessions expire after 30 days. AI generation requires an active sign-in.

### Paynow Server Configuration
Set these environment variables on the server (never in HTML or client JavaScript):
- `PAYNOW_INTEGRATION_ID`
- `PAYNOW_INTEGRATION_KEY`
- `PAYNOW_RETURN_URL` — public HTTPS URL returning to `index.html`
- Optional `PAYNOW_ENDPOINT` (defaults to Paynow's transaction endpoint)

Without these values, checkout stays disabled and Paid access remains locked. There is no fake-success sandbox upgrade.

### API Integration Notes
- AI requests are routed through `/api/ai`; generation routes are authenticated and quota-counted, including unknown generation endpoints (fail-closed).
- Account sessions and usage are stored in the backend data directory; the browser stores only the session token and chat history.
- `/api/billing/start` creates a pending, server-priced checkout and signs its Paynow request. `/api/billing/confirm` verifies the signed Paynow return, matching reference, account, plan and amount before activation.

### Use Cases
- **Individual users**: Login to save preferences and unlock AI features
- **Business clients**: Account-based service delivery with BlueBrands integration
- **Development**: Test different AI APIs for generation tasks
- **Production**: Replace demo keys with real API keys for production use