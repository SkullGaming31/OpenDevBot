# Control Room management

Open the desktop dashboard for your broadcaster. Reload discards the current draft. If another window saves first, reload before editing again.

## Twitch accounts

Open **Settings → Twitch Accounts** and connect one broadcaster plus the bot. The dashboard's **Broadcaster chat** controls leave or rejoin that broadcaster's chat. Leaving pauses its EventSub subscriptions when enabled. Rejoining resumes them.

Sign out the current broadcaster locally before connecting another. If an older installation has several broadcaster logins, automatic selection stops. Sign out the extra accounts locally and keep the intended broadcaster. Local sign-out removes saved credentials and leaves Twitch authorization and viewer records intact. **Revoke** also invalidates the account's Twitch authorization.

## Viewers

Open **Viewers** and search by username or Twitch ID. The list shows 25 profiles per page for the configured broadcaster. Older profiles associated with other channels stay in storage and are unavailable through this editor. If no broadcaster can be identified, check **Settings → Twitch Accounts**.

Select a viewer to see watch time, inventory, wallet, bank and the latest 50 transaction or adjustment records for their Twitch ID. **Last seen live** records the latest saved live watch time. It stays blank on older records until watch time is updated. Balances use the Twitch ID. Standalone accounts are still available in **Economy**.

For a wallet or bank adjustment, enter a signed whole number such as `100` to credit or `-100` to deduct. For inventory, add or remove one item at a time. Enter a reason, select **Review change** and confirm the old and new values. A changed balance or item count requires a reload. Each successful edit records its reason, time and before/after values in local transaction history. Restoring a backup leaves this history intact.

## Commands

- **Built-in Commands** lists the loaded commands. Select a command to change its trigger, aliases, enabled state, audience, live-only requirement or cooldowns. Reset restores the shipped behavior. Existing checks inside a command still apply, including developer restrictions.
- **Custom Commands** creates plain-text responses. Names and aliases use lowercase letters, digits, underscores and hyphens. Enter aliases separated by commas. Game joins reserve !join and !brjoin.
- **Timers** schedules messages for the configured broadcaster every 1–1440 minutes. Live only is enabled by default. The scheduler checks every ten seconds, skips missed intervals and starts fresh after a restart. Existing social reminders have a separate switch.
- **Usage Statistics** shows cumulative invocations and the latest use for each current command. An invocation can still produce a usage hint or insufficient-funds reply. Counts stay local and are excluded from exports.

Edit aliases in either command editor. Aliases share their command's cooldowns and usage count. User cooldowns apply per viewer and global cooldowns apply to the channel. Times are in seconds, including fractional seconds for existing millisecond defaults.

Search names, aliases, descriptions or reply text. Combine category, status and audience filters to narrow the saved list. **Clear filters** shows everything again. Built-in categories come from the command folders. Custom commands accept a category of up to 32 characters.

### Custom command tools

- **Add response** offers up to five replies per command. The bot randomly selects one per use, so consecutive replies can repeat. Each template must fit on one line within 450 UTF-8 bytes. All variations share cooldowns and a usage count.
- **Preview replies** renders every variation using sample names and stream data. It does not post to Twitch, call Twitch APIs, change usage counts or start cooldowns.
- **Duplicate** copies the draft and its access settings to a new name with no aliases. Review the copy before saving. Save changes to the original first if you want to keep them.
- **Export saved version** writes one custom command to a new JSON file. It includes the response text, aliases, category and rules. Check the text for private information before sharing.
- **Import command** loads one exported JSON file (up to 32 KiB) as a new draft. Review its audience and enabled state, resolve name or alias conflicts, then select **Save command**. It cannot overwrite an existing command by ID.

Use **Custom Commands → New from template** for Space Engineers, Warframe (about, lore or mastery rank), or GTA (Jimmy Jackson or Eugene Dixon). Review the suggested name and message, then save to activate it. Space Engineers includes the alias !se and a 30-second cooldown. Existing overrides for the retired commands become disabled custom commands for review. The Warframe API lookup and whispers are retired.

Try a custom command named welcome with the response below.

    Welcome {target} to {broadcaster}'s stream! We're playing {game}.

With !welcome @sam the target is sam. Other variables include {user}, {count}, {uptime} and {randomViewer}. The latter samples the first page of up to 100 Twitch chatters. Without a target or available chatter, the sender is used. Stream details require Helix access. Text is substituted once, never evaluated, and limited to 450 UTF-8 bytes.

## Settings

| Page | Behavior |
| --- | --- |
| Session Analytics | Shows up to 20 desktop sessions, memory trends, sampled peaks, errors and disconnect notifications. Reload to refresh. An open session has no shutdown record yet. |
| Event Responses | Set chat replies for follows, subscriptions, resubscriptions, gift subscriptions, incoming raids and cheers. Blank uses the original reply. Turning off a reply leaves Discord and other event actions active. Existing event eligibility rules still apply. |
| Moderation | Block literal phrases ignoring case or set a consecutive duplicate threshold per user and channel. The repeat count resets after a ten-second gap. Zero disables repeat detection. Ignore stops normal processing, while Delete also requests removal from Twitch. Moderators and broadcasters are exempt. These rules supplement the original scam filter. |
| Economy Rules | Change live chatter credits, Check In redemption rewards and !gamble bounds, win chance and gross payout multiplier. A maximum wager of zero removes the ceiling. Rules apply to future actions. |
| Backup and Restore | Save a new JSON file or choose an existing trusted file to restore. |

