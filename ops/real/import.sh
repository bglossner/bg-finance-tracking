#!/bin/bash -p
set +x
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

case ${1-} in
    --dry-run) fail 'Drop-folder intake has no dry-run mode. See Real budget setup in README.md for single-file validation.' ;;
esac
registry=$repo/src/import-diagnostics.json
declare -A reset_aliases=()
requires_batch_reset=0
validate_reset_options() {
    local reset_count=0 reset_all=0 errors conflict duplicate
    local usage='Usage: import.sh [--set-starting-balance ALIAS ... | --set-starting-balance-all] (set BGFIN_REAL_ROOT).'
    if (( $# == 0 )); then return; fi
    errors=$(jq -er '.failures | .conflictingResetFlags, .duplicateResetAlias' "$registry" 2>/dev/null) ||
        fail 'Cannot read the import diagnostics registry. Check the checkout.'
    conflict=${errors%%$'\n'*}
    duplicate=${errors#*$'\n'}
    while (( $# )); do
        case "$1" in
            --set-starting-balance)
                (( reset_all == 0 )) || fail "$conflict"
                [[ $# -ge 2 && $2 =~ ^[a-zA-Z0-9][a-zA-Z0-9_-]*$ ]] || fail "$usage"
                [[ ! ${reset_aliases[$2]+set} ]] || fail "$duplicate"
                reset_aliases[$2]=1
                (( reset_count += 1 ))
                shift 2 ;;
            --set-starting-balance-all)
                (( reset_count == 0 )) || fail "$conflict"
                (( reset_all == 0 )) || fail "$usage"
                reset_all=1
                shift ;;
            *) fail "$usage" ;;
        esac
    done
    if (( reset_all || reset_count > 1 )); then requires_batch_reset=1; fi
}
validate_reset_options "$@"
validate_real_root
BGFIN_DATA_DIR=$real_root/intake
BGFIN_ENV_FILE=$real_root/config/actual.env
BGFIN_ACCOUNTS_FILE=$real_root/config/accounts.json
private_dir "$real_root" 'Check the budget root directory ownership and permissions.'
private_dir "$real_root/config" 'Check the config directory ownership and permissions.'
private_dir "$BGFIN_DATA_DIR" 'Check the intake directory ownership and permissions.'
private_file "$BGFIN_ENV_FILE" 'Use a private regular file (0600) for config/actual.env.'
private_file "$BGFIN_ACCOUNTS_FILE" 'Use a private regular file (0600) for config/accounts.json.'

# Read literal settings once. Only these keys can reach Docker or the importer.
declare -A settings=()
while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    case "$line" in ''|\#*) continue ;; esac
    [[ $line == *=* ]] || fail 'Expected literal KEY=value lines in config/actual.env.'
    key=${line%%=*}
    case "$key" in
        ACTUAL_SERVER_URL|BGFIN_DOCKER_NETWORK|ACTUAL_SERVER_PASSWORD|ACTUAL_BUDGET_SYNC_ID|ACTUAL_E2E_PASSWORD|BGFIN_HISTORY_CUTOFF|BGFIN_MIN_FILE_AGE_SECONDS|BGFIN_STALE_DAYS) ;;
        *) fail 'Unexpected setting in config/actual.env.' ;;
    esac
    [[ ! ${settings[$key]+set} ]] || fail 'Duplicate setting in config/actual.env.'
    settings[$key]=${line#*=}
done < "$BGFIN_ENV_FILE"

for key in ACTUAL_SERVER_PASSWORD ACTUAL_BUDGET_SYNC_ID; do
    value=${settings[$key]-}
    [[ $value == *[![:space:]]* ]] || fail "Set $key in config/actual.env before importing."
done
[[ ${settings[ACTUAL_SERVER_URL]-} == http://actual-server:5006 && ${settings[BGFIN_DOCKER_NETWORK]-} == "$network" ]] ||
    fail 'config/actual.env must point to the real Actual server and Docker network.'
jq -es 'length == 1 and (.[0] | type == "object" and length > 0 and
    all(.[]; type == "object" and (.last4 | type == "string" and length == 4 and test("^[0-9]{4}$"))))' \
    "$BGFIN_ACCOUNTS_FILE" >/dev/null 2>&1 || fail 'Set each last4 to four digits in a valid config/accounts.json.'
jq -e 'all(.[]; .actualAccount | type == "string" and test("\\S") and (startswith("REPLACE_WITH_") | not))' \
    "$BGFIN_ACCOUNTS_FILE" >/dev/null 2>&1 || fail 'Set each actualAccount in config/accounts.json before importing.'
jq -e '[.[].actualAccount] | length == (unique | length)' "$BGFIN_ACCOUNTS_FILE" >/dev/null 2>&1 ||
    fail 'Use a different actualAccount for each alias in config/accounts.json.'
for alias in "${!reset_aliases[@]}"; do
    jq -e --arg alias "$alias" 'has($alias)' "$BGFIN_ACCOUNTS_FILE" >/dev/null ||
        fail 'Unknown account alias for --set-starting-balance.'
done

known_reasons=$(jq -er '[.failures[], .stages[]] | join("\n")' "$registry" 2>/dev/null) &&
    fallback_reasons=$(jq -er '.stages | .jobStartup, .transport' "$registry" 2>/dev/null) &&
    unreadable_image=$(jq -er '.failures.unreadableImage' "$registry" 2>/dev/null) ||
    fail 'Cannot read the import diagnostics registry. Check the checkout.'
job_startup=${fallback_reasons%%$'\n'*}
job_transport=${fallback_reasons#*$'\n'}
rebuild_job='docker --host unix:///var/run/docker.sock build --tag bgfin-job:real -f ops/docker/Dockerfile.job .'

find_server
[[ -n $server_id ]] || fail 'Run setup.sh to start the real Actual server.'
check_server_data
[[ $(inspect_server '{{.State.Running}}') == true ]] || fail 'Run setup.sh to start the real Actual server.'
[[ $(inspect_server '{{with index .NetworkSettings.Networks "bgfin-real_default"}}{{.NetworkID}}{{end}}') ]] ||
    fail 'The real Actual server must be on the real Docker network.'

job_image_id=$("${local_docker[@]}" image inspect --format '{{.Id}}' "$job_image" 2>/dev/null) &&
    [[ $job_image_id =~ ^sha256:[0-9a-f]{64}$ ]] ||
    fail 'Cannot inspect the job image. Check Docker and the local job image.'
job_user="$EUID:$(id -g)"

# Probe as the import user, outside the application package scope so Node can
# report inaccessible files even when it could not start the normal entry point.
# Some old CLIs ignore unknown flags, so their exit status alone cannot establish support.
capability=$(timeout -k 5s 30s "${local_docker[@]}" run --rm --pull never --network none --log-driver none \
    --user "$job_user" --workdir / --entrypoint node "$job_image_id" -e '
        const { accessSync, constants, readFileSync } = require("node:fs");
        const cli = "/app/dist/src/inbox-cli.js";
        const csvOption = /["\x27]qfx-or-bank-csv["\x27]\s*:/;
        const resetAllOption = /["\x27]set-starting-balance-all["\x27]\s*:/;
        const repeatedResetOption = /["\x27]set-starting-balance["\x27]\s*:\s*\{[^}]*\bmultiple:\s*true\b/;
        try {
            accessSync("/app/package.json", constants.R_OK);
            const source = readFileSync(cli, "utf8");
            if (!csvOption.test(source)) process.stdout.write("missing-bank-csv");
            else if (process.argv[1] === "1" && (!resetAllOption.test(source) || !repeatedResetOption.test(source)))
                process.stdout.write("missing-batch-reset");
            else process.stdout.write("supports-bank-csv");
        } catch (error) {
            if (error.code === "EACCES" || error.code === "EPERM")
                process.stdout.write("unreadable-app");
            else if (error.code === "ENOENT" && error.path === cli)
                process.stdout.write("missing-bank-csv");
            else throw error;
        }
    ' "$requires_batch_reset" 2>/dev/null) || fail 'Could not check bank CSV support in the job image. Check Docker and the local job image.'
case "$capability" in
    supports-bank-csv) ;;
    missing-bank-csv)
        fail $'Rebuild the job image to enable bank CSV imports.\n'"$rebuild_job" ;;
    missing-batch-reset)
        fail $'Rebuild the job image to reset several starting balances.\n'"$rebuild_job" ;;
    unreadable-app) fail "$unreadable_image"$'\n'"$rebuild_job" ;;
    *) fail 'Could not check bank CSV support in the job image. Check Docker and the local job image.' ;;
esac

run_container() (
    docker_env=()
    if [[ $local_balances == 1 ]]; then docker_env+=(--tty); fi
    for key in "${!settings[@]}"; do
        [[ $key != BGFIN_DOCKER_NETWORK ]] || continue
        export "$key=${settings[$key]}"
        docker_env+=(--env "$key")
    done
    exec timeout -k 10s 12m "${local_docker[@]}" run --rm --pull never --log-driver none \
        --network "$network" --user "$job_user" "${docker_env[@]}" \
        --env BGFIN_DATA_DIR=/intake --env BGFIN_ACCOUNTS_FILE=/config/accounts.json \
        --mount "type=bind,source=$BGFIN_DATA_DIR,target=/intake" \
        --mount "type=bind,source=$BGFIN_ACCOUNTS_FILE,target=/config/accounts.json,readonly" \
        --entrypoint timeout "$job_image_id" -k 10s 10m node dist/src/inbox-cli.js --qfx-or-bank-csv "$@"
)

status=0
# Signed differences are for an interactive local terminal. Redirected and
# scheduled runs retain the alias, status and date without the amount.
local_balances=0
if [[ -t 1 ]]; then local_balances=1; fi
output=$(run_container "$@" 2>&1 | LC_ALL=C awk -v local_balances="$local_balances" -v known_reasons="$known_reasons" \
    -v unreadable_image="$unreadable_image" -v rebuild_job="$rebuild_job" '
    BEGIN {
        entries = split(known_reasons, messages, "\n")
        for (i = 1; i <= entries; i++) known[messages[i]] = 1
    }
    function remember(message) {
        if (!seen[message]++) reasons[++count] = message
    }
    { sub(/\r$/, "") }
    /^[A-Za-z0-9_-]+: [0-9]+ files processed \([0-9]+ duplicates\), [0-9]+ added, [0-9]+ updated, [0-9]+ skipped, latest posted: / {
        files += $2; duplicates += substr($5, 2); added += $7; updated += $9; skipped += $11
    }
    /^[A-Za-z0-9_-]+: account is stale\.$/ { stale++ }
    /^[A-Za-z0-9_-]+: balance check: off by [+-][0-9]+\.[0-9][0-9] as of [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ {
        if (local_balances) print
        else print $1, "balance check: mismatch as of", $9
    }
    /^[A-Za-z0-9_-]+: balance check: (matches|mismatch) as of [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ ||
    /^[A-Za-z0-9_-]+: balance check: skipped \((no valid LEDGERBAL|CSV has no statement balance)\)\.$/ ||
    /^[A-Za-z0-9_-]+: starting balance: (reset|skipped \((no statement balance|balance older than latest transaction)\))$/ ||
    /^[A-Za-z0-9_-]+: skipped pending: [0-9]+$/ { print }
    /^(1 file is|[1-9][0-9]* files are) too new to import yet\. Run again in [0-9]+s\.$/ {
        too_new += $1
        print
    }
    /^[A-Za-z0-9_-]+: to rebase, use --set-starting-balance [A-Za-z0-9_-]+ with a fresh statement containing a balance\.$/ {
        if ($1 == $6 ":") print
    }
    # The Node loader can fail before the CLI is able to load the diagnostics registry.
    /^Error( \[[A-Z0-9_]+\])?: Cannot read package config \/app\/.*: .*(permission denied|EACCES|EPERM)/ ||
    /^Error: (EACCES|EPERM): [^,]+, (open|stat|lstat|scandir|access) [\047"]\/app(\/|[\047"])/ {
        remember(unreadable_image)
        next
    }
    {
        if ($0 in known) remember($0)
        else {
            # Older job images prefix some of the fixed failures with an alias.
            reason = $0
            if (sub(/^[A-Za-z0-9_-]+: /, "", reason) && (reason in known)) remember(reason)
        }
    }
    END {
        printf "files=%.0f duplicates=%.0f added=%.0f updated=%.0f skipped=%.0f stale=%.0f too_new=%.0f\n",
            files, duplicates, added, updated, skipped, stale, too_new
        for (i = 1; i <= count; i++) {
            print "Real budget: " reasons[i]
            if (reasons[i] == unreadable_image) print rebuild_job
        }
    }') || status=$?
summary=${output%%$'\nReal budget: '*}
printf '%s\n' "$summary"
if (( status != 0 )); then
    if [[ $summary != "$output" ]]; then
        printf '%s\n' "${output#"$summary"$'\n'}" >&2
        # The inbox CLI exits 1 on a normal failure. Preserve transport and timeout errors too.
        if (( status == 1 )); then exit 1; fi
    fi
    if (( status == 1 )); then fail "Import failed (exit $status). $job_startup"; fi
    fail "Import failed (exit $status). $job_transport"
fi
