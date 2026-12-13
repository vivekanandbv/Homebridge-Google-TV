# Changelog

All notable changes to this project will be documented in this file.

## [1.2.3-beta.5] - 2026-12-13

### Changed
- **Node.js 25 & 26 Support**:
  - Updated `engines.node` in `package.json` to `^22.10.0 || ^24.0.0 || ^25.0.0 || ^26.0.0`, removing `EBADENGINE` warnings and enabling official compatibility on Node.js `v26.15.0` and `v25.x`.
  - Added Node.js `26.x` to the GitHub Actions CI build and lint matrix.

## [1.2.3-beta.4] - 2026-12-07

### Fixed
- **Volume/Playback Bulb Play/Pause Control & Live State Sync**:
  - Fixed event name mismatch between `ADBClient` (`'mediaState'`) and `MediaStateManager` (`'media_state'`) so live ADB playback polling updates the HomeKit Volume Bulb `On` state reliably.
  - Updated `MediaStateManager.setPlayPause()` to send `KEYCODE_MEDIA_PLAY_PAUSE` (`85`) for state transitions and unknown states (broadly supported by Chromecast / Google TV apps and Cast receivers), with automatic fallback from Android TV Remote to ADB (`adb.sendKey`) and active Cast sessions, plus a 900ms post-check retry.
  - Added `CastClient.setPlayPause()` via `DefaultMediaApp.join()` and fixed `CastClient.setVolume()` / `CastClient.setMuted()` payload parameters for `@foxxmd/chromecast-client`.
  - Updated `ADBClient.parseMediaSession()` to support Android 13/14+ `dumpsys media_session` formats (e.g., `state=PlaybackState {state=PLAYING(3)}`), perform an immediate poll when `startPolling()` starts, and prevent overlapping polls.
  - Added TLS socket writability verification in `AndroidTVClient.sendKey()` so dropped remote connections cleanly trigger ADB fallback.

## [1.2.3-beta.3] - 2026-11-28

### Fixed
- **System ADB Precedence Over Bundled Fallback**:
  - Prioritized system-installed ADB paths (`/opt/bin/adb` from Entware, `/usr/bin/adb`, `/usr/local/bin/adb`, etc.) ahead of bundled downloaded binaries in `ADBClient.ts` and `homebridge-ui/server.js`.
  - Added system ADB pre-check in `ADBInstaller.ts` before attempting package manager installation or static binary downloads.
  - Added Bionic libc `fdsan` daemon crash detection (`start-server` probe) in `homebridge-ui/server.js` `isAdbWorking` to guarantee incompatible binaries are never selected.

## [1.2.3-beta.2] - 2026-11-28

### Fixed
- **Bionic libc `fdsan` Daemon Crash on Linux ARM/Synology**:
  - Replaced Linux ARM/ARM64 static platform-tools download with battle-tested stable version **34.0.3** (AOSP tags), completely eliminating the fatal `fdsan: failed to exchange ownership of file descriptor` daemon startup abort present in v35/v36 on Linux kernels (e.g. Linux 3.10.108 on Synology DS218j).
  - Added daemon startup validation (`start-server`) in `isAdbExecutable` and `isAdbWorking` to detect and reject incompatible Bionic fdsan binaries.
  - Added automated cache purge and self-healing in `postinstall.js`, `ADBInstaller.ts`, and `server.js` to automatically replace previously cached v36 binaries with 34.0.3 upon update.
  - Added runtime retry in `pairAdb()` that detects `fdsan` daemon aborts, automatically replaces the binary, and re-executes the pairing command seamlessly.

## [1.2.3-beta.1] - 2026-11-28

### Added
- **Multi-Architecture ADB Auto-Installation (ARM / ARM64 / x86_64)**:
  - Added automatic download and installation of modern static ADB binaries (AOSP v36.0.0 with `adb pair` support) for Linux ARM 32-bit (`arm`) and 64-bit (`arm64`), resolving missing ADB errors on native Synology NAS (e.g., DS218j) and Raspberry Pi platforms.
  - Added package manager auto-detection and installation for Entware (`opkg install adb` on Synology / OpenWrt / QNAP), Arch Linux (`pacman`), Fedora/RHEL (`dnf`), and openSUSE (`zypper`), alongside existing Alpine (`apk`) and Debian/Ubuntu (`apt-get`) support.
