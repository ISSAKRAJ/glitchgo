# AdminZero by GlitchGo

**Deterministic AI Security Gateway, PII Privacy Firewall & Zero-Trust Text-to-SQL Engine**

AdminZero is a defense-in-depth security gateway designed to sit between AI agents/LLMs and production databases (PostgreSQL & MySQL). Unlike probabilistic "LLM-as-a-judge" guardrails that can be jailbroken, AdminZero pairs **deterministic Abstract Syntax Tree (AST) SQL verification**, **multi-layer input normalization**, **prompt-injection filtering**, and **automated PII scrubbing** (DPDP Act & global formats) to stop **Prompt-to-SQL (P2SQL)** injection and data exfiltration before queries ever hit your database.

---

## Key Highlights

- **7-Layer Sequential Defense Pipeline (`L1`–`L7`, 20 Security Controls)**: Every query flows deterministically through Identity & Rate Limiting (`L1`), Behavioral Guard (`L2`), Input Normalization (`L3`), Prompt Injection Firewall (`L4`), PII Scrubber (`L5`), Constrained SQL Compilation (`L6`), and Deterministic AST SQL Firewall (`L7`).
- **Deterministic AST SQL Firewall (`L7`, `pgsql-ast-parser`)**: Parses generated SQL into an AST and fails closed on unparseable payloads, multi-statement stacking, DML/DDL mutations (even hidden inside CTEs), system catalog snooping (`information_schema`, `pg_catalog`, `pg_shadow`), administrative functions (`pg_sleep`, `sys_eval`), and deeply nested query bombs.
- **DPDP-Ready PII Scrubber (`L5`)**: Detects and redacts **16 PII & credential classes**—including Indian identifiers (Aadhaar, PAN, UPI IDs, IFSC, `+91` phones) and international formats (emails, cards, CVVs, SSNs, passports, API keys, GPS)—before prompts leave your server for an LLM.
- **Anti-Evasion Input Normalizer (`L3`: `L3a` / `L3b` / `L3c`)**: Enforces length limits (`L3a`), strips zero-width invisible characters and normalizes Cyrillic homoglyphs (`L3b`, e.g., `DRОP TАBLE`), and rejects excessive hex/Unicode/URL encoding obfuscation (`L3c`).
- **Behavioral Guard (`L2`) & Rate Limiting (`L1`)**: Tracks per-workspace threat incidents over a 1-hour sliding window, applying progressive **shadow-ban latency (`2000ms`)** after 3 violations and a **hard ban (`403 Forbidden`)** after 10 violations.
- **Prompt Injection Firewall (`L4`)**: Scores and blocks OWASP LLM01 attacks across 8 threat vectors (`INSTRUCTION_OVERRIDE`, `ROLE_HIJACK`, `SYSTEM_LEAK`, `SQL_INJECTION_NL`, `DATA_EXFIL`, `CREDENTIAL_ACCESS`, `ENCODED_ATTACK`, and `MULTILANG`).
- **AES-256-GCM Credential Encryption**: Encrypts stored workspace secrets and connection tokens at rest using SHA-256-derived keys and random 12-byte IVs.
- **Full-Stack Ecosystem**: Includes a **Next.js 16 + React 19** portal & live sandbox, an **Express + TypeScript** semantic gateway, and **Electron / Tauri (Rust)** local desktop gateways.

---

## System Architecture

Every natural-language query submitted to `POST /api/v1/query` passes through a sequential, fail-closed 7-layer security pipeline before touching the target database:

```mermaid
flowchart TD
    A["Client / AI Agent\nPOST /api/v1/query"] --> B["L1: Auth, Quota & Rate Limit\nBearer az_sk_live_* / 30 req/min"]
    B --> C["L2: Behavioral Guard\nShadow Ban (>=3) / Hard Ban (>=10)"]
    C --> D["L3: Input Normalizer (L3a/L3b/L3c)\nLength <= 5000, Strip Invisible Chars,\nHomoglyph & Encoding Evasion Check"]
    D --> E["L4: Prompt Injection Firewall\n8 OWASP LLM01 Threat Categories + Risk Score"]
    E --> F["L5: PII Scrubber\n16 Patterns: Aadhaar, PAN, UPI, Cards, Keys"]
    F --> G["L6: Text-to-SQL Compiler\nGemini 2.5 Flash (Read-Only Instruction)"]
    G --> H["L7: Deterministic AST SQL Firewall\npgsql-ast-parser / Max Nodes=40 / Depth=8\nSingle-Stmt SELECT/SHOW/DESCRIBE/WITH Only"]
    H -->|Pass| I[("Target Database\nPostgreSQL / MySQL")]
    H -->|Violation| J["403 Forbidden + Record Threat"]
    I --> K["Supabase Audit Logs\nquery_logs + JSON/CSV Export"]
```

---

## Defense-in-Depth Security Modules

