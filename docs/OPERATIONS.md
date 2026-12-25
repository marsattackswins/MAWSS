# MAWS Operations Guide

This document covers environment variables, configuration schema, secrets handling, circuit breakers, rate limits, logging/metrics, backup/restore, and incident response procedures.

## Production first-start checklist

Complete every item before the first production start. The database migration
is one-way and the key permissions are set outside this repository, so a missed
step is expensive to undo once the server has started.

### Required environment

- `MAWS_ENV=production`; `MAWS_ENABLE_REVERSE` must be unset or `false`.
- `MAWS_OPERATOR_AUTH` in `<hex salt>:<hex scrypt hash>` format, generated with
  `npm run gen-operator-auth`.
- `MAWS_BINANCE_PRODUCTION_API_KEY` and `MAWS_BINANCE_PRODUCTION_API_SECRET`.
  Do not also set a conflicting legacy `MAWS_BINANCE_API_KEY`/
  `MAWS_BINANCE_API_SECRET` pair: startup fails closed with
  `MAWS_PROFILE_CONFIGURATION_INVALID`.
- All nine risk limits, explicitly, as positive finite numbers; production
  startup names any that are missing:
  - `MAWS_RISK_MAX_ORDER_NOTIONAL`
  - `MAWS_RISK_MAX_GROSS_EXPOSURE`
  - `MAWS_RISK_MAX_OPEN_ORDERS`
  - `MAWS_RISK_MAX_OPEN_POSITIONS`
  - `MAWS_RISK_DAILY_LOSS_PCT`
  - `MAWS_RISK_PRICE_COLLAR_PCT`
  - `MAWS_RISK_MAX_LEVERAGE`
  - `MAWS_RISK_MAX_MARGIN_RATIO`
  - `MAWS_RISK_MIN_LIQ_DISTANCE_PCT`

### Optional

- `MAWS_HEALTH_TOKEN`: read-only token for `/api/health`, `/api/health/broker`,
  `/api/admin/health`, and `/api/admin/metrics`.
- `MAWS_EMERGENCY_TOKEN`: separate token that can only authorize emergency
  flatten. Both tokens must be at least 32 characters and differ from each
  other and from the operator password.

### Network and exchange

- Behind nginx, set `MAWS_TRUST_PROXY=true`. The proxy must overwrite
  `X-Forwarded-For` with `$remote_addr` and must be the only ingress; otherwise
  every client shares the same login rate-limit key.
- Bind Node to loopback and let nginx own the public interface: `HOSTNAME=127.0.0.1`
  for the standalone server and `MAWS_SUPERVISOR_BIND=127.0.0.1` so the
  supervisor's port takeover is not exposed. Do not bind `0.0.0.0` on a public host.
- Restrict the Binance API key to the server's egress IP and disable withdrawals
  on that key.

### Local dev convenience mode

`npm run dev` only: the launcher binds `127.0.0.1:3000` and sets `MAWS_LOCAL_DEV=1`
with `MAWS_LOCAL_DEV_BIND=127.0.0.1`. It is not a configuration file setting and
it is never enabled by Docker, systemd, the supervisor, or e2e. When active, and
only when the `Host` header is exactly `localhost:3000` or `127.0.0.1:3000`, the
chart shell and public-data proxies (`/api/binance/ticker`, `klines`, `symbols`,
`/api/logo`, news, calendar) answer without a session. The shared outbound
Binance budget and the 429/418 cooldown still apply. Every account route —
`/api/live/*` except the unauthenticated `GET /api/live/state` status stub,
`/api/admin/*`, `/admin`, orders, cancel, protect, flatten, profile switch and
disconnect — still requires a valid session, CSRF, and Origin/Host checks.

A marker on any non-loopback bind is refused at startup rather than downgraded
silently. Do not set it in a deployment; production deployments never run
`scripts/dev.mjs`.

### Data safety

- Back up `.maws/` (the database plus its `-wal`/`-shm` sidecars) before the
  first start. Migrations are one-way: there is no down migration, and rollback
  means restoring that backup.
- Do not run two AI tools on this repository at the same time. Concurrent agents
  can interleave file writes, commits, and database migrations.

## Environment Variables

### Required Variables

#### MAWS_ENV
**Description**: Trading configuration selection, not attachment authorization
**Values**: `testnet` | `production`
**Default**: `testnet`
**Purpose**: Selects configuration and unambiguous legacy-credential mapping. The operator explicitly selects the attached profile from the UI.

- **Testnet** (`testnet`): Binance Futures Demo, REST `demo-fapi.binance.com` and WebSocket `demo-fstream.binance.com`.
- **Live** (`production`): Binance production, REST `fapi.binance.com` and WebSocket `fstream.binance.com`; explicit confirmation and Live safety checks are required before attachment.

Both profiles may be unconfigured. Every cold start is **Disconnected**, with no active profile, private stream, or broker manager. Configured credentials, saved preferences, login, hydration, and health polling never authorize attachment or execution. Disconnected is the absence of an attachment, not a third trading mode. Authenticated charts continue using public data.

Retired `local`, `shadow`, and `paper` selections fail with actionable migration errors; they are never silently converted.

#### MAWS_DEFAULT_PROFILE
**Description**: Optional preferred profile metadata
**Values**: `binance-testnet` | `binance-production`
**Default**: `binance-testnet`
**Purpose**: Optional metadata for deployments that want to label a preferred profile. It does not select or switch the active runtime; the UI profile chooser is authoritative after startup.

#### MAWS_OPERATOR_AUTH
**Description**: Operator credential for authentication
**Format**: `<hex salt>:<hex scrypt hash>`
**Required**: Every normal launch, including keyless development and disconnected operation
**Purpose**: Real password-based operator login. Only the explicit `npm run dev -- --throwaway` launcher generates a disposable credential; it does not bypass authentication.

**Generate with**:
```bash
npm run gen-operator-auth
```

#### Profile-specific Binance credentials
The server keeps Testnet and Production credentials separate so the UI can switch profiles without changing `.env.local` or restarting the server:

