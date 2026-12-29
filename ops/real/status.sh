#!/bin/bash -p
set +x
set -euo pipefail
source "$(dirname -- "${BASH_SOURCE[0]}")/common.sh"

read_minimum_age() {
    local settings=$real_root/config/actual.env line value=10 found=0
    if [[ -e $settings || -L $settings ]]; then
        private_dir "$real_root/config"
        private_file "$settings"
        while IFS= read -r line || [[ -n $line ]]; do
            line=${line%$'\r'}
            [[ $line == BGFIN_MIN_FILE_AGE_SECONDS=* ]] || continue
            (( found == 0 )) || fail 'Duplicate setting in config/actual.env.'
            found=1
            value=${line#*=}
        done < "$settings"
    fi
    [[ $value =~ ^[0-9]+$ ]] &&
        LC_ALL=C awk -v age="$value" 'BEGIN {exit !(age + 0 <= 9007199254740991)}' ||
        fail 'Set BGFIN_MIN_FILE_AGE_SECONDS to a nonnegative integer.'
    printf '%s\n' "$value"
}

classify_inbox() {
    local relative modified name folder
    local alias_pattern='^[A-Za-z0-9][A-Za-z0-9_-]*$'
    local temporary_pattern='\.(crdownload|part|download|tmp)$'
    local LC_ALL=C
    while IFS= read -r -d '' relative && IFS= read -r -d '' modified; do
        name=${relative##*/}
        folder=${relative%/*}
        if [[ $relative == .processing/* ]]; then
            printf 'processing\n'
        elif [[ $name == .processing || ${name,,} =~ $temporary_pattern ||
                ( $relative == */* && ! $folder =~ $alias_pattern ) ]]; then
            printf 'ignored\n'
        else
            printf 'candidate %s\n' "$modified"
        fi
    done
}

summarize_inbox() {
    local inbox=$real_root/intake/inbox age now counts
    private_dir "$inbox"
    age=$(read_minimum_age) || exit 1
    now=$(date +%s.%N)
    counts=$(LC_ALL=C find -P "$inbox" ! -type d -printf '%P\0%T@\0' 2>/dev/null |
        classify_inbox | LC_ALL=C awk -v now="$now" -v age="$age" '
            $1 == "processing" { processing++ }
            $1 == "ignored" { ignored++ }
            $1 == "candidate" && $2 > now - age { recent++ }
            $1 == "candidate" && $2 <= now - age { waiting++ }
            END {
                printf "inbox files: %d\ninbox waiting: %d\ninbox processing: %d\ninbox too new: %d\ninbox ignored: %d\n",
                    NR, waiting, processing, recent, ignored
            }') || fail 'Could not count files in inbox.'
    printf '%s\n' "$counts"
}

classify_quarantine() {
    local registry=$repo/src/importers/quarantine-reasons.json index entry note list has_sidecar
    local statements=0 notes=0 unrecognized=0
    local -a reasons=() counts=()
    list=$(jq -r '.[]' "$registry" 2>/dev/null) || return 1
    mapfile -t reasons <<< "$list"
    while IFS= read -r -d '' entry; do
        note=$entry.reason.txt
        has_sidecar=0
        if [[ -L $note || ( -e $note && ! -d $note ) ]]; then has_sidecar=1; fi
        if [[ -f $entry && ! -L $entry && $entry == *.reason.txt && $has_sidecar == 0 ]]; then
            # Recognize only the entire fixed reason line. Never print bytes from a note.
            (( notes += 1 ))
            index=$(dd if="$entry" iflag=nofollow,nonblock,count_bytes count=256 status=none 2>/dev/null |
                jq -Rrs --slurpfile reasons "$registry" '
                . as $note | [$reasons[0][] | . + "\n"] | index($note) // -1
            ' 2>/dev/null) || index=-1
            if [[ $index == -1 ]]; then
                (( unrecognized += 1 ))
            else
                counts[index]=$(( ${counts[index]:-0} + 1 ))
            fi
        elif [[ ( -f $entry && ! -L $entry ) || $has_sidecar == 1 ]]; then
            (( statements += 1 ))
        fi
    done
    printf 'quarantine statements: %d\nquarantine reason notes: %d\n' "$statements" "$notes"
    for index in "${!counts[@]}"; do
        printf 'quarantine reason (%d): %s\n' "${counts[index]}" "${reasons[index]}"
    done
    if (( unrecognized )); then
        printf 'quarantine reason (%d): Unrecognized quarantine reason.\n' "$unrecognized"
    fi
}

summarize_quarantine() {
    local quarantine=$real_root/intake/quarantine counts
    private_dir "$quarantine"
    counts=$(find -P "$quarantine" ! -type d -print0 2>/dev/null | classify_quarantine) ||
        fail 'Could not count files in quarantine.'
    printf '%s\n' "$counts"
}

validate_real_root
private_dir "$real_root"
private_dir "$real_root/intake"
find_server
if [[ -n $server_id ]]; then
    check_server_data
    inspect_server 'Actual state: {{.State.Status}}{{range (index .HostConfig.PortBindings "5006/tcp")}}{{printf "\nPort: %s:%s" .HostIp .HostPort}}{{end}}'
else
    printf 'Actual state: absent\nPort: none\n'
fi
summarize_inbox
summarize_quarantine