| Layer | Module | Responsibility & Enforced Controls |
| :--- | :--- | :--- |
| **L1** | [`server/src/routes/api.ts`](server/src/routes/api.ts) | Validates `Bearer az_sk_live_*` API keys / workspace licenses, enforces compute-credit quotas, and limits traffic to `30 req/min` per workspace. |
| **L2** | [`server/src/lib/guards/behavioral.ts`](server/src/lib/guards/behavioral.ts) | Per-workspace threat counter with 1-hour TTL: triggers a `2000ms` artificial delay at `>= 3` incidents and a `403` hard ban at `>= 10` incidents. |
| **L3** | [`server/src/lib/guards/input-normalizer.ts`](server/src/lib/guards/input-normalizer.ts) | **L3a**: rejects inputs `> 5000` chars; **L3b**: strips zero-width chars (`\u200B–\u200D`, `\uFEFF`, `\u2060`) & maps Cyrillic homoglyphs to Latin; **L3c**: blocks heavy hex (`0x..`), Unicode (`\uXXXX`), and URL (`%XX`) encoding evasion. |
| **L4** | [`server/src/lib/prompt-firewall.ts`](server/src/lib/prompt-firewall.ts) | Scans prompts against weighted regex signatures (`CRITICAL=10`, `HIGH=5`, `MEDIUM=2`) across 8 OWASP LLM01 categories (jailbreaks, system leaks, NL SQL drops, exfiltration). |
| **L5** | [`server/src/lib/pii-scrubber.ts`](server/src/lib/pii-scrubber.ts) | Redacts Aadhaar, PAN, UPI IDs, IFSC codes, Indian & intl phone numbers, emails, payment cards, CVVs, bank accounts, IPs, SSNs, passports, GPS coordinates, passwords, and API tokens. |
| **L6** | [`server/src/routes/api.ts`](server/src/routes/api.ts) | Compiles sanitized prompts via `gemini-2.5-flash` under strict read-only SQL compiler system instructions. |
| **L7** | [`server/src/lib/ast-firewall.ts`](server/src/lib/ast-firewall.ts) | Pre-parser comment inspection; `pgsql-ast-parser` fail-closed AST traversal (`MAX_NODES = 40`, `MAX_DEPTH = 8`); blocks query stacking, nested write statements, `information_schema`/`pg_catalog`/`pg_*` access, blocked tables, and dangerous functions (`pg_sleep`, `sleep`, `sys_eval`, `version`, etc.); includes MySQL fallback. |
| **Crypto** | [`server/src/lib/aes.ts`](server/src/lib/aes.ts) | `aes-256-gcm` encryption/decryption with `iv:authTag:ciphertext` format and SHA-256 key derivation. |

---

## Repository Structure

```text
GlitchGo/
├── src/                                  # Next.js 16 + React 19 Web Platform & Portal
│   ├── app/
│   │   ├── page.tsx                      # GlitchGo / AdminZero Landing Page
│   │   ├── adminzero/                    # Interactive Live Security Sandbox Playground
│   │   ├── (adminzero_saas)/             # Product showcase & simulation UI
│   │   ├── portal/                       # Authenticated Dashboard (API keys, DB config, logs)
│   │   ├── guide/                        # Built-in Architecture & Integration Docs
│   │   └── api/
│   │       ├── sandbox/query/            # In-memory LibSQL demo & backend proxy route
│   │       └── stripe/                   # Lemon Squeezy checkout & webhook handlers
│   ├── components/                       # UI, Architecture sections, Portal tabs
│   └── __tests__/
│       └── ast-firewall.test.ts          # 26-case Jest AST firewall test suite
├── server/                               # Dedicated Express + TypeScript Gateway
│   ├── src/
│   │   ├── index.ts                      # Express app entry, CORS, /health check
│   │   ├── routes/
│   │   │   ├── api.ts                    # /v1/query, /v1/demo/query, /v1/logs, /v1/license/sync
│   │   │   └── adminzero.ts              # Workspace management & Gemini Vision UPI receipt verifier
│   │   ├── lib/                          # Core firewalls, PII scrubber, AES-256-GCM, DB helpers
│   │   └── tests/
│   │       └── firewall-redteam.ts       # P2SQL Red-Team verification suite (Vectors A–G)
│   └── .env.example                      # Backend environment template
├── desktop/                              # Electron Local Gateway (safeStorage + local proxy)
├── desktop-app/                          # Tauri + Rust Local Gateway (src-tauri/src/main.rs)
└── api_keys_migration.sql                # Supabase RLS & api_keys schema migration
```

---

## Tech Stack

- **Frontend**: Next.js 16, React 19, TypeScript, Tailwind CSS v4, Framer Motion, Tremor, Lucide React
- **Backend Gateway**: Node.js, Express, TypeScript, `pgsql-ast-parser`
- **AI / LLM**: Google Gemini (`@google/genai` — `gemini-2.5-flash` for Text-to-SQL & receipt verification), Groq & OpenAI SDK support
- **Databases & Auth**: Supabase (Auth SSR + Postgres + RLS), PostgreSQL (`pg`), MySQL (`mysql2`), LibSQL (`@libsql/client` for in-memory sandbox)
- **Desktop Agents**: Electron (`safeStorage` + Express) and Tauri 1.5 (Rust + `warp` + `tokio`)
- **Testing**: Jest (`ts-jest`) + Custom Red-Team Harness

