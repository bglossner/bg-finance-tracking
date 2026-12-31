# Import into the real budget

Run these commands from the checkout on the WSL machine set up in
[Windows setup](WINDOWS_SETUP.md).

## Set up each account once

Edit `$BGFIN_REAL_ROOT/config/accounts.json`. Add one alias for each open
Actual account. Replace `XXXX`, `YYYY`, `ZZZZ`, `WWWW` or `VVVV` in `last4` and
`filename` with the account's four digits.

```json
{
  "chase-checking": { "bank": "chase", "actualAccount": "<Chase Actual ID>", "last4": "XXXX", "filename": "ChaseXXXX_Activity*.[qQ][fF][xX]" },
  "sofi-checking": { "bank": "sofi", "actualAccount": "<SoFi Actual ID>", "last4": "YYYY", "filename": "SoFiYYYY_Activity*.[cC][sS][vV]" },
  "bofa-deposit": { "bank": "bofa", "family": "deposit", "actualAccount": "<BofA deposit Actual ID>", "last4": "ZZZZ", "filename": "BofAZZZZ_Activity*.[cC][sS][vV]" },
  "bofa-card": { "bank": "bofa", "family": "card", "actualAccount": "<BofA card Actual ID>", "last4": "WWWW", "filename": "BofAWWWW_Activity*.[cC][sS][vV]" },
  "target-card": { "bank": "target", "actualAccount": "<Target Actual ID>", "last4": "VVVV", "filename": "TargetVVVV_Activity*.[qQ][fF][xX]" }
}
```

- **Alias** is the folder name, such as `bofa-card`. Start it with a letter or digit. Use letters, digits, hyphens and underscores. Keep account details out of aliases.
- **actualAccount** is the ID from the account URL in Actual, or its unique open account name. Use a different account for each alias.
- **bank** selects the file format and defaults to `chase`. **family** checks whether a BofA CSV is a deposit or card export.
- **last4** is the bank account's four-digit suffix. The importer checks it against QFX account IDs. **filename** is the case-sensitive pattern for automatic routing. The bracketed letters accept either case in the extension.

## Drop, import, check

1. Use Chase or Target **QFX**, SoFi **CSV**, or BofA **CSV**. Put a file directly in
   `$BGFIN_REAL_ROOT/intake/inbox/` if its name matches the configured pattern.
   QFX can also route by account suffix when exactly one alias matches.
   For bank-native CSVs and files with ambiguous names or suffixes, put the file
   in `$BGFIN_REAL_ROOT/intake/inbox/<alias>/`. Create that directory with
   `mkdir -m 700`. QFX must still agree with the alias when it has an account ID.
2. Copy with an extra `.part` suffix, such as `download.csv.part`. After copying,
   rename it to its final name. Wait at least 10 seconds after the last write
   unless `BGFIN_MIN_FILE_AGE_SECONDS` in `config/actual.env` sets another interval.
3. In WSL, use the root from setup. Run the build line after pulling updates.
   The updated Dockerfile sets application permissions during the build, so
   the earlier checkout `chmod` is no longer needed.

   ```sh
   export BGFIN_REAL_ROOT="$HOME/.local/share/bg-finance-tracking/real"
   docker --host unix:///var/run/docker.sock build --tag bgfin-job:real -f ops/docker/Dockerfile.job .
   ops/real/import.sh
   ops/real/status.sh
   ```

For example, `files=1 duplicates=0 added=2 updated=0 skipped=0 stale=0 too_new=0` means
one file finished and two transactions were added. A replay can add zero.
If a completed file is still too new, a successful run reports how many
files are waiting and how long to wait before retrying. The `too_new`
summary counts those files even when `files=0`. The age check uses
the file's last write time. A rename leaves that time intact.
Completed files go to `intake/archive/<alias>/YYYY/`. Rejected files go to
`intake/quarantine/` with a `.reason.txt` file. A rejected file can leave
`files=0` with a successful exit. Status shows how many inbox files are
waiting, held in `.processing`, too new, or ignored. It counts quarantine
statements and reason notes separately and shows how many notes give each reason.

