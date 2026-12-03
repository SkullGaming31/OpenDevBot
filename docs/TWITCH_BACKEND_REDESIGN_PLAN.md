# Native Twitch Backend Redesign

**Status:** Completed
**Scope:** Replace Twurple throughout OpenDevBot with a first-party Twitch integration.

## Goal

Remove the application's dependency on `@twurple/api`, `@twurple/auth`, `@twurple/chat`, and `@twurple/eventsub-ws`. Implement only the Twitch protocol and API features this application uses, with application-owned types and Node.js built-ins (`fetch`, TLS sockets, and WebSocket); do not add another Twitch SDK or protocol library.

This is a behavior-preserving replacement, not a feature reduction. Keep current OAuth routes, `usertokens` and EventSub subscription records, environment flags, command behavior, Discord notifications, and restart/shutdown behavior compatible.

## Current-state map

- **Authentication and tokens:** `src/auth/authProvider.ts` creates Twurple auth providers, loads Twitch tokens from SQLite, and persists refreshed tokens. `src/util/createApp.ts` owns the Twitch OAuth routes and token lifecycle endpoints. Token records are defined in `src/database/models/tokenModel.ts`.
- **Helix API:** `src/api/userApiClient.ts` constructs Twurple's `ApiClient`. Call sites across chat, commands, services, and EventSub use user, channel/editor/follower/VIP, stream, game, moderation, clip, chatter, announcement, shoutout, and whisper operations.
- **Chat:** `src/chat.ts` creates the chat client and handles messages, joins, parts, reconnects, and shutdown. Many command modules and `src/interfaces/Command.ts` use Twurple's `ChatMessage` type.
- **EventSub:** `src/EventSubEvents.ts` owns the persistent EventSub WebSocket listener, event callbacks, and listener recreation. Subscription persistence and retry/limiting behavior also live in `src/database/models/eventSubscriptions.ts`, `src/EventSub/retryManager.ts`, `src/EventSub/retryWorker.ts`, and `src/EventSub/subscriptionLimiter.ts`.
- **Dependencies and tests:** Twurple packages are declared in `package.json`; tests and `__mock__/@twurple_chat.ts` mock Twurple-specific APIs and types.

## Target design

Introduce a small first-party Twitch integration boundary with normalized application DTOs. Keep Twitch wire formats and transport lifecycle details inside this boundary so commands and business logic do not depend on protocol-specific objects.

### OAuth and token management

- Retain the existing OAuth authorization/callback/revoke routes and stored token schema.
- Implement authorization-code exchange, token refresh, and revocation with `fetch`.
- Load per-user tokens from SQLite, preserve scopes and expiry metadata, and persist refreshed credentials using the existing model.
- Serialize refreshes per user so simultaneous API calls do not race to consume the same refresh token. Report missing credentials, insufficient scopes, and Twitch API errors explicitly; never log token values.

### Helix REST client

- Provide a shared typed request layer that sets `Client-Id` and bearer authorization headers, encodes query parameters, parses Twitch error responses, and exposes pagination cursors.
- Implement only the Helix operations currently used by the app: user lookup; channel details, editors, followers, and VIPs; streams; games; moderation; clips; chatter lists; chat announcements and shoutouts; whispers; and EventSub subscription operations.
- Handle rate-limit headers and `429` responses deliberately. Retry only operations that are safe to retry, with bounded delays and surfaced failures.

### IRC chat transport

- Connect to Twitch IRC over TLS using Node's built-in networking APIs.
- Implement protocol framing/parsing, Twitch message tags, `PING`/`PONG`, authentication, capability negotiation, channel joins/parts, outgoing messages/actions, and disconnect handling.
- Expose a stable app-owned chat client and message DTO supporting the fields current handlers use (message/channel/user IDs, display name, roles, and message text).
- Preserve command dispatch, join/part watch-time behavior, channel membership, reconnect/rejoin behavior, and orderly shutdown.

### EventSub WebSocket transport

- Use the Node WebSocket API to manage the EventSub session lifecycle: welcome, keepalive, notification, reconnect, and session revocation messages.
- Create WebSocket subscriptions through Helix using the active session ID. Preserve the existing event coverage and handler semantics, including stream transitions, follows, subscriptions/gifts/messages, cheers, raids, goals, warnings, VIP/moderator changes, and redemptions where currently supported.
- Preserve database deduplication, Twitch-side subscription checks, subscription cost/limit checks, the limiter, retry records, and listener recreation behavior.

## Migration sequence

1. **Define the boundary.** Add normalized Twitch DTOs, typed errors, and interfaces for auth, Helix, chat, and EventSub. Add transport-injection points for deterministic tests.
2. **Replace auth and Helix.** Implement token management and the used Helix operations. Migrate API consumers behind the new services while keeping OAuth routes and database records compatible.
3. **Replace chat.** Implement IRC parsing and lifecycle behavior, switch command/event handlers to the app-owned chat interface and DTOs, and remove Twurple chat type imports.
4. **Replace EventSub.** Implement the WebSocket lifecycle and Helix subscription creation/recovery; connect existing event handlers to normalized event payloads.
5. **Remove Twurple.** Search application source, tests, mocks, documentation, and manifests for remaining Twurple references. Remove the Twurple dependencies and mocks only after all consumers are migrated; update the lockfile and any user-facing description of the bot.
6. **Verify compatibility.** Run focused tests, typecheck, build, and the Jest suite. Exercise protocol code with mocked transports and fixtures rather than requiring live Twitch credentials.

## Acceptance criteria

- No Twurple runtime dependencies, imports, or test mocks remain.
- Existing OAuth routes and Twitch token/subscription SQLite shapes remain compatible.
- Existing commands, chat lifecycle, Helix-backed features, EventSub notifications, retries, limits, and Discord side effects retain their behavior.
- `ENABLE_CHAT`, `ENABLE_EVENTSUB`, `ENVIRONMENT`, and existing Twitch environment variables continue to control the same integrations.
- OAuth refresh, Helix errors/pagination/rate limits, IRC parsing/reconnect, EventSub lifecycle/reconnect, subscription deduplication, and shutdown/restart have focused automated coverage.
- Typecheck, build, and Jest pass before the migration is considered ready.

## Risks and mitigations

- **Protocol maintenance:** Owning IRC and EventSub transports means handling Twitch protocol changes directly. Keep each transport isolated behind typed interfaces and cover wire-format behavior with fixtures.
- **Token refresh races:** A refresh token may be rotated by Twitch. Coordinate refreshes per user, persist the replacement token atomically, and test concurrent callers.
- **Scope and authorization differences:** Existing commands rely on scopes from several user tokens. Preserve each token's scopes and surface insufficient-scope errors instead of masking them.
- **Rate limits and subscription constraints:** Keep Helix throttling, EventSub cost/count limits, duplicate detection, and retry scheduling explicit and observable.
- **Feature parity across many consumers:** Migrate by subsystem and keep the existing command and EventSub tests as regression coverage; do not remove Twurple until the final search and test pass.

## Pull request scope checklist

- [X] Add app-owned Twitch contracts and native OAuth/Helix client.
- [X] Add native IRC chat transport and migrate chat consumers.
- [X] Add native EventSub transport and migrate subscription/event handling.
- [X] Preserve OAuth, token/subscription storage, flags, and existing feature behavior.
- [X] Remove Twurple imports, mocks, dependencies, and outdated user-facing references.
- [X] Add/update transport and service tests; record typecheck, build, and Jest results.
- [X] Respect Twitch rate-limit wait headers without retrying before Retry-After or reset windows; cover 429 handling with tests.