| Profile | API key | API secret |
|---|---|---|
| `binance-testnet` | `MAWS_BINANCE_TESTNET_API_KEY` | `MAWS_BINANCE_TESTNET_API_SECRET` |
| `binance-production` | `MAWS_BINANCE_PRODUCTION_API_KEY` | `MAWS_BINANCE_PRODUCTION_API_SECRET` |

A key and secret must be supplied together. Missing values leave that profile
unconfigured; credentials are never copied between profiles. Configuration,
attachment, and execution permission are separate. Explicit attachment does not
automatically enable submissions; the operator must enable execution. Health,
stream, account, reconciliation, position-mode, freeze, kill-switch, and risk gates
still block unsafe submissions. Withdrawal permission MUST be disabled, and none
of these variables may use a `NEXT_PUBLIC_` prefix.

#### Legacy Binance credentials
`MAWS_BINANCE_API_KEY` and `MAWS_BINANCE_API_SECRET` remain supported during
migration. They apply only to the profile mapped from `MAWS_ENV`:

- `testnet` -> `binance-testnet`
- `production` -> `binance-production`

If legacy and selected profile-specific credentials are both supplied and differ,
startup fails closed with `MAWS_PROFILE_CONFIGURATION_INVALID`. Legacy
credentials do not populate an unrelated profile and never authorize automatic
attachment. Prefer the separate profile-specific variables.

### Optional Variables

#### MAWS_DB_PATH
**Description**: SQLite database file path
**Default**: `.maws/maws.db`
**Purpose**: Location of persistent state storage

#### MAWS_ALLOWED_ORIGIN
**Description**: Exact origin allowed for browser requests
**Format**: `https://terminal.example.com`
**Purpose**: CSRF protection via origin validation

#### MAWS_TRUST_PROXY
**Description**: Trust reverse proxy headers
**Values**: `true` | `false`
**Default**: `false`
**Purpose**: Enable when reverse proxy strips forwarding headers

Set `MAWS_TRUST_PROXY=true` when MAWS is behind the provided nginx reverse
proxy. That configuration overwrites `X-Forwarded-For` with `$remote_addr`
before forwarding requests to MAWS. Without trusted proxy configuration,
MAWS uses the shared IP key `direct`; consequently, failed logins from one
client can consume the same five-attempt login limit used by every client for
up to 15 minutes. Do not enable proxy trust unless the proxy is the sole
ingress and overwrites inbound forwarding headers.

#### MAWS_BACKUP_KEY
**Description**: AES-256 key for encrypted backups
**Format**: 64 hex characters (32 bytes)
**Purpose**: Encrypt/decrypt database backups

