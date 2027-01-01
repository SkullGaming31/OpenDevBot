# Live stream reliability test report

## Repeatable integration checks

1. Run `npm run test:stream` for offline stress and Control Room tests. These simulate failures and use disposable data.
2. Run `npm run check:live` for read-only Twitch token validation and Discord activity webhook lookup. It defaults to the Windows development profile. For another profile use `npm run check:live -- "path/to/opendevbot.sqlite"`. A 401 can mean an expired token. Check again after normal bot authentication refreshes it. This check does not refresh tokens or post messages.
3. Use a separate IRC client with the bot identity and the configured broadcaster. Confirm the bot's own JOIN, disconnect only the test socket and confirm a second JOIN after reconnect. Keep normal automation off in the test client.
4. Before public delivery, notify the broadcaster of the targets and message count. Check stream status. Use a unique `[TEST]` label and run ID on every message. Verify Twitch delivery with a second observer and Discord delivery by reading back the returned message. Check for duplicates and unintended mentions.
5. Exercise aliases, permissions, timers and cooldowns with temporary rules in an isolated profile. Simulate moderation, rewards and EventSub replays against disposable viewers. Never issue real penalties or spend viewer funds for a test. Stop test clients and verify the original configuration is unchanged.

## January 1, 2027 delivery check

With the configured broadcaster offline, run `mycwef5s` used in-memory settings and two independent Twitch IRC connections. The observer received exactly three labelled messages in order during the check. The custom command replied once, the immediate alias attempt hit the shared cooldown, and the alias replied after reconnect and cooldown expiry. Two overlapping checks at the one-minute deadline produced one timer message.

The Discord activity queue delivered one labelled post. Webhook readback matched the content and simulated follow embed with zero mentions. The 29 offline tests also passed. Command inputs and the follow were simulated. This run did not validate incoming viewer commands, a real EventSub follow, or long-term connection stability.

## Historical baseline

December 29, 2026 · OpenDevBot 0.9.3 development build · Node 24.12.0 on Windows

## Verification after repairs

The final regression run passed 439 tests in 96 suites, including all 16 opt-in probes. The original baseline and reproductions below document the behavior before the repairs.

- Chat sends wait 1.6 seconds after each write callback. A write that stalls for 15 seconds triggers reconnection. Up to 200 messages can wait. Disconnects reject outstanding sends so stale replies are never replayed automatically.
- Each new connection gets a clean input buffer and 30 seconds to receive the IRC welcome. Late callbacks from an old socket cannot complete a new send.
- EventSub retains up to 10,000 notification IDs per authenticated session for 10 minutes, including across socket migration. Restarting the process clears this cache.
- Quick Buttons enforce 450 UTF-8 bytes in the editor and API. The original 500-character probe now checks that IRC rejects an oversized message. Separate API and component tests verify that new oversized messages cannot be saved and old ones must be shortened before sending.

## Live delivery and routing

An independent Twitch IRC observer received the initial test message and three labelled test messages from the running bot. The three-message burst arrived in order, 1.604 and 1.610 seconds apart. The temporary Quick Buttons were removed and the saved list was verified unchanged.

Discord returned the standalone test message and a second post containing four labelled embeds for a follow, gifted subscription, cheer and raid. Webhook readback confirmed the expected fields and zero mentions. The Discord test used the compiled webhook queue with an in-memory database. No live announcement, purchase, raid or moderation action was initiated.

The event inputs were simulated. The first routing test caught new subscriptions targeting a numeric ID and gift and resubscription replies targeting the viewer. After correction, two simulated broadcasters each received only their own follow, subscription, gift, resubscription, cheer and raid outputs. Replaying each notification with the same ID did not produce duplicate responses. The labelled outputs were grouped for live delivery, so these checks do not prove end-to-end delivery of genuine viewer events.

Two Electron instances competed for the cache and local API. The initial window-focus fix still produced a Chromium cache warning. After moving the duplicate exit earlier, two duplicate launches exited successfully with no cache errors or change to the API owner. The rebuilt bot connected to Twitch and SQLite and recorded 15 EventSub subscriptions.

## Original baseline

The 415 existing tests passed across two isolated runs. The new opt-in suite passed 9 of 15 probes. All six failures repeated on three consecutive runs. These are local reproductions against source code. They do not establish that the running bot experienced these faults.

## Findings in recommended repair order

| Priority | Reproduction and observed result | Repair and acceptance criterion |
| --- | --- | --- |
| High | 50 concurrent replies with 4 ms write callbacks all reached the fake socket immediately. The pacing timer starts inside the callback at src/twitch/chatClient.ts lines 223–238. | Mark a write in progress before calling write. Only one line should leave immediately. Respect the configured spacing on later lines. |
| High | Interrupt an IRC PRIVMSG before its line ending. The next socket's welcome became part of the old message. The bot stayed disconnected. See src/twitch/chatClient.ts lines 96–123. | Reset input buffering for each connection and ignore stale socket events. The next welcome must rejoin the channel once. |
| High | Simulate successful TLS authentication writes followed by five minutes without an IRC welcome. Only one connection attempt occurred. See src/twitch/chatClient.ts lines 82–109. | Add a welcome deadline and reconnect with backoff. Clear the deadline on welcome, close and shutdown. |
| High | Fail a write while two later messages are pending. After 60 simulated seconds only the failed promise settled. See src/twitch/chatClient.ts lines 226–238. | Resume pacing on recoverable errors or reject pending replies on disconnect. Every send needs a bounded outcome. |
| High | Replay a single cheer notification 20 times with identical message ID after session welcome. The registered callback ran 20 times. See src/twitch/eventSubClient.ts lines 327–348. | Deduplicate notification IDs before dispatch with bounded retention across reconnects. The same ID should fire once and distinct IDs should still fire. This test counted callbacks, not actual Discord posts or credits. |
| Medium | The dashboard and PUT validator allow 500 characters. Sending 500 ASCII characters failed the 450-byte IRC limit at src/twitch/chatClient.ts line 257. | Validate UTF-8 byte length in the dashboard and API, including previously saved messages. Test emoji near the boundary. |

## Passing simulations

- 10,000 fragmented IRC messages produced 10,000 distinct IDs and 100 PINGs produced 100 PONGs. This exercised the parser and callbacks, not 10,000 commands.
- 100 clean reconnect cycles rejoined successfully. An explicit disconnect rejected all 200 pending replies.
- A different error case with overlapping writes settled all sends. Both 450 ASCII bytes and 448 emoji bytes sent successfully.
- 500 deliveries of 25 distinct redemption IDs credited exactly 25 rewards.
- Overdraw attempts stopped at available funds. A SQLite trigger aborting the audit write rolled back the balance change and the next withdrawal succeeded.
- 1,000 alternating transfers completed with the expected balances. The existing full-scale test also conserved totals across 1,000 deposits and 3,000 attempted transfers. That existing test catches transfer errors and does not verify every transfer succeeded.

## Reproduction

Run from the project root in a separate test checkout without live credentials. The probe uses synthetic chat sockets, a fake WebSocket and in-memory SQLite.

~~~powershell
npm.cmd test -- --runInBand --testMatch "**/liveStream.probe.ts"
~~~

The probe is intentionally outside the default Jest filename pattern. All 16 probes should pass. The baseline initially hit a blocked external OAuth request. With external connections simulated as unavailable and the missing installer script included in the copy, the baseline passed. The isolated suite does not exercise real OAuth, multi-process database contention, long-duration memory use or the packaged Windows installer. Live transport checks are reported separately.
