# Multiplayer setup on a Raspberry Pi

The online edition uses one Node.js process for authentication, static files, and up to 50 active games. The server stores accounts, sessions, rooms, and games in `DATA_DIR/chess.sqlite` using SQLite WAL. Keep that directory on persistent storage. Passwords use salted scrypt hashes, and session cookies are HTTP-only. A game starts when all four seats are filled. Each surviving player can lock one private plan per round; the server resolves the round after everyone locks. There is no turn timer or automatic pass.

Use Node.js 24 or later. From the checkout:

```sh
npm ci --include=dev
npm run build:frontend
```

The frontend build uses the public lockfile. For the integrated Node backend, set `CHESS_DATA_DIR` to its persistent data
directory and follow the [private backend preparation](eliteauth-local.md#separate-builds)
before running the full build and starting the server:

```sh
npm run build
DATA_DIR="$CHESS_DATA_DIR" HOST=127.0.0.1 PORT=4174 npm run server
```

The production deployment uses **https://chess.316123.nl/**, which redirects to `/chess/`. Cloudflare's static Worker serves all chess pages and assets. Only requests matching hostname `chess.316123.nl` and path `^/api/.*` enter the dedicated `5d-chess-pi` tunnel and reach `http://127.0.0.1:4174`; the tunnel catch-all returns 404. Pages and API share an origin, so no frontend API URL or CORS change is needed. Keep the original Host header and `X-Forwarded-Proto: https` for origin checks and Secure cookies. The previous apex-domain chess Worker routes are removed.

On the Pi, the checkout is `/home/pablo/5d-chess`, persistent data is `/home/pablo/chess-data`, and deployment configuration is `/home/pablo/chess-ops/ecosystem.config.cjs`. PM2 runs `5d-chess` as one Node fork and `5d-chess-tunnel` as a separate cloudflared fork, with automatic restarts. The existing `pm2-pablo` boot service restores the saved process list. Tunnel credentials are read from a private token file outside the repository. Change only these two named processes during maintenance; do not restart all PM2 services.

The landing page remains the local game for visitors who are logged out. Logged-in visitors go to the lobby; Local play opens the same local game. Public rooms appear in the Join game list, while password rooms require their four-letter code and password. Continue game lists every room the account joined, including completed games.

Set `DATA_DIR` to a directory writable by the service account. An existing `multiplayer.json` is a one-time import source and is retained after migration. A restart loads committed accounts, sessions, rooms, and game progress from SQLite. Use `npm run data:check` and `npm run data:backup -- "$CHESS_BACKUP_PATH"` with the same `DATA_DIR`. The backup command includes committed WAL changes. Copying only the live database file can miss them. Follow the [storage runbook](server-storage.md#backups-inspection-and-rollback) and the [EliteAuth rollback decision](eliteauth-local.md#backup-and-rollback) before restoring or downgrading.

Run one application process. For a service manager, run `npm run server` from the repository directory with `DATA_DIR`, `HOST`, and `PORT` set in its environment. Rebuild after updating the branch, then restart that process.

`npm run deploy` is the original static Cloudflare Worker command. It does not deploy the Node multiplayer server.

## Update screen during redeployments

On the Pi, create an empty file named `update-in-progress` in the running server's data directory. For example, from the server's working directory with the same `DATA_DIR` setting:

```sh
touch "${DATA_DIR:-data}/update-in-progress"
```

Remove the flag when the new backend is ready:

```sh
rm -f "${DATA_DIR:-data}/update-in-progress"
```

The public `GET /api/health` stays healthy during a planned update and adds `"updating": true`. This flag controls the player-facing screen. It does not drain active matches or change their clocks; use the existing server shutdown procedure for that. No browser or public endpoint can change the flag.

New pages check immediately. Visible open pages check every 15 seconds and on connectivity changes. During an update players see **UPDATE IN PROGRESS**. A failed health probe brings up **SERVER UNREACHABLE**. Both offer Snake and an unrated, device-saved duel with Pip. Neither game submits moves or rewards to the API. Once the backend recovers, **Return to game** goes back to the original page. Players can finish a local game first.

Cloudflare serves the screen even when the Pi is down. On HTTPS (or localhost) a small service worker also caches the practice page, games and styles after a successful visit. That lets returning players reopen the screen if the frontend itself becomes unreachable. A first-time visitor needs the frontend to load once. Publishing this feature requires the frontend build and the Node backend; the operator flag is optional.