**Generate with**:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```


#### MAWS_HEALTH_TOKEN
**Description**: Read-only token for monitoring endpoints
**Format**: At least 32 characters; must differ from the emergency token and operator password
**Purpose**: External monitoring without session authentication

**Usage**: Send via `x-maws-health-token` header (never in URLs). It is accepted only by `/api/health`, `/api/health/broker`, `/api/admin/health`, and `/api/admin/metrics`; token-authorized responses contain health status or non-trading process metrics only. It cannot access trading/account details or authorize any mutation.

#### MAWS_EMERGENCY_TOKEN
**Description**: Optional alternative credential for emergency flatten only
**Format**: At least 32 characters; must differ from the health token and operator password
**Purpose**: Authorize `POST /api/live/emergency/flatten` when an operator session is unavailable

**Usage**: Send via `x-maws-emergency-token`. It grants no access to health, account, position, order, admin, or other mutation endpoints. Failed token attempts are rate-limited per client IP. Never put either token in URLs or logs.

#### MAWS_ALERT_WEBHOOK_URL
**Description**: Out-of-band webhook alert URL
**Format**: URL (Discord, Slack, PagerDuty, or JSON POST)
**Purpose**: Alerts on fills, freezes, stream failures

### Tuning Variables

#### MAWS_PROTECTION_PENDING_MAX_AGE_MS
**Description**: Maximum age of an interrupted protective-order replacement eligible for automatic recovery
**Default**: `120000` (2 minutes)
**Purpose**: Reconciliation restores only recent `PENDING_REPLACE` protection intents. Older pending intents are left unprotected and alerted; they are never automatically restored.

#### MAWS_RECV_WINDOW_MS
**Description**: Binance API receive window
**Default**: `5000`
**Purpose**: Time window for valid API signatures

#### MAWS_RATE_INTERNAL_PER_MIN
**Description**: Internal rate limit per minute
**Default**: `300`
**Purpose**: Coarse ceiling on internal broker REST requests. It sits far above
the burst a single order/protect/close needs so it never delays the operator;
the effective throttle is exchange-driven backpressure (X-MBX-USED-WEIGHT /
order-count), which reacts long before Binance's 2400 weight/min and
1200 order/min limits. A low value here (e.g. 60) throttles every order step to
~1 request/second and makes TP/SL edits take several seconds.

#### MAWS_RECON_INTERVAL_MS
**Description**: Reconciliation interval
**Default**: `60000` (60 seconds)
**Purpose**: Automatic reconciliation frequency

#### MAWS_LEASE_TTL_MS
**Description**: Listen key lease TTL
**Default**: `60000` (60 seconds)
**Purpose**: Binance listen key renewal interval

### Risk Limit Variables

All nine variables below must be explicitly configured with positive finite
values when `MAWS_ENV=production` or when attaching the Production profile.
Production startup or profile attachment fails with the names of any missing
variables. Testnet continues to use the documented defaults when these values are
omitted.

#### MAWS_RISK_MAX_ORDER_NOTIONAL
**Description**: Maximum order notional value (USD)
**Default**: `50`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Reject orders exceeding this notional

#### MAWS_RISK_MAX_GROSS_EXPOSURE
**Description**: Maximum gross exposure (USD)
**Default**: `100`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Limit total position exposure

#### MAWS_RISK_MAX_OPEN_ORDERS
**Description**: Maximum open orders count
**Default**: `10`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Limit concurrent open orders

#### MAWS_RISK_MAX_OPEN_POSITIONS
**Description**: Maximum open positions count
**Default**: `3`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Limit concurrent open positions

#### MAWS_RISK_DAILY_LOSS_PCT
**Description**: Daily loss limit percentage
**Default**: `50`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Stop trading after daily loss percentage

#### MAWS_RISK_PRICE_COLLAR_PCT
**Description**: Price collar percentage
**Default**: `5`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Reject orders with prices outside collar

#### MAWS_RISK_MAX_LEVERAGE
**Description**: Maximum leverage allowed for risk-increasing orders
**Default**: `10`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Reject orders or leverage changes above this cap. Reduce-only, close,
and emergency-close paths do not change leverage and are exempt from risk checks.
Risk-increasing orders must provide a leverage at or below this cap or have a
known, cached per-symbol leverage that is within the cap; unknown leverage is
rejected rather than assumed.

#### MAWS_RISK_MAX_MARGIN_RATIO
**Description**: Maximum maintenance-margin / margin-balance ratio (decimal ratio, not percentage)
**Default**: `0.5` (50%)
**Production**: Required explicitly; must be positive finite number
**Purpose**: Reject new risk-increasing orders when maintenance margin divided
by margin balance exceeds this threshold. Equality passes; values above it fail.

#### MAWS_RISK_MIN_LIQ_DISTANCE_PCT
**Description**: Minimum mark-price distance from liquidation price (percentage)
**Default**: `5`
**Production**: Required explicitly; must be positive finite number
**Purpose**: Reject new risk-increasing orders if any open position is closer
than this percentage to liquidation. Equality passes; values below it fail.
Choose a wider buffer when appropriate for the instrument, leverage, and
strategy; the default is not a guarantee against liquidation.

Choose `MAWS_RISK_MAX_LEVERAGE` and `MAWS_RISK_MIN_LIQ_DISTANCE_PCT` together.
Higher leverage generally reduces the distance to liquidation, so an otherwise
valid position at the leverage cap can be rejected by the minimum-distance
guard. Calibrate both values for the symbols and maintenance-margin tiers you
trade; neither setting guarantees that liquidation cannot occur.

The daily loss guard uses realized P&L from the durable fills log since UTC
midnight plus the sum of open-position unrealized P&L from mark-derived
positions. The manager treats unrealized P&L as fresh only when the account
snapshot is within `MAWS_RISK_DATA_MAX_AGE_MS` and every open position has
exchange-mark-derived P&L updated within 10 seconds. Fill-time fallback,
missing, non-finite, or stale data rejects risk-increasing orders; reduce-only,
close, and emergency-close orders remain available. The existing realized-only
daily-loss limit remains independently enforced in addition to the combined
realized-plus-unrealized loss limit.

Margin health uses `totalMaintMargin` and `totalMarginBalance` from the existing
account snapshot; no additional exchange request is made. Position mark and
liquidation prices come from the existing position-risk snapshot and mark-price
updates. The margin snapshot must be within `MAWS_RISK_DATA_MAX_AGE_MS`; open
position marks must be exchange-derived and no more than 10 seconds old. Missing
or stale data fails closed for risk-increasing orders while positions are open.
Zero or missing liquidation prices are treated as not applicable. With no open
positions, both margin-health checks pass without requiring those values.
Reduce-only, close-position, `isClose`, and emergency-close orders remain
exempt so they can reduce risk.

### Binance Conditional Algo Orders

`STOP_MARKET` and `TAKE_PROFIT_MARKET` orders use Binance's USDⓈ-M Algo Order
API (`POST/DELETE /fapi/v1/algoOrder`, `GET /fapi/v1/openAlgoOrders`, and
`DELETE /fapi/v1/algoOpenOrders`). They are not submitted or discovered through
the standard `/fapi/v1/order` and `/fapi/v1/openOrders` endpoints. The server
maps `triggerPrice` and `clientAlgoId` into its normalized live-order state;
`ALGO_UPDATE` events are followed by REST refreshes before protection decisions.

Close-position TP/SL algo orders do not add gross exposure and bypass the
risk-increasing-order checks, so they cannot block their own placement. They do
count toward the open-order count used to gate later risk-increasing orders.
Standalone quantity-based conditional orders are risk-checked and count toward
that cap.

HTTP 429 responses are returned to the operation only after one bounded wait
using `Retry-After` (maximum 30 seconds); the order service then follows its
normal definite-rejection/rollback path without a blind retry. HTTP 418 pauses
all Binance REST requests until the supplied `Retry-After` period expires. If a
418 response has no usable `Retry-After`, the pause remains latched; confirm the
exchange ban has expired before restarting MAWS. The service marks affected
protection UNPROTECTED and emits a high-severity alert rather than retrying.
Binance error `-4120` is surfaced as a high-severity Algo API configuration
error.

### Circuit Breaker Variables

#### Binance REST API Breaker

**MAWS_CB_REST_FAILURE_THRESHOLD**
**Description**: Failures before opening circuit
**Default**: `5`

**MAWS_CB_REST_FAILURE_WINDOW_MS**
**Description**: Time window for failure counting
**Default**: `60000` (60 seconds)

**MAWS_CB_REST_RECOVERY_TIMEOUT_MS**
**Description**: Time before attempting recovery
**Default**: `30000` (30 seconds)

**MAWS_CB_REST_SUCCESS_THRESHOLD**
**Description**: Successes needed to close circuit
**Default**: `2`

#### WebSocket Stream Breaker

**MAWS_CB_STREAM_FAILURE_THRESHOLD**
**Description**: Failures before opening circuit
**Default**: `3`

**MAWS_CB_STREAM_FAILURE_WINDOW_MS**
**Description**: Time window for failure counting
**Default**: `300000` (5 minutes)

**MAWS_CB_STREAM_RECOVERY_TIMEOUT_MS**
**Description**: Time before attempting recovery
**Default**: `60000` (60 seconds)

**MAWS_CB_STREAM_SUCCESS_THRESHOLD**
**Description**: Successes needed to close circuit
**Default**: `1`

#### Reconciliation Breaker

**MAWS_CB_RECON_FAILURE_THRESHOLD**
**Description**: Failures before opening circuit
**Default**: `3`

**MAWS_CB_RECON_FAILURE_WINDOW_MS**
**Description**: Time window for failure counting
**Default**: `600000` (10 minutes)

**MAWS_CB_RECON_RECOVERY_TIMEOUT_MS**
**Description**: Time before attempting recovery
**Default**: `120000` (120 seconds)

**MAWS_CB_RECON_SUCCESS_THRESHOLD**
**Description**: Successes needed to close circuit
**Default**: `2`

### External Service Variables

#### FINNHUB_API_KEY
**Description**: Finnhub API key for market news
**Format**: String (from https://finnhub.io/register)
**Purpose**: Fetch market news data

## Configuration Schema

The complete configuration schema is defined in `lib/server/env/config.ts`:

```typescript
interface EnvConfig {
  // Startup context and active profile identity
  env: MawsEnv;                    // local|testnet|shadow|production
  brokerType: BrokerType;          // binance
  defaultProfile: ProfileId;       // optional metadata; UI switches at runtime
  activeProfileId: ProfileId|null;  // null for internal shadow mode
  profiles: ProfileRegistry;        // server-only credentials and endpoints

