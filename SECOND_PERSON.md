# Add a second person

Use one Actual Budget server with a second budget file if both people are
comfortable sharing access to their unencrypted budgets. Give the second
person a separate browser profile, import directory and scheduled task.
For private budgets with separate server passwords, use separate machines or
VMs with their own Docker daemons.

## Share the server and create a second budget

1. In the second person's browser profile, open the existing Actual server
   and sign in with its server password. Open the budget file list and choose
   **Create new file**. Give the file a distinct name and create an Actual
   account for each of that person's bank accounts. Start at zero for
   accounts whose statements supply a ledger balance. For BofA cards, enter
   the posted balance at the close of the day before the first export date.
   Enter debt as a negative amount and a credit balance as positive. If
   Actual creates a **Starting Balance** transaction, date it to that prior
   day. Reconcile the cards manually. [Actual starting balances](https://github.com/actualbudget/actual/blob/v26.11.0/packages/docs/docs/getting-started/starting-fresh.md#how-to-setup-accounts)

   Copy the new file's **Sync ID** from **Settings > Advanced**. Actual 26.11
   supports multiple files on one server. [Actual sync guide](https://github.com/actualbudget/actual/blob/v26.11.0/packages/docs/docs/getting-started/sync.md#getting-started) · [Actual API setup](https://github.com/actualbudget/actual/blob/v26.11.0/packages/docs/docs/api/index.md#connecting-to-a-remote-server)
2. Install the [bank userscripts](userscripts/README.md) in that profile.
   Have each person sign in with their own bank logins. Bank sessions,
   Tampermonkey installations and the scripts' saved export dates are local to
   the browser profile. Save exports to distinct download folders.
3. From the repo root in WSL or Linux, create an owner-only second
   `BGFIN_REAL_ROOT` on the Linux filesystem. The commands assume the first
   setup already created the parent directory.

   ```bash
   export BGFIN_REAL_ROOT="$(realpath -m -- "$HOME/.local/share/bg-finance-tracking/second")"
   mkdir -m 700 "$BGFIN_REAL_ROOT" &&
     install -d -m 700 "$BGFIN_REAL_ROOT/config" "$BGFIN_REAL_ROOT/intake" "$BGFIN_REAL_ROOT/intake/inbox" &&
     install -m 600 ops/real/actual.env.example "$BGFIN_REAL_ROOT/config/actual.env" &&
     install -m 600 config/accounts.example.json "$BGFIN_REAL_ROOT/config/accounts.json"
   ```

4. Edit the second root's `config/accounts.json` and remove unused aliases.
   Use a distinct account ID from the **second** budget for each alias
   and set its bank, suffix and filename glob.
   In the second root's `config/actual.env`, fill in `ACTUAL_SERVER_PASSWORD`
   with the shared server password, `ACTUAL_BUDGET_SYNC_ID` with the second
   budget's Sync ID, and `BGFIN_HISTORY_CUTOFF` with the first export date.
   Set `ACTUAL_E2E_PASSWORD` if that budget uses end-to-end encryption. Keep
   `ACTUAL_SERVER_URL=http://actual-server:5006` and
   `BGFIN_DOCKER_NETWORK=bgfin-real_default`. Add these two literal lines,
   replacing the path with the second root's absolute path:

   ```dotenv
   BGFIN_JOB_IMAGE=bgfin-job:real
   BGFIN_ACCOUNTS_FILE=/absolute/path/to/second/config/accounts.json
   ```

5. Export each account from the cutoff date, inclusive. With the shared
   server running and its job image built, drop a finished
   statement into the second root's `intake/inbox/`. Use the
   [copy and rename steps](WINDOWS_SETUP.md#6-drop-bank-exports-weekly) with
   that inbox path and allow the minimum file age to elapse (10 seconds by
   default). Run:

   ```bash
   BGFIN_DATA_DIR="$BGFIN_REAL_ROOT/intake" \
     BGFIN_ENV_FILE="$BGFIN_REAL_ROOT/config/actual.env" ops/schedule/run-import.sh
   tail -n 5 "$BGFIN_REAL_ROOT/intake/logs/import.log"
   ```

   Confirm the counts in the log and the new transactions and balance in the
   second budget. The wrapper keeps the schedule lock, importer state,
   Actual cache, archive and quarantine under this intake. The real
   `setup.sh`, `import.sh` and `status.sh` are tied to the server's original
   data root. Use the generic wrapper for the second intake.

### Schedule the second intake

In WSL, save the following as `~/.local/bin/bgfin-second-scheduled` and run
`chmod 700 ~/.local/bin/bgfin-second-scheduled`. Run `mkdir -p ~/.local/bin`
first if needed. Adjust the checkout path, original server root and port to
match the existing setup. The launcher can start the shared server after WSL
has stopped, using the original root for server setup and the second root
for imports.

```bash
#!/bin/bash -p
set -euo pipefail
export PATH=/usr/bin:/bin
unset DOCKER_CONTEXT
original_root="$(realpath -e -- "$HOME/.local/share/bg-finance-tracking/real")"
second_root="$(realpath -e -- "$HOME/.local/share/bg-finance-tracking/second")"
cd "$HOME/github/bg-finance-tracking"
if ! timeout 60 bash -c 'until docker -H unix:///var/run/docker.sock info >/dev/null 2>&1; do sleep 2; done'; then
  echo 'Docker socket unavailable after 60 seconds.' >&2
  exit 1
fi
BGFIN_REAL_ROOT="$original_root" BGFIN_REAL_PORT=5007 ops/real/setup.sh
export BGFIN_DATA_DIR="$second_root/intake"
export BGFIN_ENV_FILE="$second_root/config/actual.env"
exec ops/schedule/run-import.sh
```

Create **BGFin Second Import** using the
[Windows scheduler settings](WINDOWS_SETUP.md#7-schedule-hourly-imports-from-windows).
Use the same WSL distro and Linux user that own the import files. Set the
second task to run a few minutes apart from the first to reduce simultaneous
server starts. Use the output of this command as the new task's arguments for
`wsl.exe`, substituting the registered distro name if needed:

```bash
printf -- '-d Ubuntu-24.04 -u %s -- /bin/bash -p "%s/.local/bin/bgfin-second-scheduled"\n' "$(id -un)" "$HOME"
```

On Linux with systemd, copy the [service and timer](ops/schedule) under a
distinct name such as `bgfin-second-import`. Set
`ExecStart=/bin/bash -p %h/.local/bin/bgfin-second-scheduled` and
`TimeoutStartSec=16min` to allow for server startup and import. Remove the
two `Environment` lines since the launcher supplies the paths. Run the new
task on demand first and check its result and the second intake log.

### Privacy and backups

- Both people can list and open both unencrypted budgets with the shared
  server password. Distinct Sync IDs select files. Distinct per-budget
  encryption passwords can protect budget contents, but a shared-password
  user can still remove the encrypted server file. Local browser copies,
  importer caches and exports also need protection. Browser profiles
  separate sessions, and a shared OS login can access both profiles and
  both private file trees. [Actual encryption and sync](https://github.com/actualbudget/actual/blob/v26.11.0/packages/docs/docs/getting-started/sync.md#end-to-end-encryption)
- Actual 26.11 also supports separate OpenID/OAuth2 identities and per-file
  access for Basic users. Admins can manage access and ownership. The current
  importer uses the server password, so an OpenID-only server needs a separate
  automation solution. Keeping password login enabled preserves the existing
  shared-password access. [Actual OpenID setup](https://github.com/actualbudget/actual/blob/v26.11.0/packages/docs/docs/config/oauth-auth.md) · [Actual multi-user access](https://github.com/actualbudget/actual/blob/v26.11.0/packages/docs/docs/config/multi-user.md)
- Export each budget from **Settings > Export data** and store the ZIPs on
  encrypted storage. For a full backup, pause both tasks, wait for imports to
  finish, and stop the shared server using the
  [existing backup procedure](WINDOWS_SETUP.md#8-back-up-and-restore). Back
  up the original root (it holds both server budgets) and the second root
  (config, statements and checkpoints). Restrict access and verify an
  off-machine copy. [Actual backup guide](https://github.com/actualbudget/actual/blob/v26.11.0/packages/docs/docs/backup-restore/backup.md)

## Run two separate stacks

The current real scripts support one stack per local Docker daemon.
`BGFIN_REAL_PORT` changes the loopback port, but both setups still look for
`bgfin-real` and its `bgfin-real_default` network. When setup finds the
existing server, it rejects a different data root. A second stack on the same
daemon needs a configurable project and matching network in setup, import,
status and the config template, plus a distinct root, loopback port and
scheduled task. The job image can be shared when both stacks run the same
code. Separate machines or VMs can each follow the
[Windows setup guide](WINDOWS_SETUP.md) with their own credentials and backups.

## Checklist

- [ ] Separate browser profile, bank logins and download destination
- [ ] Second budget, its Sync ID and its own account mappings
- [ ] Owner-only second root, independent intake and successful first import
- [ ] Distinct scheduled task verified against the second intake
- [ ] Both people agree who can see each budget and who can restore its backup
