#!/bin/bash -p
set -euo pipefail
umask 077
ops_real=$(dirname -- "$(realpath -e -- "$0")")
repo=${ops_real%/ops/real}
test_root=$(mktemp -d "$HOME/.bgfin-real-test.XXXXXX")
trap 'rm -rf -- "$test_root"' EXIT
export TEST_ROOT=$(realpath -e -- "$test_root")
export BGFIN_REAL_ROOT="$TEST_ROOT/real space" BGFIN_REAL_PORT=5999
mkdir -- "$TEST_ROOT/bin"
export PATH="$TEST_ROOT/bin:$PATH"

cat > "$TEST_ROOT/bin/docker" <<'STUB'
#!/bin/bash -p
set -euo pipefail
[[ $1 == --host && $2 == unix:///var/run/docker.sock ]]
shift 2
printf '%s\n' "$1" >> "$TEST_ROOT/docker-calls"
fake_image_id=sha256:0000000000000000000000000000000000000000000000000000000000000000
case "$1 $2" in
    'compose -p')
        [[ $3 == bgfin-real ]]
        case " $* " in
            *' version '*) ;;
            *' up '*--no-recreate*' actual-server '*) : > "$TEST_ROOT/running"; rm -f -- "$TEST_ROOT/unhealthy" ;;
            *) exit 11 ;;
        esac ;;
    'ps --all')
        if [[ " $* " == *' volume=/data '* ]]; then
            if [[ -e $TEST_ROOT/foreign-mount ]]; then printf 'fake-foreign-id\n'; fi
        else
            [[ " $* " == *' label=com.docker.compose.project=bgfin-real '* ]]
        fi
        if [[ -e $TEST_ROOT/running ]]; then printf 'fake-server-id\n'; fi ;;
    'network ls') ;;
    'image ls') [[ $5 == reference=bgfin-job:real ]]
        if [[ -e $TEST_ROOT/image ]]; then printf 'fake-image-id\n'; fi ;;
    'image inspect')
        [[ ${*:3} == '--format {{.Id}} bgfin-job:real' ]]
        printf '%s\n' "$fake_image_id" ;;
    'build --tag') [[ $3 == bgfin-job:real ]]; : > "$TEST_ROOT/image" ;;
    'container inspect')
        case "$4" in
            *'.Mounts'*) printf '%s\n' "$BGFIN_REAL_ROOT/actual-data" ;;
            '{{.State.Running}}') printf 'true\n' ;;
            *'.State.Health'*)
                if [[ -e $TEST_ROOT/unhealthy ]]; then printf 'unhealthy\n'; else printf 'healthy\n'; fi ;;
            '{{json .HostConfig.PortBindings}}') printf '%s\n' '{"5006/tcp":[{"HostIp":"127.0.0.1","HostPort":"5999"}]}' ;;
            'Actual state:'*) printf 'Actual state: running\nPort: 127.0.0.1:5999\n' ;;
            *'.NetworkSettings.Networks'*) printf 'fake-network-id\n' ;;
            *) exit 12 ;;
        esac ;;
    'run --rm')
        [[ " $* " == *" --user $EUID:$(id -g) "* ]]
        if [[ " $* " == *' --network none '* ]]; then
            [[ " $* " == *" --workdir / --entrypoint node $fake_image_id "* &&
                " $* " != *' --mount '* && " $* " != *' --env '* ]]
            if [[ -n ${TEST_RESET_MODE-} ]]; then [[ ${*: -1} == 1 ]]; fi
            printf '%s\n' "${TEST_JOB_CAPABILITY:-supports-bank-csv}"
            exit 0
        fi
        printf 'mounted-job\n' >> "$TEST_ROOT/docker-calls"
        [[ " $* " == *' --network bgfin-real_default '* && " $* " == *' --log-driver none '* ]]
        [[ " $* " == *"source=$BGFIN_REAL_ROOT/intake,target=/intake "* ]]
        [[ " $* " == *"source=$BGFIN_REAL_ROOT/config/accounts.json,target=/config/accounts.json,readonly "* ]]
        [[ " $* " == *"$fake_image_id -k 10s 10m node dist/src/inbox-cli.js --qfx-or-bank-csv "* ]]
        [[ " $* " == *' --env ACTUAL_SERVER_PASSWORD '* && " $* " != *'FAKE_PRIVATE'* ]]
        [[ $ACTUAL_SERVER_PASSWORD == 'FAKE_PRIVATE=$(touch INJECTION)' ]]
        if [[ ${TEST_JOB_DIAGNOSTIC+x} ]]; then
            printf '%s\n' "$TEST_JOB_DIAGNOSTIC" 'FAKE_PRIVATE raw diagnostic'
            exit "${TEST_JOB_STATUS:-1}"
        fi
        if [[ -n ${TEST_BALANCE_LINES-} ]]; then
            [[ ${@: -2} == '--set-starting-balance chase-checking' ]]
            if [[ -n ${TEST_REQUIRE_TTY-} ]]; then [[ " $* " == *' --tty '* ]]; fi
            printf '%s\n' 'chase-checking: balance check: off by -123.45 as of 2026-01-02' \
                'chase-checking: to rebase, use --set-starting-balance chase-checking with a fresh statement containing a balance.' \
                'sofi-checking: skipped pending: 2' \
                'sofi-checking: skipped pending: 45 private trailing text' \
                'sofi-checking: balance check: skipped (CSV has no statement balance).' \
                'chase-card: balance check: matches as of 2026-01-02' \
                'chase-card: balance check: off by -456.78 as of 2026-01-02 private trailing text'
        fi
        case "${TEST_RESET_MODE-}" in
            selected)
                [[ "${*: -4}" == '--set-starting-balance chase-checking --set-starting-balance chase-card' ]]
                printf '%s\n' 'chase-checking: starting balance: reset' 'chase-card: starting balance: reset' ;;
            all)
                [[ ${*: -1} == '--set-starting-balance-all' ]]
                printf '%s\n' 'chase-checking: starting balance: reset' \
                    'chase-card: starting balance: skipped (balance older than latest transaction)' \
                    'sofi-checking: starting balance: skipped (no statement balance)' \
                    'chase-card: starting balance: reset FAKE_PRIVATE' ;;
        esac
        printf '%s\n' 'synthetic: 1 files processed (0 duplicates), 2 added, 0 updated, 0 skipped, latest posted: 2026-01-01, next export from: 2025-12-29' \
            'synthetic: account is stale.' 'FAKE_PRIVATE raw diagnostic'
        exit "${TEST_JOB_STATUS:-0}" ;;
    *) exit 13 ;;