  // Database
  dbPath: string;                  // Database file path

  // Authentication
  operatorAuth: string | null;     // Operator credential
  allowedOrigin: string | null;    // CORS origin
  trustProxy: boolean;             // Proxy trust mode

  // Backup
  backupKey: Buffer | null;        // Backup encryption key

  // Execution
  healthToken: string | null;      // Health check token

  // Broker Credentials (legacy active aliases retained for compatibility)
  binanceApiKey: string | null;
  binanceApiSecret: string | null;

  // Tuning
  recvWindowMs: number;
  rateInternalPerMin: number;
  reconIntervalMs: number;
  leaseTtlMs: number;

  // Alerts
  alertWebhookUrl: string | null;

  // Risk Limits
  risk: {
    maxOrderNotionalUsd: number;
    maxGrossExposureUsd: number;
    maxOpenOrders: number;
    maxOpenPositions: number;
    dailyLossPct: number;
    priceCollarPct: number;
  };

  // Circuit Breakers
  circuitBreaker: {
    // REST API breaker
    restFailureThreshold: number;
    restFailureWindowMs: number;
    restRecoveryTimeoutMs: number;
    restSuccessThreshold: number;

    // WebSocket stream breaker
    streamFailureThreshold: number;
    streamFailureWindowMs: number;
    streamRecoveryTimeoutMs: number;
    streamSuccessThreshold: number;

    // Reconciliation breaker
    reconFailureThreshold: number;
    reconFailureWindowMs: number;
    reconRecoveryTimeoutMs: number;
    reconSuccessThreshold: number;
  };
}
```

## Secrets Handling

### Principles

1. **Never commit secrets**: All secrets in environment variables only
2. **Fail closed**: Missing or invalid secrets cause startup failure
3. **Environment isolation**: Different credentials per environment
4. **Minimal permissions**: Broker credentials have withdrawal disabled
5. **Regular rotation**: Rotate API keys and passwords regularly

### Secret Storage

#### Environment Variables
- Store in `.env` file (gitignored)
- Use `.env.example` as template
- Never commit `.env` to version control

#### Database
- SQLite file with mode 0600 (owner read/write only)
- Encrypted backups with AES-256
- No secrets in database

#### Session Storage
- Sessions stored in SQLite
- Session IDs are random UUIDs
- CSRF tokens are random strings

### Secret Generation

#### Operator Password
```bash
npm run gen-operator-auth
```
Output: `<hex salt>:<hex scrypt hash>`

#### Backup Key
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Output: 64 hex characters

#### Health Token
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```
Output: 64 hex characters

### Secret Rotation

#### Binance API Keys
1. Generate new keys in Binance dashboard
2. Update environment variables
3. Restart MAWS service
4. Revoke old keys after verification

#### Operator Password
1. Generate new hash with `npm run gen-operator-auth`
2. Update `MAWS_OPERATOR_AUTH`
3. Restart MAWS service
4. All existing sessions are invalidated

#### Backup Key
1. Generate new key
2. Update `MAWS_BACKUP_KEY`
3. Create new backup with new key
4. Delete old backups (or re-encrypt)

## Circuit Breakers

### Overview

MAWS uses three independent circuit breakers for failure isolation:

1. **REST API Breaker**: Protects against Binance REST API failures
2. **WebSocket Stream Breaker**: Protects against WebSocket connection failures
3. **Reconciliation Breaker**: Protects against reconciliation failures

### Circuit Breaker States

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: Failure threshold reached
    Open --> HalfOpen: Recovery timeout elapsed
    HalfOpen --> Closed: Success threshold reached
    HalfOpen --> Open: Any failure
    Closed --> Closed: Success (cleanup old failures)
```

### REST API Breaker

**Purpose**: Protect against Binance REST API failures

**Configuration**:
- Failure threshold: 5 failures in 60 seconds
- Recovery timeout: 30 seconds
- Success threshold: 2 consecutive successes

**Protected Operations**:
- Order submission
- Order cancellation
- Position close
- Protect position (TP/SL)
- Account queries
- Order queries

**Behavior**:
- Opens after 5 failures in 60s
- Rejects all REST API calls when open
- Attempts recovery after 30s
- Closes after 2 consecutive successes

### WebSocket Stream Breaker

**Purpose**: Protect against WebSocket connection failures

**Configuration**:
- Failure threshold: 3 failures in 5 minutes
- Recovery timeout: 60 seconds
- Success threshold: 1 success

**Protected Operations**:
- WebSocket connection establishment
- Listen key renewal
- Stream message processing

**Behavior**:
- Opens after 3 failures in 5min
- Rejects reconnection attempts when open
- Attempts recovery after 60s
- Closes after 1 successful connection

### Reconciliation Breaker

**Purpose**: Protect against reconciliation failures

**Configuration**:
- Failure threshold: 3 failures in 10 minutes
- Recovery timeout: 120 seconds
- Success threshold: 2 consecutive successes

**Protected Operations**:
- Manual reconciliation
- Automatic reconciliation

**Behavior**:
- Opens after 3 failures in 10min
- Rejects reconciliation when open
- Attempts recovery after 120s
- Closes after 2 consecutive successes

### Circuit Breaker Monitoring

#### Check Circuit Status
```bash
curl -H "Cookie: maws_session=..." \
  http://localhost:3000/api/admin/circuits
