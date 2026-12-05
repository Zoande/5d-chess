# EliteAuth pilot on 5D Chess

The embedded Node 24 backend owns its existing `chess.sqlite` and starts through
`dist/server.mjs`. EliteAuth verifies and derives account credentials outside the
write lock. It then uses Chess's synchronous unit of work to recheck the
observed credential, generation and account status. Signup commits its
game-initialized account and session together. The physical schema, canonical
names and account ordinals stay in place. Account changes continue to run
through the same transaction owner as ratings, wallet, inventory and City.

Legacy passwords use Node scrypt with the original salt as literal text and
a 64-byte hex digest. Chess usually generated 32-character hex salts. The
shared verifier also accepts the original literal text in imported records. Existing salt and hash fields stay in place,
including after sign-in. New accounts use the shared `scrypt-v1` format.
Chess room passwords retain their existing verifier. The current username
and password rules, reserved custody and economy names, and fixed 30-day
cookie stay in effect. Still-valid legacy cookies work across restart.
HTTP and City use the same indexed session hash, deadline and account
generation checks. Chess does not expose new password, admin or session
management endpoints in this pilot.

## Separate builds

`npm ci && npm run build:frontend` builds the static Worker and public assets.
Use that command to compile the static preview with the public lockfile.
The `deploy` script runs the same frontend build before calling Wrangler.

Install and attach the locked private package in a private checkout, then
run `npm run build` and `npm run server` for the Pi backend. The combined
build produces Node and matching frontend assets. Keep the separate
static preview in its own checkout because its build recreates `dist`.

Follow the [private backend install guide](private-backend-install.md)
for the separate npm lock, install, and runtime link.

## Backup and rollback

Use the existing SQLite backup and integrity checks before cutover. Rehearse
recovery against an independent copy and preserve the current database and
its sidecars before replacing anything. Synthetic integration exercised
three cases.

| Scenario | Classification |
| --- | --- |
| Source rollback before writes of modern credentials or account revocation state | The pinned SQLite server read the pilot session and kept a room seat acquired after cutover. Existing password and gameplay writes remain readable in this window. Stop the pilot before reverting. |
| New EliteAuth account, credential rotation, or account revocation state | Forward fix or a compatible rollback build. The pinned reader cannot verify modern credentials and does not enforce the newer account state semantics. Keep the current database so later gameplay and account records can be recovered together. |
| Verified pre-cutover SQLite backup | Restore-based recovery. The pinned Node server accepted the legacy password. The later synthetic signup and room-seat write were absent. Treat every later write as potentially lost. |

The older JSON recovery procedure can recover legacy-format data only. Exporting
modern credentials to JSON does not make them usable by a legacy reader.
Review current data against the agreed credential format before any downgrade.
Coordinated backups, the deployed topology and operator recovery remain
production rollout gates.