esac
STUB
cat > "$TEST_ROOT/bin/ss" <<'STUB'
#!/bin/bash -p
set -euo pipefail
[[ $* == '-H -ltn sport = :5999' ]]
if [[ -e $TEST_ROOT/busy-port ]]; then printf 'LISTEN\n'; fi
STUB
chmod 700 "$TEST_ROOT/bin/"*

refuse() {
    local expected=$1 output
    shift
    if output=$("$@" 2>&1) || [[ $output != *"$expected"* ]]; then
        printf 'FAIL expected refusal containing %s\n%s\n' "$expected" "$output" >&2
        exit 1
    fi
    printf 'PASS refusal: %s\n' "$expected"
}

refuse 'Set BGFIN_REAL_ROOT' env -u BGFIN_REAL_ROOT "$ops_real/setup.sh"
refuse 'absolute path' env BGFIN_REAL_ROOT=relative "$ops_real/setup.sh"
refuse 'outside /tmp' env BGFIN_REAL_ROOT=/tmp/do-not-create "$ops_real/setup.sh"
refuse 'outside every Git checkout' env BGFIN_REAL_ROOT="$repo/do-not-create" "$ops_real/setup.sh"
git init -q "$TEST_ROOT/other-checkout"
refuse 'outside every Git checkout' env BGFIN_REAL_ROOT="$TEST_ROOT/other-checkout/do-not-create" "$ops_real/setup.sh"
ln -s /tmp "$TEST_ROOT/tmp-link"
refuse 'outside /tmp' env BGFIN_REAL_ROOT="$TEST_ROOT/tmp-link/do-not-create" "$ops_real/setup.sh"
[[ ! -e $TEST_ROOT/docker-calls ]]

: > "$TEST_ROOT/foreign-mount"
refuse 'overlaps another container' "$ops_real/setup.sh"
[[ ! -e $BGFIN_REAL_ROOT ]]
rm -- "$TEST_ROOT/foreign-mount"
: > "$TEST_ROOT/busy-port"
refuse 'TCP port 5999 is in use' "$ops_real/setup.sh"
rm -- "$TEST_ROOT/busy-port"
"$ops_real/setup.sh"
for path in '' actual-data intake config intake/inbox intake/quarantine; do
    [[ $(stat -c '%u:%a' -- "$BGFIN_REAL_ROOT/$path") == "$EUID:700" ]]
