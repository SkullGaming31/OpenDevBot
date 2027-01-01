<div id="top"></div>
<!-- PROJECT SHIELDS -->
<!--
*** I'm using markdown "reference style" links for readability.
*** Reference links are enclosed in brackets [ ] instead of parentheses ( ).
*** See the bottom of this document for the declaration of the reference variables
*** for contributors-url, forks-url, etc. This is an optional, concise syntax you may use.
*** https://www.markdownguide.org/basic-syntax/#reference-style-links
-->

<!-- 
BOT- https://id.twitch.tv/oauth2/authorize?response_type=code&client_id=dieihxdt0wezh4kgveyiogn3sjii5p&redirect_uri=http://localhost:3001/api/auth/twitch/callback&scope=chat%3Aedit%20chat%3Aread%20moderation%3Aread
USER- https://id.twitch.tv/oauth2/authorize?response_type=code&client_id=dieihxdt0wezh4kgveyiogn3sjii5p&redirect_uri=http://localhost:3001/api/auth/twitch/callback&scope=bits%3Aread%20channel%3Aedit%3Acommercial%20channel%3Amanage%3Abroadcast%20channel%3Amanage%3Apolls%20channel%3Amanage%3Apredictions%20channel%3Amanage%3Aredemptions%20channel%3Amanage%3Aschedule%20channel%3Amanage%3Amoderators%20channel%3Amanage%3Araids%20channel%3Amanage%3Avips%20channel%3Aread%3Avips%20channel%3Aread%3Apolls%20channel%3Aread%3Apredictions%20channel%3Aread%3Aredemptions%20channel%3Aread%3Aeditors%20channel%3Aread%3Agoals%20channel%3Aread%3Ahype_train%20channel%3Aread%3Asubscriptions%20channel_subscriptions%20clips%3Aedit%20moderation%3Aread%20moderator%3Amanage%3Aautomod%20moderator%3Amanage%3Ashield_mode%20moderator%3Amanage%3Ashoutouts%20moderator%3Aread%3Ashoutouts%20moderator%3Aread%3Afollowers%20moderator%3Aread%3Ashield_mode%20user%3Aedit%20user%3Aedit%3Afollows%20user%3Amanage%3Ablocked_users%20user%3Aread%3Ablocked_users%20user%3Aread%3Abroadcast%20user%3Aread%3Aemail%20user%3Aread%3Afollows%20user%3Aread%3Asubscriptions%20user%3Aedit%3Abroadcast%20moderator%3Amanage%3Achat_messages%20moderator%3Amanage%3Abanned_users
-->

<!-- bot scopes- chat:edit chat:read moderation:read -->

<!-- 
USER SCOPES-
bits:read channel:edit:commercial channel:manage:broadcast channel:manage:polls channel:manage:predictions channel:manage:redemptions channel:manage:schedule channel:manage:moderators channel:manage:raids channel:manage:vips channel:read:vips channel:read:polls channel:read:predictions channel:read:redemptions channel:read:editors channel:read:goals channel:read:hype_train channel:read:subscriptions channel_subscriptions clips:edit moderation:read moderator:manage:automod moderator:manage:shield_mode moderator:manage:shoutouts moderator:read:shoutouts moderator:read:followers moderator:read:shield_mode user:edit user:edit:follows user:manage:blocked_users user:read:blocked_users user:read:broadcast user:read:email user:read:follows user:read:subscriptions user:edit:broadcast moderator:manage:chat_messages moderator:manage:banned_users
-->

[![Contributors][contributors-shield]][contributors-url]
[![Forks][forks-shield]][forks-url]
[![Stargazers][stars-shield]][stars-url]
[![Issues][issues-shield]][issues-url]
[![MIT License][license-shield]][license-url]

<!-- PROJECT LOGO -->
<div align="center">
  <a href="https://github.com/skullgaming31/OpenDevBot">
    <img src="./public/assets/images/logo.png" alt="Project Logo" width="100" height="100">
  </a>