## Connection Health

Open **Settings → Connection Health** to see the current desktop session. The page refreshes every ten seconds while visible. **Reload** takes a fresh reading. Opening this page does not start integrations or send messages.

- **Twitch IRC** shows the current chat connection and disconnect count. **EventSub** counts open sockets that received a Twitch welcome. A connected socket alone cannot confirm every event subscription.
- **Discord activity** shows the latest activity webhook send in this session and consecutive failures. No attempts means delivery is untested. Paused includes dry-run mode.
- **SQLite** checks whether the desktop can read account metadata. This is a read check, not a full database integrity scan.
- **Twitch authorization** estimates expiry from stored timestamps. Due soon means 15 minutes or less. A saved token can expire between requests and renew automatically on the next authenticated request.
- **Desktop resources** totals CPU and working-set memory across Electron processes. Shared memory can count more than once. The heap figure covers the main process only.
- **Recent warnings and errors** groups up to ten issues from the latest 500 log entries by likely source. Use **Open logs** for details. See **Session Analytics** for longer-term trends.

## Economy Rules

Open **Settings → Economy Rules**, enter whole numbers and click **Save changes**. The rules apply to future rewards and wagers in your channel. Saving leaves existing wallet and bank balances unchanged. The defaults below are the starting values. Your dashboard shows the current values.

| Setting | Default | What it controls |
| --- | ---: | --- |
| Chatter reward per cycle | 100 | Each eligible user on Twitch’s chatter list receives this much bot currency in their wallet while the broadcaster is live. Set 0–1,000,000. |
| Check In redemption reward | 150 | Wallet credit for redeeming a Twitch Channel Points reward named **Check In**. The name ignores capitalization and surrounding spaces. Set 1–1,000,000. Twitch controls the points cost separately. |
| Minimum wager | 1 | Smallest amount accepted by `!gamble`. Must be at least 1. |
| Maximum wager | 0 | Zero removes the configured cap. Otherwise enter at least the minimum wager. Viewers can only wager funds in their wallet. |
| Win chance (%) | 30 | Probability of winning each wager, from 0 (always lose) to 100 (always win). |
| Gross payout multiplier | 2 | On a win, the bot credits the wager times this number, including the original stake. Set 1–100. A multiplier of 1 returns only the stake. |

The bot checks the chatter list every 60 seconds in normal operation and every 30 seconds in dev or debug mode. Viewers do not need to send a message each cycle. At the default rate, 60 eligible cycles earn 6,000 units.

**Example** — A viewer with 500 in their wallet sends `!gamble 100`. The bot deducts 100 first. With the default rules, a win credits 200 and leaves **600** in the wallet, a net gain of 100. A loss leaves **400**. Bank funds stay untouched.

Wager limits also apply to `!gamble all` and percentage wagers. The bot rejects out-of-range wagers before deducting funds. To change the command’s cooldown or disable it, open **Commands → Built-in Commands** and select `gamble`.

## Automatic backups

Open **Settings → Backup and Restore** in the desktop app. By default, the app saves a backup at startup, every six hours while running, and on normal shutdown. A crash or forced exit can skip the shutdown backup.

Use **Save schedule** to change the interval (1–168 whole hours), retention (1–100 files, default 10), or startup and shutdown options. Saving restarts the interval. Disabling automatic backups leaves existing files in place. These preferences stay with the local installation when you restore viewer data.

Use **Open backup folder** to find the `automatic-backups` directory under Electron user data. **Reload** refreshes the history and discards unsaved edits. Each row lists the time, trigger, file size, viewer count and number of saved command rules. Choose **Restore** or **Delete** and review the confirmation prompt. Deletion is permanent.

The app verifies each write before publishing it and checks the file checksum and contents before restoring. Keep the original file names. A failed check disables restore from history. Retention runs after a successful automatic backup and leaves manual exports, recovery copies and damaged backups alone. Keep a separate manual copy on another drive for protection against drive failure.

## Backup safety

Keep exported files private. They contain viewer identities, watch time, inventory, bank accounts and wallet balances, as well as command settings, moderation and economy rules, timers, response templates, game-specific follow messages, Quick Buttons, monitor filters and currency name. Anything typed into a template is also copied.

OAuth and admin credentials, webhook queues, session logs, transaction history, command counts, active games and redemption history are outside the backup. It is a selective replacement, not a full SQLite image.

Restore while offline with no active games. Confirm the date and record counts in the desktop prompt. The app writes a recovery file to the recovery folder under Electron user data before applying the changes in one SQLite transaction. Reload the dashboard after restoring so existing editors pick up the restored values. To undo a restore, select its recovery file using the same dialog.