done
for path in actual.env accounts.json; do
    [[ $(stat -c '%u:%a:%h' -- "$BGFIN_REAL_ROOT/config/$path") == "$EUID:600:1" ]]
done
printf 'PASS owner-only paths\n'

settings=$BGFIN_REAL_ROOT/config/actual.env
accounts=$BGFIN_REAL_ROOT/config/accounts.json
printf '# local settings marker\n' >> "$settings"
printf '\n' >> "$accounts"
before=$(sha256sum -- "$settings" "$accounts")
second=$("$ops_real/setup.sh")
[[ $second == *"Kept $settings"* && $second == *"Kept $accounts"* ]]
[[ $second == *'Kept the running Actual server.'* && $before == "$(sha256sum -- "$settings" "$accounts")" ]]
[[ $(grep -c '^build$' "$TEST_ROOT/docker-calls") == 1 ]]
printf 'PASS existing files and running server kept\n'
: > "$TEST_ROOT/unhealthy"
"$ops_real/setup.sh" > /dev/null
[[ ! -e $TEST_ROOT/unhealthy ]]
printf 'PASS retry waits for an unhealthy running server without recreation\n'

: > "$TEST_ROOT/docker-calls"
refuse 'no dry-run mode' "$ops_real/import.sh" --dry-run
refuse 'Set ACTUAL_SERVER_PASSWORD' "$ops_real/import.sh"
sed -i 's/^ACTUAL_SERVER_PASSWORD=$/ACTUAL_SERVER_PASSWORD=FAKE_PRIVATE=$(touch INJECTION)/' "$settings"
refuse 'Set ACTUAL_BUDGET_SYNC_ID' "$ops_real/import.sh"
sed -i 's/^ACTUAL_BUDGET_SYNC_ID=$/ACTUAL_BUDGET_SYNC_ID=fake-sync-id/' "$settings"
sed -i 's/^BGFIN_HISTORY_CUTOFF=YYYY-MM-DD$/BGFIN_HISTORY_CUTOFF=2025-06-01/' "$settings"
refuse 'Set each last4' "$ops_real/import.sh"
[[ ! -s $TEST_ROOT/docker-calls ]]
sed -i -e 's/XXXX/1234/g' -e 's/REPLACE_WITH_CHECKING_ACCOUNT/checking-id/' -e 's/REPLACE_WITH_CARD_ACCOUNT/checking-id/' "$accounts"
refuse 'Use a different actualAccount' "$ops_real/import.sh"
[[ ! -s $TEST_ROOT/docker-calls ]]
sed -i '/chase-card/s/checking-id/card-id/' "$accounts"
(
    cd "$TEST_ROOT"
    [[ $("$ops_real/import.sh") == 'files=1 duplicates=0 added=2 updated=0 skipped=0 stale=1 too_new=0' ]]
    [[ ! -e INJECTION ]]
    refuse 'Import failed (exit 9)' env TEST_JOB_STATUS=9 "$ops_real/import.sh"
)
printf 'PASS literal settings and aggregate import output\n'

diagnostic_failures=0
mounted_runs=$(grep -c '^mounted-job$' "$TEST_ROOT/docker-calls" || :)
if old_image=$(TEST_JOB_CAPABILITY=missing-bank-csv "$ops_real/import.sh" 2>&1) ||
    [[ $old_image != $'Real budget: Rebuild the job image to enable bank CSV imports.\n'docker* || $old_image == *files=* ]] ||
    ! grep -Fxq 'docker --host unix:///var/run/docker.sock build --tag bgfin-job:real -f ops/docker/Dockerfile.job .' <<< "$old_image" ||
    [[ $(grep -c '^mounted-job$' "$TEST_ROOT/docker-calls" || :) != "$mounted_runs" ]]; then
    printf 'FAIL expected rebuild command for a job image without bank CSV support\n' >&2
    (( diagnostic_failures += 1 ))
