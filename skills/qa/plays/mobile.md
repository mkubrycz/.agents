# Mobile apps

Use the project's installed native test or device-control tools. Identify app version and build, platform, OS, simulator/emulator or physical device, orientation, account, and fixture. Confirm bundle or package identity and launch the intended build. A mobile browser viewport is web evidence, not native app evidence.

## Prepare the native target

- Resolve the intended developer toolchain, SDK, compatible runtime, and actual device-control application from the installed tools. Multiple Xcode or Android SDK installations can disagree. Select the toolchain per command instead of changing the user's global default. A build SDK or deployment-target setting does not prove behavior on every supported OS version.
- Record the exact source snapshot and installed app identity. When there is no commit, use file hashes instead of inventing a revision. Confirm the installed bundle, version, build, and target device identifier. A same-named simulator or an existing recent-device window can point at another runtime or app installation.
- Establish isolation for the state being tested, including app data, WebView cookies, and keychain or shared containers. A fresh test-owned simulator can preserve the original bundle identity without reusing personal login state. A renamed app or copied project is not proof of data isolation. Do not erase a user's device to obtain a clean fixture.
- Separate build, installation, process launch, and usable screen readiness. A successful compiler or returned process ID does not prove the app reached its intended screen. Classify SDK, service-access, boot, and installation failures before the scenario as environment obstacles, not product failures. Retry only after identifying the missing prerequisite.

After an installation or launch command times out, inspect actual app registration, process state, or the native screen before repeating it. The operation may have completed despite the command timeout. Preserve partial output and the state check so a later pass does not hide the obstacle.

Choose the smallest useful fixture. A signed-out or empty-state pass can verify navigation, keyboard interaction, and guarded actions. It does not prove populated search, retained files, queue limits, export, or synchronization. Those claims need representative data and the corresponding end-to-end path. Keep unavailable account or device coverage explicit.

## Select checks from the change

- Drive the changed journey through real native controls. Use current accessibility or UI hierarchy evidence. For hybrid apps, confirm native versus WebView context before choosing selectors. Verify the result in the same context where users see it.
- For lifecycle changes, check only relevant transitions: cold launch, background/foreground, interruption, navigation back, or process restart. Do not clear app data or reinstall over personal state merely to obtain a clean fixture.
- For layout or interaction changes, inspect relevant keyboard behavior, safe areas, orientation, text size, touch targets, focus, and accessibility labels on representative targets.
- For permissions, networking, notifications, camera, Bluetooth, or other hardware, name the actual prerequisite and supported test mechanism. Use a disposable permission state when possible. A simulator substitute does not prove physical-device integration or notification delivery.
- For persisted or offline state, create a fixture through the supported path, perform the transition, and verify recovery and synchronization. Do not toggle the user's device or network settings outside authorized scope.

## Drive the right layer

Observe the current native UI before acting. Prefer stable accessibility handles when available. Use a full host/window identity observation when a diff omits unchanged target metadata. Keep hierarchy output bounded and retain the complete observation locally when needed. A simulator bridge may expose a tab-bar container without its tab children, or native sheet controls without the embedded web subtree. Use a fresh screenshot and a supported coordinate action for visible controls when necessary. Verify the resulting state. A bridge limitation alone does not establish a product accessibility defect or a VoiceOver failure. If taps produce no visible transition and the app subtree is unavailable, record the input and unresolved cause. Do not score interaction as passed from a rendered screen alone.

Check focus, software versus hardware keyboard mode, locale, and first-run OS prompts when text entry behaves unexpectedly. Dismiss only routine prompts within the test-owned environment and distinguish them from the app's own onboarding. Observe the keyboard and resulting text, then confirm dismissal restores access to relevant app controls.

For a hybrid journey, verify native controls and web content separately. Native status can update before the web page is visibly usable, and an unchanged host accessibility tree can hide a changing WebView. Wait for the expected visible page or a specific failure before scoring it. Keep credentials outside logs and captures. A sign-in form loading is not authenticated integration proof.

Test idiom-specific paths on representative native phone and tablet targets when the change depends on them. Resizing a host window or testing one size does not prove the other native idiom. Use available rotation and text-size controls only when relevant to the accepted claims.

## Evidence and stopping

Keep the input sequence, screenshots or video, resulting app state, identifiers, and relevant device logs. A launch success or an automation click alone does not prove the expected result. Verify the lifecycle stage before diagnosing missing backend effects.

Name the lifecycle boundary actually crossed: navigation, background/foreground, app-process termination and relaunch, simulator reboot, or physical-device reboot. Reopening a sheet is not a cold launch. An empty state after relaunch is not positive-data persistence proof. Use observed process identity or the platform's lifecycle result alongside the UI evidence when claiming a process restart.

Verify retained image encoding, dimensions, and visible state before delivery. Record host/device scaling and whether the screenshot includes simulator chrome. Keep environment failures and failed driving attempts visible alongside successful replays. Retain evidence before deleting a disposable device, and stop or delete only devices and processes whose ownership this run established.

Restore only test-owned settings and fixtures. Preserve user data. Device installation, signing changes, resets, permission changes, purchases, and production actions need the applicable authorization. If native tooling or a physical device is unavailable, record the affected check as BLOCKED and state the smallest missing capability.