```

#### Response
```json
{
  "env": "testnet",
  "circuits": {
    "binance-rest": {
      "state": "closed",
      "failureCount": 0,
      "totalCalls": 100,
      "totalFailures": 2,
      "totalRejections": 0
    }
  },
  "openCircuits": [],
  "hasOpenCircuits": false
}
```

### Circuit Breaker Recovery

#### Automatic Recovery
Circuit breakers automatically attempt recovery based on configured timeouts. No manual intervention required.

#### Manual Reset (Emergency)
Use with caution - only when you're certain the underlying issue is resolved.

```bash
# This endpoint may not be exposed in production
# Check code for availability
curl -X POST -H "Cookie: maws_session=..." \
  http://localhost:3000/api/admin/circuits/reset
```

## Rate Limits

### Authentication Rate Limits

#### Login Endpoint
- **Limit**: 5 attempts per 5 minutes per IP
- **Purpose**: Prevent brute force attacks
- **Response**: 429 Too Many Requests

#### Session Validation
- **Limit**: 120 requests per minute per session
- **Purpose**: Prevent session abuse
- **Response**: 429 Too Many Requests

### Trading API Rate Limits

#### Order Submission
- **Limit**: 60 requests per minute per session
- **Purpose**: Prevent order spam
- **Response**: 429 Too Many Requests

#### Other Live Trading Endpoints
- **Limit**: 120 requests per minute per session
- **Purpose**: General API protection
- **Response**: 429 Too Many Requests

### Admin API Rate Limits

#### Metrics Endpoint
- **Limit**: 60 requests per minute per session
- **Purpose**: Prevent metrics abuse
- **Response**: 429 Too Many Requests

#### Health Endpoints
- **Limit**: 120 requests per minute per session
- **Purpose**: Allow frequent health checks
- **Response**: 429 Too Many Requests

### Market Data Rate Limits

#### Public Endpoints
- **Limit**: 300 requests per minute per IP
- **Purpose**: Prevent abuse of public endpoints
- **Response**: 429 Too Many Requests

### Binance API Rate Limits

MAWS respects Binance API rate limits internally:

- **REST API**: 2400 requests per minute (weight-based)
- **WebSocket**: No explicit limit (connection-based)
- **Order Rate**: 100 orders per 10 seconds per symbol

MAWS implements internal rate limiting to stay within Binance limits.

## Logging

### Log Levels

- **error**: Critical errors requiring immediate attention
- **warn**: Warning conditions that should be investigated
- **info**: Normal operational messages
- **debug**: Detailed debugging information

### Log Locations

- **Console**: Standard output/stderr
- **File**: Not currently implemented (future enhancement)
- **Audit**: Security-relevant events in database

### Audit Log

The audit log captures security-relevant events:

```typescript
// Audit events
audit("operator", "login.success", { secure: true }, ip);
audit("operator", "order.ui.accepted", { symbol, clientOrderId }, ip);
audit("system", "circuit_breaker.opened", { circuit: "binance-rest" });
audit("system", "recon.drift_detected", { driftCount: 5 });
```

**Audit Event Types**:
- Authentication events (login, logout, session revocation)
- Order events (submission, cancellation, rejection)
- Risk events (limit breaches, freezes)
- Circuit breaker events (state changes)
- Reconciliation events (drift detection)
- System events (startup, shutdown)

### Log Rotation

Currently not implemented. Logs go to stdout/stderr and are managed by the service manager (systemd, Docker, etc.).

### Log Analysis

#### View Logs (systemd)
```bash
sudo journalctl -u maws -f
```

#### View Logs (Docker)
```bash
docker logs -f maws
```

#### Filter for Errors
```bash
sudo journalctl -u maws | grep ERROR
```

#### Filter for Audit Events
```bash
sudo journalctl -u maws | grep audit
```

## Metrics

### Metric Types

#### Counters
Monotonically increasing values:
- `order.submitted` - Total orders submitted
- `order.filled` - Total orders filled
- `order.canceled` - Total orders canceled
- `order.rejected` - Total orders rejected
- `fill.received` - Total fills received
- `api.request` - Total API requests
- `api.error` - Total API errors
- `ws.message_received` - Total WebSocket messages
- `ws.reconnect` - Total WebSocket reconnections
- `recon.run` - Total reconciliation runs
- `recon.drift_detected` - Total drift detections
- `risk.limit_breach` - Total risk limit breaches
- `freeze.triggered` - Total freeze triggers

#### Gauges
Current values:
- `gauge.open_orders` - Current open orders count
- `gauge.open_positions` - Current open positions count
- `gauge.gross_exposure_usd` - Current gross exposure
- `gauge.balance_usd` - Current account balance
- `gauge.ws_last_event_age_ms` - Time since last WebSocket event

#### Histograms
Distributions with percentiles:
- `order.submission_duration_ms` - Order submission latency
- `api.latency_ms` - API call latency
- `fill.slippage_bps` - Fill slippage in basis points
- `ws.lag_ms` - WebSocket message lag
- `recon.duration_ms` - Reconciliation duration

#### Events
Timestamped log entries:
- Order events
- Fill events
- Position events
- Reconciliation events
- Stream events
- Freeze events
- Error events
- System events

### Metrics Collection

Metrics are collected in-memory and accessible via:

```bash
curl -H "Cookie: maws_session=..." \
  http://localhost:3000/api/admin/metrics