fi
rebuild='docker --host unix:///var/run/docker.sock build --tag bgfin-job:real -f ops/docker/Dockerfile.job .'
unreadable_image='The job image is not readable by your user. Rebuild it:'
if bad_image=$(TEST_JOB_CAPABILITY=unreadable-app "$ops_real/import.sh" 2>&1) ||
    [[ $bad_image != "Real budget: $unreadable_image"$'\n'"$rebuild" ]] ||
    [[ $(grep -c '^mounted-job$' "$TEST_ROOT/docker-calls" || :) != "$mounted_runs" ]]; then
    printf 'FAIL expected unreadable image diagnostic before a mounted import\n' >&2
    (( diagnostic_failures += 1 ))
fi

zero_counts='files=0 duplicates=0 added=0 updated=0 skipped=0 stale=0'
empty_summary="$zero_counts too_new=0"
check_failure_reason() {
    local stderr=$1 reason=$2 output
    if output=$(TEST_JOB_DIAGNOSTIC="$stderr" "$ops_real/import.sh" 2>&1) ||
        [[ $output != "$empty_summary"$'\n'"Real budget: $reason" ]]; then
        printf 'FAIL expected fixed failure reason: %s\n%s\n' "$reason" "$output" >&2
        (( diagnostic_failures += 1 ))
    fi
}

for reason in 'Usage: inbox-cli.js [--qfx-only | --qfx-or-bank-csv] [--set-starting-balance ALIAS ... | --set-starting-balance-all]' \
    'Set BGFIN_HISTORY_CUTOFF to a valid YYYY-MM-DD date (years 1000–9999).' 'Inbox import lock is held.' \
    'Set ACTUAL_BUDGET_SYNC_ID.' 'Set ACTUAL_SERVER_URL to a valid HTTP or HTTPS URL.' \
    'BGFIN_DATA_DIR must be outside the repository.' \
    'BGFIN_DATA_DIR must use an absolute path with an existing, canonical parent.' \
    'Configure at least one account alias.' \
    'Import failed while opening the intake root. Check the mount and permissions.' \
    'Import failed while connecting to the Actual budget. Check the server and budget settings.'; do
    check_failure_reason "$reason" "$reason"
done
for role in inbox 'alias folder' processing archive quarantine state; do
    reason="Check the $role directory ownership and permissions."
    check_failure_reason "$reason" "$reason"
done
generic='Import failed (exit 1). The job exited before reporting a known intake stage. Check Docker and the job image.'
waiting=("$BGFIN_REAL_ROOT/intake/inbox"/{first,second,third}.csv)
for file in "${waiting[@]}"; do printf '%s\n' 'synthetic input' > "$file"; done
waiting_before=$(stat -c '%i:%s:%y' -- "${waiting[@]}")
check_failure_reason 'Inbox import lock is held. FAKE_PRIVATE extra data' "$generic"
check_failure_reason 'Check the FAKE_PRIVATE directory ownership and permissions.' "$generic"
check_failure_reason 'Error reading FAKE_PRIVATE example.csv' "$generic"
check_failure_reason 'Error: Cannot read package config /app/package.json: permission denied.' \
    "$unreadable_image"$'\n'"$rebuild"
check_failure_reason 'Error [ERR_INVALID_PACKAGE_CONFIG]: Cannot read package config /app/private/package.json: EACCES.' \
    "$unreadable_image"$'\n'"$rebuild"
check_failure_reason "Error: EACCES: permission denied, open '/app/dist/src/example.js'" \
    "$unreadable_image"$'\n'"$rebuild"
check_failure_reason "Error: EACCES: permission denied, open '/intake/private-file'" "$generic"
[[ $(stat -c '%i:%s:%y' -- "${waiting[@]}") == "$waiting_before" &&
    ! -e $BGFIN_REAL_ROOT/intake/inbox/.processing ]]
rm -- "${waiting[@]}"
check_failure_reason 'FAKE_PRIVATE: Starting balance is ambiguous. Keep one standalone opening transaction before retrying.' \
    'Starting balance is ambiguous. Keep one standalone opening transaction before retrying.'
age_failures=0
for notice in '1 file is too new to import yet. Run again in 9s.' '3 files are too new to import yet. Run again in 2s.'; do
    if age_output=$(TEST_JOB_DIAGNOSTIC="$notice"$'\n'"$notice FAKE_PRIVATE.csv" TEST_JOB_STATUS=0 \
        "$ops_real/import.sh" 2>&1) && [[ $age_output == "$notice"$'\n'"$zero_counts too_new=${notice%% *}" ]]; then
        continue
    fi
    printf 'FAIL expected one age notice and a successful run\n%s\n' "$age_output" >&2
    (( age_failures += 1 ))
