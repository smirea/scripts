## TestFlight

`workflows/testflight.yml` uploads a Release build to App Store Connect on pushes to the default branch that touch the app, and on manual dispatch. It waits ten minutes first, so a burst of merges uploads once: a run skips the archive when a newer commit touched the app, because that commit's run archives it. `scripts/archive` builds an unsigned archive, then exports it with automatic signing through the App Store Connect API key, so no certificate or profile lives in the repository and no runner mints development certificates. The build number is the UTC time, so it always goes up without a commit.

The workflow reads `ASC_KEY_ID`, `ASC_ISSUER_ID` and `ASC_PRIVATE_KEY_B64` from repository secrets, which `env-manager sync github prod` pushes. The app record in App Store Connect and its internal `me` group, which gets every build, were made once at setup: `app-store-connect testflight-setup __BUNDLE_ID__ --name "__APP_NAME__"` checks and repairs them.