The `skipped` total counts rows that added or updated no transaction. SoFi reports
rows without `Posted` status separately as `<alias>: skipped pending: N`.
Include those dates in a later export after they post. A pending-only SoFi
file or empty BofA file with no balance can archive without advancing the
latest posted date.

## Reset starting balances

The first successful file with a valid balance sets the starting balance if
there is no saved checkpoint. Look for `<alias>: balance check: matches as of YYYY-MM-DD`.
A mismatch still imports the file. For an existing account, drop a fresh
statement with a balance. Repeat the flag to reset several selected aliases.

```sh
ops/real/import.sh --set-starting-balance chase-checking --set-starting-balance chase-card
```

Alternatively use `ops/real/import.sh --set-starting-balance-all` on its own.
For each alias, this uses the newest balance in the current run after its
other files import. The balance date must reach the latest activity date
in Actual and the rows imported in this run. The importer checks again
before writing the opening balance and excludes existing opening rows.
Each completed alias reports a reset or skip reason. This mode skips older balances and accounts without a
balance-bearing file.

For BofA cards, enter or reconcile the opening balance in Actual. Their CSV has
no statement balance. For BofA card rows without references, export whole days
in overlapping files so identical same-day rows can be counted consistently.

## Troubleshoot

Run `ops/real/status.sh` first. For a quarantined file, read the reported reason
and fix it using the table. Find that file and its matching `.reason.txt` locally
in `$BGFIN_REAL_ROOT/intake/quarantine/`. Move the statement back to
`$BGFIN_REAL_ROOT/intake/inbox/` with the original filename, or place it in
`inbox/<alias>/` with the correct extension. Delete its old `.reason.txt`,
then run `ops/real/import.sh` again. Use a fresh download if the file is damaged.
Import failure messages begin with `Real budget:`.