done
(( age_failures == 0 ))
all_reasons=$(jq -r '.failures[], .stages[]' "$repo/src/import-diagnostics.json")
if registered_output=$(TEST_JOB_DIAGNOSTIC="$all_reasons" "$ops_real/import.sh" 2>&1); then exit 1; fi
expected_reasons=$(awk -v unreadable="$unreadable_image" -v rebuild="$rebuild" '
    { print "Real budget: " $0 }
    $0 == unreadable { print rebuild }
' <<< "$all_reasons")
[[ $registered_output == "$empty_summary"$'\n'"$expected_reasons" ]]
[[ $(TEST_JOB_DIAGNOSTIC='Inbox import lock is held.' TEST_JOB_STATUS=0 "$ops_real/import.sh" 2>&1) == "$empty_summary" ]]
timeout_notice=$(TEST_JOB_DIAGNOSTIC='Inbox import lock is held.' TEST_JOB_STATUS=124 "$ops_real/import.sh" 2>&1) && exit 1
[[ $timeout_notice == "$empty_summary"$'\nReal budget: Inbox import lock is held.\n'\
'Real budget: Import failed (exit 124). Check Docker and job time limits.' ]]
chmod 755 "$BGFIN_REAL_ROOT/intake"
if bad_intake=$("$ops_real/import.sh" 2>&1) ||
    [[ $bad_intake != 'Real budget: Check the intake directory ownership and permissions.' ]]; then
    printf 'FAIL expected a path-free intake permission diagnostic\n' >&2
    (( diagnostic_failures += 1 ))
fi
chmod 700 "$BGFIN_REAL_ROOT/intake"
(( diagnostic_failures == 0 ))
printf 'PASS fixed intake failure reasons and stale-image diagnostics\n'

refuse 'Unknown account alias for --set-starting-balance' "$ops_real/import.sh" --set-starting-balance unknown
refuse 'Usage: import.sh' "$ops_real/import.sh" --set-starting-balance
refuse 'Unknown account alias for --set-starting-balance' "$ops_real/import.sh" \
    --set-starting-balance chase-checking --set-starting-balance unknown
refuse 'Duplicate account alias for --set-starting-balance.' "$ops_real/import.sh" \
    --set-starting-balance chase-checking --set-starting-balance chase-checking
refuse 'Choose --set-starting-balance-all or --set-starting-balance ALIAS.' "$ops_real/import.sh" \
    --set-starting-balance-all --set-starting-balance chase-checking
refuse 'Choose --set-starting-balance-all or --set-starting-balance ALIAS.' "$ops_real/import.sh" \
    --set-starting-balance chase-checking --set-starting-balance-all
mounted_runs=$(grep -c '^mounted-job$' "$TEST_ROOT/docker-calls" || :)
for args in all selected; do
    reset_flags=(--set-starting-balance-all)
    if [[ $args == selected ]]; then
        reset_flags=(--set-starting-balance chase-checking --set-starting-balance chase-card)
    fi
    if old_reset=$(TEST_RESET_MODE="$args" TEST_JOB_CAPABILITY=missing-batch-reset \
        "$ops_real/import.sh" "${reset_flags[@]}" 2>&1); then exit 1; fi
    [[ $old_reset == $'Real budget: Rebuild the job image to reset several starting balances.\n'"$rebuild" ]]
done
[[ $(grep -c '^mounted-job$' "$TEST_ROOT/docker-calls" || :) == "$mounted_runs" ]]
output=$(TEST_RESET_MODE=selected "$ops_real/import.sh" --set-starting-balance chase-checking --set-starting-balance chase-card)
grep -Fxq 'chase-checking: starting balance: reset' <<< "$output"
grep -Fxq 'chase-card: starting balance: reset' <<< "$output"
output=$(TEST_RESET_MODE=all "$ops_real/import.sh" --set-starting-balance-all)
grep -Fxq 'chase-checking: starting balance: reset' <<< "$output"
grep -Fxq 'chase-card: starting balance: skipped (balance older than latest transaction)' <<< "$output"
grep -Fxq 'sofi-checking: starting balance: skipped (no statement balance)' <<< "$output"
[[ $output != *FAKE_PRIVATE* ]]
output=$(TEST_BALANCE_LINES=1 "$ops_real/import.sh" --set-starting-balance chase-checking)
[[ $output == *'chase-checking: balance check: mismatch as of 2026-01-02'* ]]
[[ $output == *'chase-checking: to rebase, use --set-starting-balance chase-checking with a fresh statement containing a balance.'* ]]
[[ $output == *'chase-card: balance check: matches as of 2026-01-02'* ]]
[[ $output == *'sofi-checking: skipped pending: 2'* && $output == *'sofi-checking: balance check: skipped (CSV has no statement balance).'* ]]
[[ $output != *'private trailing text'* ]]
[[ $output != *'-123.45'* && $output != *'-456.78'* ]]
output=$(TEST_BALANCE_LINES=1 TEST_REQUIRE_TTY=1 script -q -e -c "'$ops_real/import.sh' --set-starting-balance chase-checking" /dev/null)
[[ $output == *'chase-checking: balance check: off by -123.45 as of 2026-01-02'* && $output != *'-456.78'* ]]
printf 'PASS alias-scoped flag and terminal-only signed balance differences\n'

printf 'BGFIN_MIN_FILE_AGE_SECONDS=600\n' >> "$settings"
inbox=$BGFIN_REAL_ROOT/intake/inbox
quarantine=$BGFIN_REAL_ROOT/intake/quarantine
mkdir -- "$inbox/chase-checking" "$inbox/.processing" "$inbox/chase-checking/nested"
for file in "$inbox/FAKE_PRIVATE.qfx" "$inbox/chase-checking/FAKE_PRIVATE.qfx"; do
    printf '%s\n' 'FAKE_PRIVATE body' > "$file"
    touch -d '20 minutes ago' "$file"
done
for file in "$inbox/recent.qfx" "$inbox/.processing/claimed.qfx" "$inbox/download.qfx.part" "$inbox/chase-checking/nested/ignored.qfx"; do
    printf '%s\n' 'FAKE_PRIVATE body' > "$file"
done
touch -d '1 minute ago' "$inbox/recent.qfx"
ln -s "$settings" "$inbox/FAKE_PRIVATE-link.qfx"
touch -h -d '20 minutes ago' "$inbox/FAKE_PRIVATE-link.qfx"
mkfifo "$inbox/.processing/claimed-fifo"
for file in "$quarantine/rejected-one" "$quarantine/rejected-two"; do
    printf '%s\n' 'FAKE_PRIVATE body' > "$file"
    printf '%s\n' 'Unmatched statement account.' > "$file.reason.txt"
done
printf '%s\n' 'FAKE_PRIVATE body' > "$quarantine/rejected-three.reason.txt"
printf '%s\n' 'Unsupported file extension.' > "$quarantine/rejected-three.reason.txt.reason.txt"
printf '%s\n' 'FAKE_PRIVATE body' > "$quarantine/rejected-four"
printf '%s\n' 'Unmatched statement account.' 'FAKE_PRIVATE tampered note' > "$quarantine/rejected-four.reason.txt"
printf '%s\n' 'FAKE_PRIVATE body' > "$quarantine/rejected-five.reason.txt"
ln -s "$quarantine/absent-note" "$quarantine/rejected-five.reason.txt.reason.txt"
ln -s "$settings" "$quarantine/rejected-link"
printf '%s\n' 'Symbolic links are not accepted.' > "$quarantine/rejected-link.reason.txt"
ln -s "$settings" "$quarantine/linked-settings.reason.txt"
status=$("$ops_real/status.sh")
for line in 'Actual state: running' 'Port: 127.0.0.1:5999' \
    'inbox files: 8' 'inbox waiting: 3' 'inbox processing: 2' 'inbox too new: 1' 'inbox ignored: 2' \
    'quarantine statements: 6' 'quarantine reason notes: 5' 'quarantine reason (2): Unmatched statement account.' \
    'quarantine reason (1): Unsupported file extension.' 'quarantine reason (1): Unrecognized quarantine reason.' \
    'quarantine reason (1): Symbolic links are not accepted.'; do
    if ! grep -Fxq -- "$line" <<< "$status"; then
        printf 'FAIL expected status line: %s\n%s\n' "$line" "$status" >&2
        exit 1
    fi
done
[[ $status != *FAKE_PRIVATE* && $status != *rejected-* && $status != *linked-settings* ]]
traced=$(bash -px "$ops_real/status.sh" 2>&1)
[[ $traced == *"$status" && $traced != *FAKE_PRIVATE* && $traced != *rejected-* && $traced != *linked-settings* ]]
printf 'PASS status reports intake stages and fixed quarantine reasons without private data\n'
