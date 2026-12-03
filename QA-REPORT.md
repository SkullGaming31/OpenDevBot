# QA Report

**Latest run:** 2026-12-02 (local date)

## Corrective live application QA

This section records an actual Electron application launch. It supersedes any implication from prior isolated smoke tests that the bot itself had been run.

### Scope and checks

| Check | Command/action | Result |
|---|---|---|
| Launch application | `npm run electron:dev` | **PASS** — Electron TypeScript build completed, and the Electron application started with its dashboard window. |
| Renderer/backend readiness | Confirmed the live window title `OpenDevBot — Control Room`; `GET http://127.0.0.1:3001/` | **PASS** — HTTP 200; page title `OpenDevBot — Admin`. Runtime logs confirmed the bot API was listening on port 3001. |
| Database and bootstrap | Inspected actual app startup logs | **PASS** — SQLite connected, Error Handler initialized, EventSub and chat initialization completed. Injury cleanup reported 0 matched and 0 modified records. |
| Authenticated runtime status | `GET /api/v1/admin/status` through the live local API, with the configured admin credential kept in process memory | **PASS** — HTTP 200; `dbConnected=true`, `chatConnected=true`. No credential was printed. |
| Chat status | Observed live status endpoint and TCP connection to Twitch IRC TLS port 6697; `GET /api/v1/chat/channels` | **PASS** — status reported connected; the API returned one joined/configured channel (name omitted). No chat message, command, join, or moderation action was issued. |
| EventSub status | Actual app logs and read-only `GET /api/v1/admin/eventsubs` | **PASS** — authenticated EventSub WebSocket session established; socket connected; 15 subscription-create success records were logged for this session. The admin endpoint returned 45 persisted subscription records plus one retry record. |
| Resource cleanup | After app shutdown, performed a read-only Twitch EventSub listing for only the 15 IDs logged as created during this run | **PASS** — none remained remotely; no pre-existing remote subscription was deleted. Removed only the matching 15 local EventSub records created by this run; 30 other local subscription records remained. No other database rows were targeted. |
| Runtime logs | Reviewed current-run console and persistent application/error logs, filtering credential-like content | **PASS** — startup/readiness and EventSub evidence above; no current-run error-log entries observed. |
| Clean stop | Closed the OpenDevBot window with Alt+F4; checked Electron processes and port 3001 | **PASS** — no Electron processes remained and port 3001 was no longer listening. |

The app used the existing Electron user-data profile and its stored Twitch token records. No token, secret, or other credential value was printed, copied into the report, or rotated. The application itself created 15 EventSub subscriptions while establishing its new WebSocket session; after shutdown Twitch no longer listed those IDs. Cleanup was limited to those current-run local records. Existing subscriptions/data were retained. No test chat message or event-triggering action was sent.

### Findings

**No reproducible application defects found during this bounded live run.**

### Limitations

- Chat connectivity was confirmed by the application's authenticated runtime status (`chatConnected=true`) and an established IRC TLS socket. No chat message was sent.
- EventSub session/subscription startup was exercised, but no real incoming Twitch event was generated.
- Discord was not exercised in this corrective run.
- This was a bounded startup/status check, not a full command, moderation, or event-delivery regression test.

## Historical checks from the prior report (isolated/project-level; not live-app evidence)

These are retained for context and were **not rerun** as part of the corrective live QA. In particular, the prior report's token-store observation came from its isolated/repository-local check and did not describe the Electron user-data database used by the application during this run.

| Prior check | Prior result |
|---|---|
| `npm test -- --runInBand --silent` | PASS — 86 suites, 361 tests. |
| `npm run typecheck`, `npm run build`, `npx tsc -p electron/tsconfig.json --noEmit` | PASS. |
| `npx eslint src --no-fix` | PASS with one warning at `src/twitch/chatClient.ts:222`; no lint errors. |
| `node scripts/check-release-contents.js` | PASS. |
| Standalone Twitch EventSub WebSocket smoke test | Session welcome received; no subscriptions registered. This was not an application run. |
| Standalone unauthenticated Twitch Helix request | HTTP 401; did not test the app's stored token. |
| Standalone Discord webhook smoke test | One temporary message sent and deleted. This was not an application run and Discord was not contacted in the corrective run. |

## Conclusion

The requested live Electron run succeeded: the desktop dashboard, backend, database, authenticated Twitch chat status, and EventSub session reached ready states. The app was cleanly stopped. The report distinguishes this runtime evidence from the earlier isolated checks, and cleanup affected only resources created during this run.