| Output or symptom | Fix |
| --- | --- |
| `Real budget: Set BGFIN_REAL_ROOT explicitly.` | Run the export above in the same WSL shell. |
| `Real budget: BGFIN_REAL_ROOT must be an absolute path.` · `Cannot resolve BGFIN_REAL_ROOT.` · `BGFIN_REAL_ROOT cannot contain commas or line breaks.` · `BGFIN_REAL_ROOT must be outside /tmp.` · `Choose a dedicated directory outside the checkout.` · `BGFIN_REAL_ROOT must be outside every Git checkout.` · `Use a directory for BGFIN_REAL_ROOT, without a symlink at the root.` | Use the dedicated absolute directory from setup. The wrapper prefixes each message with `Real budget: `. |
| `Real budget: Use an owner-only directory (0700) at <path>.` · `Real budget: Use a private regular file (0600) at <path>.` · `Real budget: Could not count files in <directory>.` | Use WSL-owned directories and give them mode `700`. Both config files must be owned by the importing user, regular files with one link and mode `600`. Make sure that user can read the dropped statements and can write into intake. |
| `Check the intake directory ownership and permissions.` · `Check the inbox directory ownership and permissions.` · `Check the alias folder directory ownership and permissions.` · `Check the processing directory ownership and permissions.` · `Check the archive directory ownership and permissions.` · `Check the quarantine directory ownership and permissions.` · `Check the state directory ownership and permissions.` | Set the named directory to mode `700`, owned by the WSL user. The alias folder is under `intake/inbox/`. Processing means `inbox/.processing/`. Archive also covers its account and year folders. State covers its cache directory. The message can also name the budget root or config directory. |
| `Use a private regular file (0600) for config/actual.env.` · `Use a private regular file (0600) for config/accounts.json.` · `Expected a private state file owned by the importer.` | Use a regular file with one link, owned by the WSL user, with mode `600`. For state, check `intake/state/accounts.json`. |
| `Real budget: Expected literal KEY=value lines in config/actual.env.` · `Unexpected setting in config/actual.env.` · `Duplicate setting in config/actual.env.` · `Set <key> in config/actual.env before importing.` · `config/actual.env must point to the real Actual server and Docker network.` | Compare the private file with [the env template](ops/real/actual.env.example). Use one literal value per approved key. Fill in the budget Sync ID and password. |
| `Real budget: Set each last4 to four digits in a valid config/accounts.json.` · `Set each actualAccount in config/accounts.json before importing.` · `Use a different actualAccount for each alias in config/accounts.json.` | Correct the private mapping using the example above. |
| `Real budget: Cannot query the local Docker daemon.` · `Run setup.sh to start the real Actual server.` · `Expected one Actual server in the real Compose project.` · `Cannot inspect the real Actual server.` · `The real Actual server belongs to a different data root.` · `The real Actual server must be on the real Docker network.` | Start local Docker and check access to its socket. Check status with the root from setup. Follow the [setup guide](WINDOWS_SETUP.md) if the server is absent or stopped. |
| `Rebuild the job image to enable bank CSV imports.` | Run the printed build command from the checkout, then run `ops/real/import.sh` again. The image lacks the required CSV option. |
| `Rebuild the job image to reset several starting balances.` | Run the printed build command before retrying a multi-account reset. |
| `The job image is not readable by your user. Rebuild it:` · `Cannot read package config /app/package.json: permission denied.` | Rebuild using the command above and retry the import. The old wrapper could show only `Import failed (exit 1)` for this first-run error. The updated build handles owner-only checkouts without a checkout `chmod`. |
| `Cannot inspect the job image. Check Docker and the local job image.` · `Could not check bank CSV support in the job image. Check Docker and the local job image.` | Check access to local Docker and run the build command above to make sure `bgfin-job:real` exists and can start. |
| `Real budget: Drop-folder intake has no dry-run mode. See Real budget setup in README.md for single-file validation.` · `Usage: import.sh [--set-starting-balance ALIAS ... \| --set-starting-balance-all] (set BGFIN_REAL_ROOT).` | Run the wrapper with no arguments for a normal import. See the [single-file preview](README.md#real-budget-setup-glossner) for dry runs. |
| `Unknown account alias for --set-starting-balance.` · `Duplicate account alias for --set-starting-balance.` · `Choose --set-starting-balance-all or --set-starting-balance ALIAS.` | Specify each configured alias at most once or use the all-accounts option on its own. |
| `Usage: inbox-cli.js [--qfx-only \| --qfx-or-bank-csv] [--set-starting-balance ALIAS ... \| --set-starting-balance-all]` | Run `ops/real/import.sh` with no arguments for a normal import. Rebuild the job image if the wrapper and image came from different checkouts. |
| `Usage: inbox-cli.js [--qfx-only \| --qfx-or-bank-csv] [--set-starting-balance ALIAS]` | This usage is from an older job image. Rebuild before using multi-account resets. |
| `Set ACTUAL_SERVER_URL.` · `Set ACTUAL_SERVER_URL to a valid HTTP or HTTPS URL.` | Use `ACTUAL_SERVER_URL=http://actual-server:5006` in the private env file. |
| `Set ACTUAL_SERVER_PASSWORD.` · `Set ACTUAL_BUDGET_SYNC_ID.` · `Set ACTUAL_CACHE_DIR.` | Re-enter the password or Sync ID locally. Use plain text without invisible characters. The wrapper sets the cache automatically. Rebuild if it is missing. |
| `Set BGFIN_DATA_DIR to a private data root outside the repository.` · `BGFIN_DATA_DIR must use an absolute path with an existing, canonical parent.` · `BGFIN_DATA_DIR must be outside the repository.` | Use the dedicated WSL root from setup and the supplied wrapper. Its job mounts intake at `/intake`, outside the container checkout. |
| `Set BGFIN_HISTORY_CUTOFF to a valid YYYY-MM-DD date (years 1000–9999).` · `Set BGFIN_MIN_FILE_AGE_SECONDS to a nonnegative integer.` · `Set BGFIN_STALE_DAYS to a nonnegative integer.` | Edit `config/actual.env` locally. Replace the cutoff placeholder with the first export date. Use whole numbers for age and stale-day settings. |
| `Inbox import lock is held.` | Wait for the current manual or scheduled import to finish, then retry. |
| `Cannot acquire inbox import lock. Check that flock is installed.` · `Invalid inbox lock record.` | Rebuild the job image if `flock` is missing. For an invalid record, check that `intake/state/import.lock` is a regular file after all imports finish. |
| `Cannot read accounts configuration. Set BGFIN_ACCOUNTS_FILE or create config/accounts.json.` · `Invalid accounts configuration. Expected aliases with actualAccount, last4, filename, an optional supported bank and an optional BofA family (deposit or card).` · `Configure at least one account alias.` · `Configure at least one alias using letters, digits, underscores or hyphens.` | Check the private mapping against the examples above. |
| `An account destination changed. Use a separate intake data root.` | Restore the previous destination for that alias or set up separate intake for the new account. |
| `Inbox, archive and quarantine must be on the same filesystem.` · `Archive crosses filesystems.` | Keep intake, its archive subfolders, and quarantine on one WSL filesystem. |
| `inbox too new: N` | Wait for the minimum age or check the WSL clock if the file's timestamp is in the future. |
| `N files are too new to import yet. Run again in Ns.` | Leave the files in the inbox and retry after the stated wait. A wait of `0s` means they may now be eligible. |
| `inbox ignored: N` | Finish copying and remove any final `.part`, `.crdownload`, `.download` or `.tmp` suffix. Use the top-level inbox or one alias folder. |
| `inbox processing: N` | The importer has claimed the files. If the last run failed, check the budget connection and intake permissions, then retry. Leave these files in place. |
| `Import failed (exit <n>). Check Docker and job time limits.` | Check Docker. Exit 125 can mean the container failed to start. Exit 124 means the job timed out. |
| `Import failed (exit 1). The job exited before reporting a known intake stage. Check Docker and the job image.` · `Cannot read the import diagnostics registry. Check the checkout.` | Confirm the checkout is up to date and rebuild the job image. Check access to local Docker. |
| `Import failed while checking configuration. Check the account mapping and settings.` · `Import failed while opening the intake root. Check the mount and permissions.` · `Import failed while acquiring or releasing the intake lock. Check the state directory.` | Check the private settings, intake mount, or state directory named by the message. Wait for any active import to finish before retrying. |
| `Import failed while claiming or preparing inbox files. Check inbox permissions and the statement format.` · `Inbox directory moved.` · `Invalid claimed job directory.` · `Invalid claimed job contents.` · `Claimed file changed.` · `Statement changed during intake.` | Finish copying each export before renaming it. Check inbox permissions and leave claimed files in place for retry. |
| `Import failed while connecting to the Actual budget. Check the server and budget settings.` · `The alias must resolve to exactly one open account in the selected budget.` | Check the server, private budget settings, and the alias's Actual account. |
| `Import failed while importing or archiving statements. Check the budget and intake directories.` · `Actual rejected the import.` | Check the target account, file format, intake permissions, and disk space. Leave claimed files in place for retry. |
| `Inbox directory could not be scanned. Check its ownership and permissions.` · `A file could not be prepared and remains pending. Check file permissions and statement parser availability.` | Check the inbox and alias folder permissions and make sure the WSL user can read the export. Leave claimed files in place for retry. |
| `intake failed. Check the budget connection and data directories before retrying.` | Check the Actual connection, account mapping, intake permissions and free disk space. Leave claimed files in place for retry. |
| `Inbox intake could not start. Check configuration and permissions.` | This wording can come from an older image. Rebuild and retry for the stage-specific reason. |
| `starting balance was not set. Drop a completed statement with a valid balance and retry.` · `Supply a statement with a valid balance for the selected alias.` | Drop an eligible file with a dated balance for that alias. Check routing, file age and quarantine. |
| `Starting balance is ambiguous. Keep one standalone opening transaction before retrying.` · `Actual supports opening dates from 1995-01-01 onward.` | Resolve duplicate, split or transfer opening entries in Actual, or use a supported opening date and history cutoff. Then retry. |
| `Actual balance exceeds the supported range.` · `Actual opening amount exceeds the supported range.` · `Starting balance exceeds the supported range.` | Check the statement balance and the account's opening entry in Actual for an out-of-range amount. |

| Quarantine reason | Fix |
| --- | --- |
| `Unmatched statement account.` · `Ambiguous statement account.` | Use the correct alias folder or fix the pattern and suffix. For CSV, check `bank` too. |
| `Unknown account alias.` · `Statement has no account identifier. Supply --account explicitly.` · `Statement could not be routed.` | Use a configured alias folder for the drop-folder import. |
| `Statement account conflicts with the selected alias.` · `Statement account conflicts with the filename match.` | Verify the QFX account and correct the alias or file placement. |
| `Expected a single checking or card account in the statement.` · `Invalid statement account identifier.` | Download a fresh Chase QFX for a single checking or card account. |
| `Unsupported file extension.` · `Unsupported file extension for the selected account bank.` | Use QFX for Chase and CSV for SoFi or BofA. An omitted `bank` makes CSV route as Chase or fail to match. An old image can also reject CSV. Set the bank, rebuild and copy the original export back into the correct inbox folder. |
| `Symbolic links are not accepted.` · `Expected a standalone regular file.` | Copy the export as a new regular file. |
| `Invalid Chase statement.` · `Unrecognized CSV headers.` · `Unrecognized BofA CSV headers.` · `BofA CSV layout conflicts with the configured account family.` | Re-export the expected file type for the account and check the alias's bank and family. |
| `CSV has an unclosed quoted field.` · `CSV has an invalid field delimiter.` · `A CSV row has the wrong number of columns.` · `A BofA CSV row has the wrong number of columns.` · `SoFi CSV is not valid UTF-8.` · `BofA CSV is not valid UTF-8.` | Copy the complete original export again. If the original is malformed, download it again from the bank. |
| `SoFi CSV has an invalid posting date.` · `SoFi CSV has a missing description or type.` · `SoFi CSV has an invalid transaction amount.` | Download a fresh SoFi activity CSV covering the same posted dates. |
| `BofA CSV has an invalid date.` · `BofA CSV has an invalid amount.` · `BofA CSV has an amount outside the supported range.` · `BofA CSV has a missing description or payee.` · `BofA CSV has an invalid reference number.` · `BofA CSV repeats an identical row with the same reference number.` | Download a fresh BofA CSV. If an older image rejects blank references or distinct charges that share a reference, rebuild and retry the original export. |
| `A saved BofA card reference could not be matched safely. Check Actual and export all rows for that reference.` | Compare the saved transaction in Actual and export both the purchase and fee together. Resolve any ambiguous saved row in Actual before retrying. |
| `BofA CSV has an invalid summary row.` · `BofA CSV has an unrecognized or repeated summary row.` · `BofA CSV has activity or a closing balance before its opening balance date.` · `BofA CSV summary does not match its transaction rows.` · `BofA CSV has an unexpected opening balance row.` · `BofA CSV has a transaction after the ending balance date.` | Download the original deposit export with its complete summary and transaction rows. |
| `Statement was rejected.` · `Unrecognized quarantine reason.` | Check the file type and account mapping locally. Rebuild the image and try a fresh export from the bank. |
