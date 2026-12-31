# Control Room management

Open the desktop dashboard. Changes apply to the bot across its configured channels. Each editor saves only when you click **Save command** or **Save changes**. Reload discards the current draft. If another window saves first, reload before editing again.

## Commands

- **Built-in Commands** lists the loaded commands. Select a command to change its trigger, aliases, enabled state, audience, live-only requirement or cooldowns. Reset restores the shipped behavior. Existing checks inside a command still apply, including developer restrictions.
- **Custom Commands** creates plain-text responses. Names and aliases use lowercase letters, digits, underscores and hyphens. Enter aliases separated by commas. Game joins reserve !join and !brjoin.
- **Timers** schedules messages for the configured broadcaster every 1–1440 minutes. Live only is enabled by default. The scheduler checks every ten seconds, skips missed intervals and starts fresh after a restart. Existing social reminders have a separate switch.
- **Usage Statistics** shows cumulative invocations and the latest use for each current command. An invocation can still produce a usage hint or insufficient-funds reply. Counts stay local and are excluded from exports.

Edit aliases in either command editor. Aliases share their command's cooldowns and usage count. User cooldowns apply per viewer and global cooldowns apply to the channel. Times are in seconds, including fractional seconds for existing millisecond defaults.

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

## Backup safety

Keep exported files private. They contain viewer identities, watch time, inventory, bank accounts and wallet balances, as well as command settings, moderation and economy rules, timers, response templates, game-specific follow messages, Quick Buttons, monitor filters and currency name. Anything typed into a template is also copied.

OAuth and admin credentials, webhook queues, session logs, transaction history, command counts, active games and redemption history are outside the backup. It is a selective replacement, not a full SQLite image.

Restore while offline with no active games. Confirm the date and record counts in the desktop prompt. The app writes a recovery file to the recovery folder under Electron user data before applying the changes in one SQLite transaction. Reload the dashboard after restoring so existing editors pick up the restored values. To undo a restore, select its recovery file using the same dialog.