- **Configurable Custom ADB Binary Path**:
  - Added `adbPath` configuration option in `config.schema.json` at both platform and device levels, allowing users on non-standard setups to specify their ADB path (e.g., `/opt/bin/adb` or `/usr/bin/adb`).
- **Interactive ADB Verification in Settings UI**:
  - Added real-time ADB status detection badge and collapsible "ADB Path & Help" section in the Homebridge Settings UI.
  - Added "Verify ADB" button in the UI to validate any custom binary path with immediate feedback and auto-save.
  - Added inline copy-paste installation instructions tailored for Synology DSM (Entware: `opkg install adb`), Debian/Ubuntu (`apt install android-tools-adb`), and Alpine/Docker (`apk add android-tools`).

### Fixed
- **ADB Command Version Probing**:
  - Updated ADB executable validation across `postinstall.js`, `ADBInstaller.ts`, `ADBClient.ts`, and `server.js` to probe `adb version` first before `--version`, ensuring compatibility with distribution-packaged ADB binaries.
  - Added multi-utility zip extraction fallbacks (`unzip`, `7z`, `python3 -m zipfile`, `python -m zipfile`) to handle minimal environments without `unzip` installed.

## [1.2.2] - 2026-11-13

### Fixed
- **Dynamic IP Auto-Recovery & Self-Healing**:
  - Implemented bidirectional partial and suffix/prefix ID matching in mDNS discovery (`src/platform.ts`), ensuring reliable device matching when truncated or variable-length mDNS identifiers are stored in configuration.
  - Decoupled TV accessory device configuration and pairing certificate lookup from transient IP addresses, ensuring that pairing keys (`cert`) and ADB connection settings survive router DHCP reassignment and house power outages without requiring manual re-pairing.
  - Synchronized in-memory ADB endpoint and target identifiers upon dynamic IP updates (`updateIpAndPort`) even when dynamic ADB ports are omitted in mDNS broadcasts.
- **Android TV Remote Socket Keep-Alive**:
  - Configured TLS socket keep-alive (`setKeepAlive(true, 15000)`) and disabled socket timeouts (`setTimeout(0)`) in `RemoteManager` prototype patch (`src/cast/protoFix.ts`) to maintain persistent connections and prevent idle disconnections.

## [1.2.1] - 2026-10-13