```

**Response**:
```json
{
  "timestamp": 1234567890000,
  "uptime_seconds": 3600,
  "pnl_24h": {
    "unrealizedPnl": 50.00,
    "realizedPnl": -10.00
  },
  "counters": {
    "order.submitted": 100,
    "order.filled": 95
  },
  "gauges": {
    "gauge.open_orders": 3,
    "gauge.balance_usd": 5000.00
  },
  "histograms": {
    "api.latency_ms": {
      "count": 1000,
      "avg": 50,
      "p50": 45,
      "p95": 100,
      "p99": 200
    }
  },
  "recent_events": [...]
}
```

### Metrics Retention

- **Counters/Gauges**: Retained indefinitely (until reset)
- **Histograms**: Last 1000 samples
- **Events**: Last 100 events

### Metrics Export

Currently metrics are only available via API. Future enhancements may include:
- Prometheus export format
- StatsD export
- Custom metrics backends

## Backup and Restore

### Backup Creation

#### Automatic Backups
The application backup scheduler invokes `createEncryptedBackup()` from
`lib/server/db/backup.ts` through `instrumentation.ts` when a backup key is configured.
If an external scheduler is used, invoke the deployment’s supported application backup
entry point; this repository does not ship a standalone `scripts/backup.mjs` command.

#### Manual Backup
The repository does not ship a standalone `scripts/backup.mjs` command. Backups are
created by the server backup service in `lib/server/db/backup.ts` (normally through
`instrumentation.ts`) and require `MAWS_BACKUP_KEY`. Do not copy the live SQLite file
while MAWS is running; use the SQLite backup API path so WAL state is included.

**Requirements**:
- `MAWS_BACKUP_KEY` must be set to 64 hex characters
- Database must be accessible
- The resulting `.db.enc` file must pass the restore dry run

**Output**:
- Backup file: `.maws/backups/maws-<timestamp>.db.enc`
- Encrypted with AES-256-GCM

### Backup Storage

**Location**: `.maws/backups/`

**Naming**: `<timestamp>.db.enc`

**Retention**: The backup service keeps the newest seven encrypted backups; apply any
additional off-host retention policy separately.

### Restore Procedure

#### Dry Run (Verify)
```bash
node scripts/restore-backup.mjs .maws/backups/<file>.db.enc --dry-run
```

#### Actual Restore
```bash
node scripts/restore-backup.mjs .maws/backups/<file>.db.enc
```

**Requirements**:
- `MAWS_BACKUP_KEY` must match the key used for backup
- MAWS service should be stopped during restore

**Process**:
1. Stop MAWS service
2. Run restore command
3. Start MAWS service
4. Verify data integrity

### Profile-Scoped Database Migration

The browser profile selector is enabled for authenticated operators. Server-side profile switching is protected by the live profile API and coordinator. The profile-scoped schema migration separates
Testnet and Live persistence; the retired `paper` and `shadow` keys remain as legacy DB keys for historical data only. Existing rows without
provenance are preserved under `profile_id = 'legacy-unknown'`; MAWS never classifies them
from the current environment, credentials, symbols, timestamps, or IDs. Quarantined rows
are excluded from active live queries, risk checks, P&L, reconciliation, health, selected
profile history, and execution decisions.

Do not migrate the real database in place. The operator procedure is:

1. Stop MAWS and confirm no process has the database open.
2. Back up the database and WAL/SHM files if present.
3. Verify the encrypted backup with `node scripts/restore-backup.mjs <backup>.db.enc --dry-run`.
4. Copy the database, including its WAL/SHM state when present, to a staging path.
5. Run the normal MAWS migration against the copy using its staging `MAWS_DB_PATH`.
6. Run `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, schema/constraint checks,
   row-count checks, and `legacy-unknown` quarantine-count checks on the copy.
7. Promote only the verified copy; do not overwrite the original until all checks pass.
8. Keep the original database and verified backup until the promoted copy is trusted.
9. If validation fails, discard the staging copy and restore the original or verified backup.

There is no down migration. Rollback means stopping MAWS and restoring the original
database or a verified backup. No orders are cancelled and no positions are flattened by
this migration.

### Backup Encryption

**Algorithm**: AES-256-GCM

**Key**: 64 hex characters (32 bytes) from `MAWS_BACKUP_KEY`

**Security**:
- Key never stored in backup file
- Key never logged
- Key required for restore

### Backup Verification

#### Verify Backup Integrity
```bash
# Dry run will verify decryption without restoring
node scripts/restore-backup.mjs .maws/backups/<file>.db.enc --dry-run
```

#### Verify After Restore
1. Check health endpoint: `GET /api/health`
2. Verify account balance matches expected
3. Verify positions match expected
4. Verify recent orders are present

## Incident Response

### Severity Levels

#### P0 - Critical
- System completely down
- Orders not executing
- Unusual position state
- Data corruption

#### P1 - High
- Degraded performance
- Partial service outage
- Circuit breakers open
- Reconciliation failures

#### P2 - Medium
- Single endpoint failures
- High error rates
- Performance degradation
- Alert webhook failures

#### P3 - Low
- Minor bugs
- UI issues
- Documentation errors

### Incident Response Procedure

#### 1. Detection
- Monitoring alerts (health endpoint, metrics)
- User reports
- Log anomalies
- Circuit breaker state changes

#### 2. Assessment
- Check health endpoint: `GET /api/health`
- Check circuit breakers: `GET /api/admin/circuits`
- Check metrics: `GET /api/admin/metrics`
- Review logs: `journalctl -u maws`

#### 3. Containment
- If orders not executing: Check execution gates
- If circuit breakers open: Wait for recovery or manual reset
- If broker unreachable: Check network connectivity
- If database issues: Restore from backup

#### 4. Resolution
- Apply fix (configuration change, code fix, etc.)
- Verify fix (health checks, manual testing)
- Monitor for recurrence

#### 5. Post-Incident
- Document incident
- Update runbook
- Implement preventive measures
- Schedule follow-up review

### Common Incidents

#### Orders Not Executing

**Symptoms**:
- Orders submitted but not reaching exchange
- Orders stuck in "new" state
- No fills received

