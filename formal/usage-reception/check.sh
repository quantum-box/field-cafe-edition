#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
cp UsageReception.tla UsageReception.cfg "$scratch"
cd "$scratch"
jar="$scratch/tla2tools.jar"
curl --fail --silent --show-error --location --max-time 60 --output "$jar" https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar
printf '%s  %s\n' 'df7cef5d37bcca879817424c001696e07fd094d68a72690449af3045fd972469' "$jar" | shasum --algorithm 256 --check

run_tlc() {
    perl -e 'alarm shift; exec @ARGV' 60 java -XX:+UseParallelGC -cp "$jar" tlc2.TLC \
        -workers 1 -deadlock -metadir "$scratch/states" -config "$1" UsageReception.tla
}

run_tlc UsageReception.cfg
while read -r mutation invariant; do
    config="$scratch/$mutation.cfg"
    log="$scratch/$mutation.log"
    sed "s/Mutation = \"None\"/Mutation = \"$mutation\"/" UsageReception.cfg > "$config"
    if run_tlc "$config" > "$log" 2>&1 || ! grep -Fq "Invariant $invariant is violated" "$log"; then
        cat "$log"
        echo "Expected $mutation to violate $invariant" >&2
        exit 1
    fi
    echo "Rejected $mutation with $invariant"
done <<'MUTATIONS'
InsertAgain ExactlyOnce
ConfirmEarly BeforeConfirmation
OtherTenant OriginalTenantAndPayload
MUTATIONS