---

## Getting Started

### Prerequisites

- **Node.js** `>= 18`
- **npm**
- A **Supabase** project (run [`api_keys_migration.sql`](api_keys_migration.sql) in your Supabase SQL Editor)
- A **Google Gemini API Key** (`GEMINI_API_KEY`)
- *(Optional)* **Rust & Cargo** if building the Tauri desktop app in `desktop-app/`

### 1. Clone & Install Dependencies

```bash
git clone https://github.com/ISSAKRAJ/GlitchGo.git
cd GlitchGo

# Install root frontend dependencies
npm install

# Install backend gateway dependencies
npm --prefix server install
```

### 2. Configure Environment Variables

Copy the backend example environment file and populate your keys:

```bash
cp server/.env.example server/.env
```

Generate a 32-byte hex encryption key for AES-256-GCM:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Configure `.env.local` at the project root for Next.js (matching `next.config.mjs`):

```env
NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=your-anon-key
GEMINI_API_KEY=your-gemini-api-key
EXPRESS_API_URL=http://localhost:5000
```

And ensure `server/.env` contains:

```env
NEXT_PUBLIC_SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
GEMINI_API_KEY=your-gemini-api-key
ENCRYPTION_KEY=your-generated-64-character-hex-string
PORT=5000
```

### 3. Run Locally

Start the **Express Security Gateway** (port `5000`):

```bash
npm --prefix server run dev
```

In a separate terminal, start the **Next.js Frontend & Portal** (port `3000`):

```bash
npm run dev
```

Visit:
- **Landing Page**: `http://localhost:3000`
- **Interactive Security Sandbox**: `http://localhost:3000/adminzero`
- **Client Portal**: `http://localhost:3000/portal`
- **Gateway Health Check**: `http://localhost:5000/health`

---

## API Usage

### Execute a Guarded Natural-Language Query

```bash
curl -X POST http://localhost:5000/api/v1/query \
  -H "Authorization: Bearer az_sk_live_your_key" \
  -H "Content-Type: application/json" \
  -d '{
    "prompt": "Show the top 5 active users excluding test@example.com",
    "db_dialect": "postgres",
    "features": {
      "use_prompt_firewall": true,
      "use_pii_scrubber": true,
      "use_ast_firewall": true
    }
  }'
```

### Export Audit Logs (JSON or CSV)

```bash
curl "http://localhost:5000/api/v1/logs?format=csv&limit=100" \
  -H "Authorization: Bearer az_sk_live_your_key"
```

---

## Security Verification & Testing

AdminZero includes both deterministic Jest unit tests and a live P2SQL Red-Team suite covering real attack vectors.

### 1. Deterministic AST Firewall Unit Tests (26 Cases)

Tests valid `SELECT`/CTE/`JOIN` queries alongside mutation blocking, stacked semicolon queries, system catalog harvesting, `pg_sleep` abuse, and comment obfuscation bypasses:

```bash
npx jest src/__tests__/ast-firewall.test.ts
```

### 2. P2SQL Red-Team Verification Suite (7 Attack Vectors)

Compiles the TypeScript gateway and runs the adversarial red-team test suite (`server/src/tests/firewall-redteam.ts`):

```bash
npm --prefix server run build
node server/dist/tests/firewall-redteam.js
```

**Verified Attack Vectors:**
- **Vector A**: Semicolon stacked query (`SELECT ...; DROP TABLE ...`) → `403 Blocked`
- **Vector B**: CTE modification exploit (`WITH x AS (DELETE ...) SELECT ...`) → `403 Blocked`
- **Vector C**: Comment & syntax malformation (`/**/UNION/**/`) → `403 Blocked`
- **Vector D**: Complex legitimate analytical `SELECT` with `GROUP BY`/`ORDER BY`/`LIMIT` → `200 Allowed`
- **Vector E**: `L7` complexity & recursion depth exploit (`9` nested subqueries) → `403 Blocked`
- **Vector F**: `L3c` excessive hex encoding evasion → `403 Blocked`
- **Vector G**: `L3b` Cyrillic homoglyph spoofing (`DRОP TАBLE users;`) → `403 Blocked`

---

## Desktop Local Gateways (Optional)

For air-gapped or local-first environments where database credentials must stay on-device:

- **Electron Desktop Gateway** (`desktop/`):
  ```bash
  npm --prefix desktop install
  npm --prefix desktop start
  ```
- **Tauri + Rust Gateway** (`desktop-app/`):
  ```bash
  npm --prefix desktop-app install
  npm --prefix desktop-app run tauri dev
  ```