**Investigation**:
1. Check execution gate: `GET /api/health`
2. Check circuit breakers: `GET /api/admin/circuits`
3. Check broker connection: `GET /api/health/broker`
4. Review order submission logs

**Resolution**:
- If execution gate closed: Enable via `POST /api/live/gates`
- If circuit breaker open: Wait for recovery or manual reset
- If broker disconnected: Reconnect via `POST /api/live/connect`
- If risk limit breach: Adjust risk limits or order parameters

#### Circuit Breaker Open

**Symptoms**:
- Operations rejected with "circuit open" errors
- API calls failing with 503
- Circuit state shows "open"

**Investigation**:
1. Check circuit status: `GET /api/admin/circuits`
2. Review logs for failure causes
3. Check external service status (Binance API)

**Resolution**:
- Wait for automatic recovery (configured timeout)
- If urgent and root cause resolved: Manual reset (cautious)
- Address root cause (network, API issues, rate limits)

#### Stream Disconnections

**Symptoms**:
- SSE events stop arriving
- Stream status shows disconnected
- Reconnection attempts failing

**Investigation**:
1. Check stream status: `GET /api/live/stream-status`
2. Check WebSocket circuit breaker
3. Review WebSocket logs
4. Check network connectivity

**Resolution**:
- Manual reconnect: `POST /api/live/connect`
- If circuit breaker open: Wait for recovery
- Check Binance service status
- Verify listen key is valid

#### Database Corruption

**Symptoms**:
- Database errors in logs
- Data inconsistencies
- Failed queries

**Investigation**:
1. Check database file permissions
2. Verify disk space
3. Check SQLite integrity

**Resolution**:
- Restore from recent backup
- If no backup: Attempt SQLite recovery
- Investigate root cause (disk failure, etc.)

#### Authentication Failures

**Symptoms**:
- 401 errors on login
- Session invalidation
- Rate limiting

**Investigation**:
1. Verify `MAWS_OPERATOR_AUTH` format
2. Check session storage
3. Review audit logs
4. Check rate limit status

**Resolution**:
- Regenerate operator password
- Clear all sessions: `POST /api/auth/revoke-all`
- Adjust rate limits if needed
- Check for brute force attacks

### Escalation Procedures

#### When to Escalate
- P0 incidents not resolved in 15 minutes
- P1 incidents not resolved in 1 hour
- Unknown root cause
- Potential data loss
- Security incidents

#### Escalation Contacts
- On-call engineer
- Engineering lead
- Security team (for security incidents)

### Communication

#### During Incident
- Update status page (if available)
- Notify stakeholders (if critical)
- Document actions taken

#### Post-Incident
- Write incident report
- Share lessons learned
- Update documentation

## Monitoring

### Health Checks

#### Basic Health Check
```bash
curl http://localhost:3000/api/health
```

#### Health Check with Token
```bash
curl -H "x-maws-health-token: <token>" \
  http://localhost:3000/api/health
```

#### Broker Health Check
```bash
curl -H "x-maws-health-token: <token>" \
  http://localhost:3000/api/health/broker
```

### Metrics Monitoring
#### Collect Metrics
```bash
curl -H "x-maws-health-token: <token>" \
  http://localhost:3000/api/admin/metrics
```

## App power (supervised mode)

`npm start` runs the server under `scripts/supervisor.mjs`, which adds crash restarts and an operator-facing stop/start. `npm run start:bare` starts the server directly without a supervisor (used by scripts that must manage the process themselves).

- **Stop app** on `/admin` (header, red power button): writes `desired=off` to `.maws/app-state.json`, audit-logs `app.stop`, then runs the same graceful shutdown as Ctrl+C (stream-lease release + DB checkpoint). Requires a confirmation in the UI; the API requires `{"confirm":"STOP"}`.
- **Port takeover**: while the app is stopped, the supervisor binds the app port itself and serves a power page for every URL — including `/admin`. `http://localhost:3000` always answers something: the app when running, the power screen when stopped. Pressing **Start app** there hands the port back to the real app and reloads the console.
- **Fallback control page** at `http://127.0.0.1:3001` (loopback only) serves the same power page; useful if something else holds the app port. Bind port: `MAWS_CONTROL_PORT`. Takeover bind host: `MAWS_SUPERVISOR_BIND` (default `0.0.0.0`, matching the app).
- **Crash restarts**: if the server process dies while `desired=on`, the supervisor restarts it after 3s, up to 5 times per 10-minute window, then gives up and serves the power page. An explicit Start resets that budget.
- **Ctrl+C on the supervisor** stops the child gracefully via the app's stop endpoint (Windows cannot deliver signals to a child) and does **not** leave the app stopped — the next supervisor run starts it again.
- An explicitly started server clears a stale `desired=off` at boot, so starting always means "run".

Without the supervisor (`npm run start:bare`), the Stop button shuts the app down and it stays down until you start it manually; nothing serves the port afterwards.

## Admin dashboard troubleshooting

The admin dashboard is available at `http://localhost:3000/admin` and refreshes its health, performance, and metrics requests every five seconds. The dashboard calls `/api/admin/health`, `/api/admin/performance`, and `/api/admin/metrics`; use the health endpoints below to distinguish an application problem from an authentication or connectivity problem.

### Authentication and environment behavior

- There is no anonymous environment: every operator page, admin API, and public-data proxy requires a real login session in both `testnet` and `production`.
- The only anonymous endpoints are `GET /api/liveness` (exactly `{"status":"ok"}`, with no configuration, database, environment, or broker side effects), `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/session` (minimal bootstrap), and the login page.
- Both modes start **Disconnected**. Startup, login, hydration, and health reads never attach a profile. Attaching requires `MAWS_OPERATOR_AUTH`, a valid session, CSRF/origin checks, configured profile credentials, and readiness/exposure gates. The profile chooser exposes only safe metadata.
- `/api/health`, `/api/health/broker`, `/api/admin/health`, and `/api/admin/metrics` allow a valid operator session or the read-only `x-maws-health-token`. Admin configuration, logs, risk, performance, `/api/status/trading-health`, and the public-data proxies require an operator session. Health-token responses are sanitized and never include account, position, or order data.
- `MAWS_HEALTH_TOKEN` does not authorize emergency flatten. Configure a distinct `MAWS_EMERGENCY_TOKEN` if token-based flatten is required; flatten also requires an attached profile. Both tokens must be at least 32 characters and differ from each other and the operator password.
- A `401` always means no accepted credential. A `403` means the origin/host, CSRF, or profile gate rejected the request — never that the environment is anonymous.

