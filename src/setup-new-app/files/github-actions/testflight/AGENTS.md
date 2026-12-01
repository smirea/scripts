# TestFlight

- Every push to the default branch that touches the app uploads a TestFlight build after a ten-minute debounce (`.github/workflows/testflight.yml`). Start one at once with `gh workflow run testflight.yml`. `app-store-connect builds __BUNDLE_ID__` shows whether it arrived and finished processing.
- Upload from this Mac with `env-manager run --env prod --only ASC_KEY_ID,ASC_ISSUER_ID,ASC_PRIVATE_KEY_B64 -- ./scripts/archive`, run from the Xcode project's folder. `--export-only` writes the `.ipa` without uploading.
- `scripts/archive` signs every app and extension the app embeds, innermost first, each with `Config/<Target>.entitlements` when that file exists. Automatic signing at export registers a new extension's or watch app's bundle id.
- App Store Connect rejects a build without an app icon, with an iPad build that does not support every orientation, or with a new Info.plist privacy key that has no usage string. Fix those in the app, never by skipping the upload.