<h3 align="center">OpenDevBot</h3>

  <p align="center">
    Twitch Chatbot<br>
    ·
    <a href="https://github.com/skullgaming31/OpenDevBot/issues">Report Bug</a>
    ·
    <a href="https://github.com/skullgaming31/OpenDevBot/issues">Request Feature</a>
  </p>
</div>

<!-- TABLE OF CONTENTS -->
<details>
  <summary>Table of Contents</summary>
  <ol>
    <li>
      <a href="#about-the-project">About The Project</a>
      <ul>
        <li><a href="#built-with">Built With</a></li>
      </ul>
    </li>
    <li>
      <a href="#getting-started">Getting Started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
      </ul>
    </li>
    <li><a href="#usage">Usage</a></li>
    <li><a href="#roadmap">Roadmap</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#contact">Contact</a></li>
    <li><a href="#acknowledgments">Acknowledgments</a></li>
  </ol>
</details>

<!-- ABOUT THE PROJECT -->
## About The Project

<!-- [![Product Name Screen Shot][product-screenshot]](https://example.com) -->

OpenDevBot is a single-channel Twitch chatbot. Connect one broadcaster and a
separate bot account. The broadcaster determines the chat destination, viewer
profiles, rewards and EventSub registrations. See [Twitch account setup](docs/control-room-management.md#twitch-accounts).

<p align="right">(<a href="#top">back to top</a>)</p>

### Built With

* Node.js built-in `fetch`, TLS, and WebSocket APIs for first-party Twitch integration
* [Express.js](https://expressjs.com/)
* [discord.js](https://discord.js.org/) for Discord webhook notifications
* Node.js built-in SQLite for local persistence
* [Electron](https://www.electronjs.org/) for the desktop control room

<p align="right">(<a href="#top">back to top</a>)</p>

<!-- GETTING STARTED -->
<!-- ## Getting Started -->

<!-- This is an example of how you may give instructions on setting up your project locally.
To get a local copy up and running follow these simple example steps. -->

### Prerequisites

* [Node.js](https://nodejs.org/) 22.13 or newer, including npm, for running from source.
* A Twitch developer application and Twitch accounts for the desired integrations.
* Discord webhooks if Discord notifications are enabled.

### Installation

1. Create a [Twitch developer application](https://dev.twitch.tv/console) and configure its OAuth redirect URL.
2. Clone the repo

   ```sh
   git clone https://github.com/skullgaming31/OpenDevBot.git
   ```

3. Install NPM packages.

   ```sh
   npm install
   ```

4. Copy `.env.example` to `.env` and configure the required credentials and flags. Keep `.env` private.

<p align="right">(<a href="#top">back to top</a>)</p>

## Project UI Preview
<img src="opendevbot.png" alt="Project Preview">

<!-- USAGE EXAMPLES -->
## Usage
<p>electron:dev compiles the Electron app and starts it. The application uses Node's built-in SQLite support, so SQLite does not require a separate native package or C++ build tools. Existing SQLite databases remain compatible.</p>

```sh
npm run electron:dev
```

Run `npm install` to install the application's other dependencies. Node's SQLite API is experimental in Node 22 and 24, so an experimental warning may appear.

Set `ENABLE_CHAT=true` and/or `ENABLE_EVENTSUB=true` to start those integrations.
Unset values and `false` leave them disabled; other values are rejected with a warning.
When stream online and offline events overlap, superseded notifications are
skipped; already-started notifications finish before the next transition is
announced.

### Economy Rules

Open **Settings → Economy Rules** to change live chatter credits, Check In rewards and `!gamble` payouts. See the [Control Room guide](docs/control-room-management.md#economy-rules) for defaults, limits and a wallet example.

### Tests

Run `npm test` from the repository root. Tests are in `__tests__/`, with Electron
tests in `__tests__/electron/` and shared mock files in `__mock__/`. Some
integration tests require localhost connections.

The `glob` and `minimatch` npm overrides upgrade affected development-tool
dependencies across major versions to address their security advisories. Review
and remove these overrides when upstream tools adopt patched versions. Nodemon
is pinned to an unaffected release for the same reason. Jest's development-only
`deepmerge` dependency has a separate low-severity advisory with no patched
release; check `npm audit` for its current status.

The economy dashboard edits and deletes accounts by their database `_id`, using
`PUT` and `DELETE /api/v1/admin/economy/accounts/:accountId`. Missing accounts
return 404 rather than being created. The existing singular `/account/:userId`
routes remain available for user-ID-based API clients.

### Windows installer

On Windows x64, run `npm run electron:package:win` to build the unsigned NSIS
installer in `release/`. The installer does not require Node.js to be installed
on the target computer. The Windows CI job builds it, checks the archive for
required assets and private data, installs it in an isolated CI directory, and
smoke-tests the installed application.

After installation, create `%APPDATA%\OpenDevBot\.env` using `.env.example` as a
reference and add your Twitch application credentials. Do not include your own
`.env` or database in a distributable. Set the Twitch redirect URL to match the
API port (the example redirect uses port 3001, so set `PORT=3001` if using it).
Restart the app after editing the file. The packaged app stores its SQLite
database and logs in the same per-user application data directory and binds its
local API to `127.0.0.1`. Set `ADMIN_API_TOKEN` to protect its admin endpoints
with a persistent token, or let Electron use an automatically generated private
session token. The installer is not code-signed and may trigger
Windows SmartScreen warnings.

Electron writes persistent application logs to the `logs` directory under its `userData` folder:

- `opendevbot.log` contains the application logger output.
- `opendevbot-errors.log` contains error-handler and logger error output.

Electron uses these per-user paths regardless of `DEV_LOG_FILE`, `PROD_LOG_FILE`, or `ERROR_LOG_FILE` in `.env`. The Logs window still shows recent entries from the current session.

The economy dashboard looks up Twitch usernames and caches them for five
minutes, falling back to a saved name or the account ID if Twitch is
unavailable. Account balances and admin actions continue to use the Twitch ID,
so a username change does not create a new balance. The desktop dashboard and
logs window use a bundled Vue runtime and do not require a CDN to load.

<p align="right">(<a href="#top">back to top</a>)</p>

## Admin token persistence & security

- **Standalone server:** Set `ADMIN_API_TOKEN` to use admin endpoints. If it is
  missing, those endpoints return 503; health and setup endpoints remain available.
- **Electron:** The local API requires authentication even without a configured
  token. Electron generates a fresh private session token and attaches it through
  its admin proxy; it is not saved or exposed to the renderer. A configured
  `ADMIN_API_TOKEN` takes precedence.
- **Env var:** `ALLOW_PERSIST_ADMIN_TOKEN` (default: not set / false). Set to `true` only for local/dev use when you explicitly want the admin token written to the repository `.env` file.
- **Production:** Persistence is disabled when `ENVIRONMENT` is `prod` — do not enable persistence in production. Tokens persisted to disk are sensitive and should never be stored in shared or committed files.
- **How it works:** The app accepts admin credentials via the `x-admin-token` header or the `admin_token` cookie only (query parameters are no longer accepted). Sensitive comparisons use a timing-safe compare to reduce attack surface.
- **Recommended workflow:** For local setup prefer manual, ephemeral methods: set `process.env.ADMIN_API_TOKEN` in your shell, or use the admin setup endpoint with `ALLOW_PERSIST_ADMIN_TOKEN=true` in a safe local `.env` copy. After testing, unset or rotate the token.
- **If compromised:** Rotate the token immediately and remove it from any persisted `.env` files.

Examples (local/dev only):

```powershell
# temporary in-process (preferred for local testing)
setx ADMIN_API_TOKEN "your-token-value"

# OR to opt-in to persistence for the setup endpoint (dev only)
# add to your local .env: ALLOW_PERSIST_ADMIN_TOKEN=true
```

<p align="right">(<a href="#top">back to top</a>)</p>

<!-- ROADMAP -->
## Roadmap

* [x] Connected auth to account
* [x] Connected ChatClient
* [x] connected to PubSub(Dont Use Anymore)
* [x] connected to EventSub with websockets
* [x] add commands
  * [x] commands load from there own .ts file
  * [x] convert followage/accountage to years,months,day,hours,minutes,seconds
  * [x] convert uptime to display days,hours,minutes,seconds(24 hour streams)
* [x] add word detection to send commands without prefix
* [x] create channelPoints with userToken to modify the channel points with commands [Hard Coded ChannelPoints]
* [x] Advanced Lurk Command
* [X] Timer Command
* [x] Counters
* [x] Quotes System?
* [x] Viewer Watch Time?
* [x] Virtual Currency System
  * [x] duel
  * [x] dig
  * [x] Heist
  * [x] Gamble
* [x] Que/delay webhooks being sent to avoid being rate limited by the Discord API

### Today (2025-10-13)

* Added comprehensive unit tests covering:
  * `authProvider` token preloading and chat-provider registration fallbacks.
  * OAuth callback token exchange and persistence (`/api/v1/auth/twitch/callback`).
  * Chat helper `getUsernamesFromDatabase()` behavior for success and failure.
* Improved OAuth callback logging and normalization of returned scopes (code path exercised by tests).
* Implemented a dedicated chat auth provider and fallbacks to ensure the bot account is registered for the `chat` intent (dev-only forced mapping remains as a temporary workaround).
* Added debug logging around chat message parsing and command handling to aid diagnosis of why commands may not run.
* Started refactor to defer EventSub subscription registration until the websocket session is ready and added scaffolding for restart/retry logic (work in progress).

Notes: these changes include tests and mocks so the project can run unit tests without external Twitch services. See `CHANGELOG.md` for a detailed list of edits made on this date.

See the [open issues](https://github.com/skullgaming31/OpenDevBot/issues) for a full list of proposed features (and known issues).

<p align="right">(<a href="#top">back to top</a>)</p>

<!-- CONTRIBUTING -->
## Contributing

Contributions are what make the open source community such an amazing place to learn, inspire, and create. Any contributions you make are **greatly appreciated**.

If you have a suggestion that would make this better, please fork the repo and create a pull request. You can also simply open an issue with the tag "enhancement".
Don't forget to give the project a star! Thanks again!

1. Fork the Project
2. Create your Feature Branch (`git checkout -b feature`)
3. Commit your Changes (`git commit -m 'describe your feature'`)
4. Push to the Branch (`git push origin feature`)
5. Open a Pull Request

<p align="right">(<a href="#top">back to top</a>)</p>

<!-- LICENSE -->
## License

Distributed under the MIT License. See `LICENSE` for more information.

<p align="right">(<a href="#top">back to top</a>)</p>

<!-- CONTACT -->
## Contact

<h3>📫 How to reach me:</h3>

[canadiendragon](https://twitter.com/canadiendragon1)<br />
[Email](skullgamingg31@gmail.com)

Other Projects: [Projects](https://github.com/SkullGaming31?tab=repositories)

<p align="right">(<a href="#top">back to top</a>)</p>

<!-- ACKNOWLEDGMENTS -->
## Acknowledgments

* Twitch for the Helix API, IRC chat, and EventSub protocols

<p align="right">(<a href="#top">back to top</a>)</p>

<!-- MARKDOWN LINKS & IMAGES -->
<!-- https://www.markdownguide.org/basic-syntax/#reference-style-links -->
[contributors-shield]: https://img.shields.io/github/contributors/SkullGaming31/OpenDevBot.svg?style=for-the-badge
[contributors-url]: https://github.com/SkullGaming31/skullbot/graphs/contributors
[forks-shield]: https://img.shields.io/github/forks/SkullGaming31/OpenDevBot.svg?style=for-the-badge
[forks-url]: https://github.com/SkullGaming31/OpenDevBot/network/members
[stars-shield]: https://img.shields.io/github/stars/SkullGaming31/OpenDevBot.svg?style=for-the-badge
[stars-url]: https://github.com/SkullGaming31/OpenDevBot/stargazers
[issues-shield]: https://img.shields.io/github/issues/SkullGaming31/OpenDevBot.svg?style=for-the-badge
[issues-url]: https://github.com/SkullGaming31/OpenDevBot/issues
[license-shield]: https://img.shields.io/github/license/SkullGaming31/OpenDevBot.svg?style=for-the-badge
[license-url]: https://github.com/SkullGaming31/OpenDevBot/blob/master/LICENSE