#### Emergency flatten while Disconnected

`POST /api/live/emergency/flatten` returns `409 not_connected` when no profile is attached; it never starts a broker or guesses a profile. After a server restart the operator must reattach the profile from the UI and then flatten, or run the flatten on Binance directly. Exchange-side stop and conditional orders placed earlier remain in place until cancelled — a restart does not remove them.

#### Migrating a `.env.local` local-mode setup

If an existing `.env.local` sets `MAWS_ENV=local`, `shadow`, or `paper`:

1. Change `MAWS_ENV` to `testnet` (or `production`).
2. Keep the profile-scoped credentials you already use. Legacy `MAWS_BINANCE_API_KEY`/`MAWS_BINANCE_API_SECRET` map to the profile selected by `MAWS_ENV`; if both legacy and profile credentials are set they must match.
3. Ensure `MAWS_OPERATOR_AUTH` is set — it is now always required.
4. Remove `MAWS_ALLOW_LOCAL`, shadow/paper preferences, and any `MAWS_DEFAULT_PROFILE` value other than `binance-testnet` or `binance-production`; startup rejects them instead of converting.
5. Start the server (it comes up Disconnected), sign in at `/login`, and attach the profile from the Trade screen.

```bash
# Session-independent, read-only monitoring access in both modes
curl -H "x-maws-health-token: <token>" \
  http://localhost:3000/api/health

curl -H "x-maws-health-token: <token>" \
  http://localhost:3000/api/admin/health
```

### Common dashboard errors

| Symptom | Likely cause | Action |
|---|---|---|
| `Failed to fetch metrics` or a network error | The development server is stopped, the port is wrong, or the request failed before reaching the API | Run `npm run dev`, confirm the port in the terminal, then retry `/admin` |
| `Not authenticated` or `401` | Missing/expired operator session, or a health token used outside its read-only monitoring endpoints | Log in at `/login`; use `x-maws-health-token` only on the documented monitoring endpoints and never put it in a URL |
| `Disconnected` or empty/zero live metrics | No profile is attached (the expected state after startup), or no live manager/broker is configured | Attach Testnet or Live from the UI after signing in; no restart is required for switching |
| `500` from a health endpoint | Server-side configuration or health-check failure | Inspect the server terminal logs and validate environment configuration |
| `Connection refused` | No process is listening on the configured port | Start MAWS with `npm run dev` and use the displayed URL |

### Direct diagnostic checklist

1. Confirm the server reports `Ready` and note its actual port.
2. Call `curl http://localhost:3000/api/liveness` anonymously; for `/api/health`, include a session cookie or the health-token header.
3. Call `/api/admin/health` to inspect component status and `/api/admin/metrics` for the in-memory metrics snapshot.
4. Check the browser DevTools Console and Network tabs for failed requests.
5. If the server does not compile or the response is a server error, run `npx tsc --noEmit --pretty false` and inspect the development-server logs.

### Testing the dashboard without live trading

Keep `MAWS_ENV=testnet`, configure `MAWS_OPERATOR_AUTH`, and do not attach a profile. The dashboard and health APIs remain available while Disconnected for UI, authentication-flow, and response-shape testing without contacting Binance or submitting orders. `npm run dev -- --throwaway` starts a scratch database with a random password printed once and refuses to start when any Live credential is configured. Uptime and in-memory state reset when the server restarts.

#### Key Metrics to Monitor
- `gauge.open_orders` - Should be within expected range
- `gauge.open_positions` - Should be within expected range
- `gauge.balance_usd` - Should not drop unexpectedly
- `api.error` - Should be low
- `ws.reconnect` - Should be low
- `recon.drift_detected` - Should be zero
- `circuit_breaker.open` - Should be false

### Alerting

#### Alert Conditions
- Circuit breaker opens
- Reconciliation drift detected
- Stream disconnection
- Health check fails
- Risk limit breach
- Unusual error rates

#### Alert Webhook
Configure `MAWS_ALERT_WEBHOOK_URL` to receive alerts.

**Webhook Payload**:
```json
{
  "timestamp": 1234567890000,
  "type": "circuit_breaker_open",
  "severity": "high",
  "details": {
    "circuit": "binance-rest",
    "failureCount": 5
  }
}
```

### Log Monitoring

#### Critical Log Patterns
- `ERROR` - Any error message
- `circuit breaker opened` - Circuit breaker state change
- `recon.drift_detected` - Reconciliation drift
- `risk.limit_breach` - Risk limit violation
- `freeze.triggered` - Execution freeze

#### Log Aggregation
Use log aggregation tools (ELK, Splunk, etc.) for centralized monitoring.

## Database size and retention

- A daily, batched job deletes processed `order_events` older than 14 days
  (`MAWS_RETENTION_ORDER_EVENTS_DAYS`) and `audit_log` rows older than 180 days
  (`MAWS_RETENTION_AUDIT_LOG_DAYS`). It runs in short batches with a time budget
  and never inside the risk mutation queue. Unprocessed events, intents, fills,
  income and protection rows are never deleted.
- Health (`/api/live/events`, `/api/status/trading-health`) includes a
  `database` block: file size, WAL size, row counts, and `sizeWarning` when the
  total exceeds `MAWS_DB_SIZE_WARN_BYTES` (default 2147483648, i.e. 2 GiB).
- Deleting rows does not shrink the file and no `VACUUM` is ever run
  automatically. To reclaim space, stop the app and run:

  ```
  sqlite3 .maws/maws.db 'VACUUM;'
  ```
