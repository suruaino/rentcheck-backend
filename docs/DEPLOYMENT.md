# RENTCHECK DEPLOYMENT & CLIENT CONNECTION GUIDE

## 1. Production API Base URL

Both the web frontend and the mobile app use the same deployed API:

```
https://rentcheck-backend-y5po.onrender.com
```

All endpoints are prefixed with `/api`. Health check:

```
GET https://rentcheck-backend-y5po.onrender.com/api/health
-> 200 {"status":"ok","time":"..."}
```

## 2. Infrastructure

| Piece           | Value                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------- |
| App host        | Render (Free plan) — web service `rentcheck-backend`                                        |
| Region          | Frankfurt (EU Central)                                                                      |
| Database        | TiDB Cloud Serverless (MySQL compatible) — instance `rentcheck-db`, database `rentcheck_db` |
| Database region | AWS Frankfurt — same region as the app                                                      |
| TLS             | Required (`DB_SSL=true`), system CA verification                                            |
| Source          | Deploys automatically from GitHub `main` (suruaino/rentcheck-backend)                       |

## 3. Connecting the Web Frontend

- Call the base URL above with `fetch` / axios. No `/v1` suffix.
- CORS: the API only responds to origins listed in the `CLIENT_URLS`
  env var on Render (comma-separated). Currently allowed:
  - `http://localhost:3000` (local dev)
- When the frontend is hosted (Vercel, Netlify, etc.), add its URL to
  `CLIENT_URLS` on Render (e.g. `http://localhost:3000,https://myapp.vercel.app`)
  and redeploy. Until then, browser requests from the hosted origin
  will be blocked by CORS.

## 4. Connecting the Mobile App

- Use the same base URL. Native HTTP clients are not subject to CORS,
  so no configuration is needed on the API side.
- Store the JWT securely (Keystore / Keychain) and send it on every
  authenticated request.

## 5. Authentication Flow

1. Register:

   ```
   POST /api/auth/register
   Content-Type: application/json

   { "fullName": "Jane Doe", "email": "jane@example.com",
     "password": "min8characters", "role": "landlord" }
   ```

   Response `201` includes `data.token`, `data.otpRequired`, and
   `data.devOtp` (development only — see section 7).

2. Verify the OTP (only while `devOtp` is exposed, otherwise read it
   from the email):

   ```
   POST /api/auth/verify-otp
   { "email": "jane@example.com", "otp": "123456" }
   ```

3. Login (returns `data.token`):

   ```
   POST /api/auth/login
   { "email": "jane@example.com", "password": "min8characters" }
   ```

4. Send the token on every protected route:

   ```
   Authorization: Bearer <token>
   ```

Quick verification calls:

```
GET /api/auth/me        -> current user profile
GET /api/properties     -> list properties (requires token)
```

## 6. Environment Variables (Render)

Set under the service's Environment tab. Current values:

| Variable                                                  | Purpose                                      |
| --------------------------------------------------------- | -------------------------------------------- |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | TiDB Cloud connection                        |
| `DB_SSL`                                                  | `true` — required for TiDB (TLS)             |
| `JWT_SECRET`, `JWT_EXPIRES_IN`                            | Token signing (`1d`)                         |
| `CLIENT_URLS`                                             | Comma-separated allowed CORS origins         |
| `RESEND_API_KEY`, `RESEND_FROM_EMAIL`                     | Transactional email (test mode)              |
| `NODE_ENV`                                                | `development` — exposes `devOtp` (see below) |
| `TZ`                                                      | `Africa/Lagos`                               |
| `REMINDER_HOUR`, `CRON_ENABLED`, `RENEWAL_WINDOW_DAYS`    | In-process reminder cron                     |

`PORT` is injected by Render — do not set it.

## 7. Important Notes

- **`devOtp`**: while `NODE_ENV=development` on Render, register/login
  responses include the OTP directly (`data.devOtp`) so teammates can
  log in without email access. Resend is in test mode (only
  `faithoniwon911@gmail.com` receives mail). Before real users sign up:
  set `NODE_ENV=production` and verify a real sending domain.
- **Free tier spin-down**: the Render free instance sleeps after
  inactivity; first request after idle takes ~30-60s. The 7am reminder
  cron runs in-process and can be skipped if the instance is asleep.
- **Database password**: TiDB shows the root password only once at
  generation. It lives in Render's env vars; rotate it in TiDB Cloud
  settings if lost.
- **Schema**: `database/schema.sql` is the single source of truth.
  TiDB cannot run the section 13 stored procedure — a fresh database
  only needs the `CREATE TABLE` statements.
