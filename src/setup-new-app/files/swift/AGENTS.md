# Stack

- Language: Swift
- Package Manager: Swift Package Manager
- Minimum targets: iOS 27 and macOS 27
- Keep dependencies rare and intentional

# Development

- Run `./scripts/run` to build, install, and launch the app, with automatic rebuild and relaunch after saving. Requires Bun and Xcode. Stop with Ctrl-C, or use `--no-watch` for one launch.
- Use `./scripts/run --targets` to list devices and simulators; `*` marks the effective default. Select with `-t simulator`, `-t mac`, or `-t "iPhone 17"` (also accepts a `--targets` index or an identifier). It opens Device Hub on Xcode 27 or Simulator.app on earlier Xcode versions.
- Selection precedence is `-t` / `--target`, then `SWIFT_RUN_DEFAULT_TARGET`, then a connected iOS device, booted simulator, available simulator, or My Mac. Duplicate simulator names prefer a booted instance, then the newest runtime; use an identifier to select exactly. Add simulator runtimes in Xcode's settings.
- Agents run simulators headless: `./scripts/run -t "$(agent-simulator udid)" --headless` builds, installs, and launches without opening Simulator.app or Device Hub, booting the simulator during the build if needed. `agent-simulator udid` creates and claims the worktree's own simulator, named after the worktree directory (`udid 2` for a second one). It boots a never-used simulator once so T3 Code can discover it. Never pick or create one with `xcrun simctl create`.
- When the launcher targets a simulator it runs `agent-simulator claim`, and before a headless boot `agent-simulator wait`, which holds the boot while the Mac is busy. Exit code 3 means rerun the same command. Both are skipped where `~/bin/agent-simulator` is missing, as in CI.
- Drive the simulator only with the command T3 Code's `device_open` returns, tapping by label (`press 'label="Save"' --settle`), and look at it with `device_screenshot`. Never write a wrapper around `simctl` or `idb` for taps or screenshots.
- Settling the thread, or merging its PR, stops and deletes the worktree's simulators. `agent-simulator stop` shuts them down earlier.
- The launcher builds the shared `App` scheme and installs everything the app embeds: app extensions such as widgets, and a watch app with its own extensions. It reads the project on every build, so a target added later is picked up without changing the launcher. When the project has a watch app, a simulator run pairs the simulator with a watch (the newest model on the newest watchOS, reusing an existing pair), boots both while the app builds, and installs and launches the watch app; `--phone-only` skips the watch. An app or extension target that `App` doesn't embed gets a warning, because nothing builds it. `./scripts/run -t <udid> --delete` (a udid only, never a name) shuts down and deletes the simulator and its paired watches; `simctl delete` of the phone alone leaves the watch behind.
- `./scripts/run` grants every `simctl privacy` service on a first install, so simulators start on the default, granted path. It skips later installs because the grant also resets HealthKit access. To test a denied state, run `xcrun simctl privacy <udid> revoke <service> <bundle id>` first. HealthKit has no `simctl` service.
- Physical devices need Xcode pairing, Developer Mode, and an unlocked screen. Configure automatic signing in Xcode, pass `--team`, or set `SWIFT_RUN_DEVELOPMENT_TEAM`.
- Edit SwiftUI code and resources in `Sources/App`; Xcode picks up new files automatically. Open `App.xcodeproj` and use the shared `App` scheme for debugging.
- Build errors leave the watcher running; fix the error and save again. Build output is in `DerivedData/device/build.log`, `DerivedData/simulator/build.log`, or `DerivedData/mac/build.log`.
- Use the Xcode project for simulator builds and bundled resources; `swift run` launches the macOS executable.

# Targets

- `App` (`Sources/App`) is the iOS and macOS app. `setup-new-app --swift-targets` can add `Watch` (`Sources/Watch`, the watchOS app), `Widgets` (`Sources/Widgets`, the iOS WidgetKit extension), and `WatchWidgets` (`Sources/WatchWidgets`, the watch's complications). Each target has one synchronized source folder; an extension's Info.plist lives at `Config/<Target>-Info.plist`, outside it.
- Every target links `Core`, which builds for iOS, macOS, and watchOS, so logic the watch or a widget shares with the app goes there.
- `App` embeds the watch app and iOS extensions only in its iOS builds (`platformFilter = ios`), because it is also a macOS app. `Watch` embeds the watch's extensions.
- To add a target later, use Xcode's File > New > Target and embed it in `App` (or in `Watch` for a watch extension), which Xcode's templates do. Point its synchronized folder at `Sources/<Target>`, and link `Core` if it needs it. Bundle ids extend the app's: `<app>.widgets`, `<app>.watchkitapp`, `<app>.watchkitapp.widgets`.
- Sharing data between the app and an extension needs an App Group in each target's entitlements (`Config/<Target>.entitlements`). For offline ProcrastiMate feedback (`smirea/feedback-engine`), add `group.com.stefan.shared` to `Config/App.entitlements` only (never widgets or watch extensions). Simulator builds need ad-hoc signing (`CODE_SIGN_IDENTITY=-`, not `CODE_SIGNING_ALLOWED=NO`) to embed entitlements; without it, entitlements apply only to device builds and TestFlight.

# iPhone Duo

- Duo's cover, and its inner display held wide, have a system side bar. Image buttons from the toolbar move into it: `.topBarTrailing` and `.primaryAction` at the top, `.bottomBar` at the bottom. Put a screen's main actions there instead of floating them over the content. A custom label view stays in the top bar.
- Read the bar with `UITraitCollection.verticalBarEdge`. It belongs to the rightmost pane, and is absent on the inner display held upright and in sheets over the inner display.
- Beside the keyboard the bar fits three buttons, and two with the cover on its side, before the rest fold into "…". `visibilityPriority` doesn't free a place, because "…" takes one, so hide what matters less while typing.
- Check a layout with `agent-device fold closed` and `fold open`, each upright and sideways (`agent-device orientation`).

# Logic and tests

- `Sources/Core` is a library with no UI or device framework imports (SwiftUI, UIKit, HealthKit, WidgetKit, ActivityKit). Logic with rules worth testing lives there, with `public` on what the app uses, and `Sources/App` reads it through `import Core`. A logic type that needs a color, an icon, or a view gets it from an extension in `Sources/App`.
- Tests cover `Core` only and run with `swift test` on the Mac in about a second, with no app build and no simulator. The app target has no test target, so don't add one. The first test adds `Tests/CoreTests/` and `.testTarget(name: "CoreTests", dependencies: ["Core"])` to `Package.swift`. Read the `tests` skill for what earns a test.
- `swift test` also compiles `Sources/App` for macOS, so it is the fastest compile check. CI runs it as the `package` job and builds the Xcode project as the `app` job.
