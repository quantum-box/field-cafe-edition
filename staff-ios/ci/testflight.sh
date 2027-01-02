#!/bin/bash
# Keep the existing encrypted App Store Connect key in place. Do not install certificates.
set -euo pipefail
umask 077
: "${WHISKER_CREDENTIALS_KEY:?Missing signing credentials}"
archive="$RUNNER_TEMP/FieldCafeStaff.xcarchive"
info="$archive/Products/Applications/FieldCafeStaff.app/Info.plist"
bundle=$(plutil -extract CFBundleIdentifier raw "$info")
number=$(plutil -extract CFBundleVersion raw "$info")
version=$(plutil -extract CFBundleShortVersionString raw "$info")
[[ "$bundle" == com.quantumbox.fieldcafe.staff && "$number" == "$GITHUB_RUN_NUMBER" && "$version" == "0.3.$number" ]] || {
  echo "::error::Unexpected staff archive identity or version"
  exit 1
}

# App Store Connect rejects builds made with an SDK older than iOS 27 from April 2027.
sdk=$(plutil -extract DTSDKName raw "$info")
echo "DTSDKName = $sdk"
[[ "$sdk" =~ ^iphoneos(2[7-9]|[3-9][0-9])\. ]] || {
  echo "::error::Build the staff app with the iOS 27 SDK or later (got $sdk)"
  exit 1
}

live_menu_tenants=$(plutil -extract LiveMenuTenants raw "$info")
if [[ "${1:-}" == true ]]; then
  [[ -n "$live_menu_tenants" ]] || { echo "::error::Missing Live Menu tenant"; exit 1; }
elif [[ -n "$live_menu_tenants" ]]; then
  echo "::error::Live Menu requires an internal TestFlight build"
  exit 1
fi

signing=$(mktemp -d "$RUNNER_TEMP/staff-sign.XXXXXXXX")
trap 'rm -rf "$signing"' EXIT
credentials="$signing/key.json"
printf '%s\n' "$WHISKER_CREDENTIALS_KEY" | age --decrypt --identity - \
  ../mobile/credentials/ios/default/asc.json.age > "$credentials"
unset WHISKER_CREDENTIALS_KEY
key_id=$(jq -er '.key_id' "$credentials")
issuer=$(jq -er '.issuer_id' "$credentials")
team=$(jq -er '.team_id' "$credentials")
key="$signing/AuthKey_$key_id.p8"
jq -er '.p8_pem' "$credentials" > "$key"

options="$signing/ExportOptions.plist"
plutil -create xml1 "$options"
if [[ -n "$live_menu_tenants" ]]; then
  plutil -insert testFlightInternalTestingOnly -bool YES "$options"
fi
plutil -insert method -string app-store-connect "$options"
plutil -insert destination -string upload "$options"
plutil -insert signingStyle -string automatic "$options"
plutil -insert teamID -string "$team" "$options"
plutil -insert manageAppVersionAndBuildNumber -bool NO "$options"

xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$options" \
  -exportPath "$RUNNER_TEMP/export" -allowProvisioningUpdates \
  -authenticationKeyPath "$key" -authenticationKeyID "$key_id" -authenticationKeyIssuerID "$issuer"

ruby ci/verify_testflight.rb "$credentials" "$bundle" "$version" "$number"