### Added
- **Apple Home Icon / Category Selection**:
  - Added configuration option allowing users to choose how the accessory is categorized and displayed in the Apple Home app:
    - **Television** (`TELEVISION`) — Default
    - **Streaming Stick** (`TV_STREAMING_STICK`)
    - **Set-Top Box** (`TV_SET_TOP_BOX`)
    - **Apple TV** (`APPLE_TV`)
  - Integrated visual "Apple Home Icon" selector directly inside each TV card in the Homebridge Settings dashboard and configuration schema.
  - *Credit and thanks to **rubenRP** ([homebridge-chromecast-google-tv](https://github.com/rubenRP/homebridge-chromecast-google-tv)) for the HomeKit accessory category selection architecture.*
- **HDMI & Hardware Source Switching**:
  - Added native Apple Home input switching support for HDMI 1, HDMI 2, HDMI 3, HDMI 4, Composite 1/2, Component 1/2, Live TV, and TV Input Selector.
  - Dispatches standard Android hardware keycodes (`KEYCODE_TV_INPUT_HDMI_1..4`, `KEYCODE_TV`, `KEYCODE_TV_INPUT`) seamlessly via Android TV Remote Protocol v2 or ADB keyevent fallback.
  - Extended visual Settings UI to easily add, check/uncheck, or customize any HDMI and hardware inputs.
  - *Credit and thanks to **Tharun P Karun** ([homebridge-androidtv-ultimate](https://github.com/tharunpkarun/homebridge-androidtv-ultimate)) for the Android TV hardware input keycode mapping architecture.*
- **Streamlined Single-PIN ADB Pairing with Auto-Detection of Ports**:
  - Implemented automatic server-side mDNS discovery (`adb mdns services`) to automatically detect pairing and connect ports over the local network without requiring manual user input.
  - Simplified the Settings UI pairing wizard to a single 6-digit PIN input with auto-focus (tucking manual ports into an optional advanced dropdown for restricted network topologies).
  - Automated permanent port `5555` activation (`adb tcpip 5555`) upon pairing so the TV stays permanently connected across reboots without requiring re-pairing.
  - Added an interactive `✓ ADB Connected (Re-pair)` badge in the Settings UI for 1-click re-pairing if TV network settings change.

### Fixed
- **Universal Media Playback Parsing & Volume Bulb Sync**:
  - Rewrote the ADB `dumpsys media_session` parser to be indentation-agnostic across Android 10, 11, 12, 13, and 14 session stack formats.
  - Implemented session boundary detection (`ownerPid=`, `userId`, `package=`) to prevent inactive background entries (Apple TV, Bluetooth, Netflix) from overwriting earlier active playing sessions (e.g., Prime Video, YouTube).
  - Prioritized active `PLAYING` (state 3) sessions across all media session stacks.
  - Removed unintentional polling pauses in `MediaStateManager`, keeping ADB polling active so the Volume / Playback Dimmer Lightbulb in Apple Home accurately and immediately synchronizes when playing or pausing via the physical TV remote.
- **Fast App Switching over Encrypted Remote Protocol**:
  - Added native `sendAppLink` support to launch streaming apps (YouTube, Netflix, Prime Video, Disney+, etc.) directly over the encrypted Remote Protocol v2 TLS connection without requiring ADB.
  - Added case-insensitive and whitespace-tolerant resolution for all HDMI and hardware inputs (`HDMI 1`, `HDMI1`, `HDMI-1`, `Composite`, `Component`, etc.).
  - Bound explicit HAP getters (`ConfiguredName`, `Name`, `Identifier`, `IsConfigured`, `CurrentVisibilityState`, `TargetVisibilityState`) and dynamic identifier mapping for all configured inputs to ensure full Apple HomeKit compliance.
- **Fixed Input Source Collapse Bug in Apple Home**:
  - Fixed a closure variable capture issue in `setupInputSources` where all inputs returned the final loop ID (causing Apple Home to collapse all configured inputs into the last input e.g. HDMI 4). Each input source now permanently retains its unique identifier, configured name, and visibility states.

## [1.1.4] - 2026-09-22

### Added
- **Option to Disable Volume Dimmer Lightbulb (#2)**: Added per-TV configuration toggle (`disableVolumeBulb`) and settings UI checkbox to prevent the separate volume/playback lightbulb accessory from appearing in HomeKit.
- **Dedicated Re-pair Remote Action**: Added a 1-click **"(Re-pair)"** action directly on TV cards in the Homebridge settings UI with socket teardown isolation.

### Fixed
- **Verified Power State & Reversion Guard (#4)**: Removed synthetic/optimistic power state mutations. If the TV is in deep sleep or unreachable (`EHOSTUNREACH`), the HomeKit switch automatically snaps back to **OFF** instead of falsely showing ON.
- **Volume Lightbulb ADB Requirement (#3)**: Restricted the Volume/Playback Dimmer Lightbulb to only appear when ADB is explicitly configured (`adbIpPort`), automatically purging orphan lightbulbs for Cast-only setups.
- **Prevent Phantom Device Discovery (#3)**: Restricted mDNS discovery and accessory publishing strictly to configured TVs in settings, ignoring unconfigured LAN Cast devices (e.g. AV receivers, Nest speakers).
- **ADB Fallback for Remote Keys & Power**: Added automatic ADB fallback (`adb shell input keyevent`) for all HomeKit remote buttons (D-pad arrows, Select, Back, Play/Pause, Volume) and Power (`224` wakeup / `223` sleep) whenever the Android TV Remote SSL connection is disconnected or un-paired.
- **Cast Protocol Heartbeat & Keep-Alive**: Added active 15-second heartbeat PING intervals to prevent Chromecast devices from dropping idle TLS sockets during standby.
- **RemoteManager Uncaught Exception Guard**: Patched internal `RemoteManager` EventEmitter error handling to eliminate `ERR_UNHANDLED_ERROR` uncaught exceptions when Google TV rejects a certificate handshake (`code1: 622`).
- **Synology DSM & Container Compatibility**: Added non-root `sudo -n` fallback when provisioning `android-tools` via `apk` (Alpine Linux) and `apt-get` (Debian/Ubuntu), wrapped mDNS UDP sockets, and handled restricted filesystem permissions (`EACCES`).
- **Child Bridge Stability**: Added global rejection and exception handlers, direct dependency declarations (`castv2`, `protobufjs`), and synchronous protobuf preloading to prevent child bridge process termination.
- **Remote Pairing Timeout Guard**: Added strict 10s socket timeouts on port 6467 and client-side race guards in the plugin UI to eliminate endless loading loops during remote pairing.

### Changed
- **Optimized Console Logging**: Silenced routine 3-second background ADB media polling logs and rate-limited steady-state playback resolution logs to once every 2 minutes (or immediately on state change).

### Documentation
- **IP Stability & MAC Randomization Guide**: Added setup documentation on disabling Android TV MAC address randomization ("Use device MAC") and configuring direct Static IPs to prevent broken DHCP reservations.

## [1.1.3] - 2026-09-15

### Fixed
- **HomeKit UI Sync**: Fixed an issue where the TV power switch would bounce back to "On" in the Apple Home app immediately after being switched off due to asynchronous state propagation. Applied optimistic state updates for instantaneous UI feedback.

## [1.1.2] - 2026-09-14

### Added
- **Funding Options**: Added GitHub Sponsors support for the project.

### Fixed
- **Documentation**: Clarified instructions in the README regarding TV control behaviors.

## [1.1.1] - 2026-09-12

### Fixed
- **Orphaned Lightbulbs on Upgrade**: Fixed an issue where upgrading from 1.0.x to 1.1.x would leave behind an orphaned "Ghost" volume lightbulb accessory in Homebridge due to the new Dynamic UUID engine. The plugin now automatically unregisters the old cache.

## [1.1.0] - 2026-09-12

### Added
- **Auto-Healing Connections (Dynamic IP Tracking)**: The plugin now intelligently tracks the TV's permanent hardware ID. If the TV's IP address changes, the plugin instantly detects it, silently updates its own configuration in the background, and reconnects automatically. You never have to touch the Homebridge UI!
- **Automatic ADB Port Discovery**: The plugin's network scanner instantly detects newly randomized ADB ports over the air and seamlessly connects to it. (Note: Users still need to use their physical remote to toggle Wireless Debugging back ON if their router changes their IP, but once they do, the plugin handles the rest automatically!)

### Fixed
- **No More UI Freezes ("Scanning for TVs" Bug Fixed)**: Applied strict timeouts. The UI will now load instantly and never freeze, regardless of whether your TVs are online or completely dead.
- **No More Duplicate "Ghost" TVs**: The network scanner is now much smarter and strictly prioritizes the primary IPv4 connection, completely eliminating duplicate TV discoveries on modern dual-stack routers.
- **Massively Improved Homebridge Stability**: The plugin now features a polite 30-second cooldown. If a TV drops offline, it patiently waits before trying again, preventing lockups and ensuring Homebridge runs flawlessly for months without crashing.

## [1.0.4] - 2026-09-12
### Added
- Added automatic TV background configuration to persist Wi-Fi connection during deep sleep.

## [1.0.3] - 2026-09-12

### Fixed
- Fixed an issue where the TV accessory would become "Not Responding" due to the child bridge crashing when the TV goes into deep sleep or briefly drops off the network.

## [1.0.2]
### Fixed
- Fixed ADB installer error handling.
- Added automatic ADB installation fallback.

## [1.0.0]
- Initial Release
