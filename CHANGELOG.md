# Changelog

All notable changes to `hackrf-webui` are tracked here.

## Unreleased

- FM **Station details** keep **Current reception** in place while you listen. With a weak signal the block used to disappear and come back each time its SNR estimate dropped out, moving everything below it. It now shows a dash until the next estimate.
- An empty **Reception history** says that nothing has been saved at that frequency and what it takes to save it, instead of reading like a broken link.

## 1.5.0 - 2027-01-01

- FM shows live RDS from the station you are receiving: short name (PS), RadioText, program type, alternative frequencies and RT+ song tags when the broadcaster sends them. It never renames a preset or changes the catalog. [How RDS works](docs/runtime.md#live-fm-rds).
- Scan 87.5 to 108 MHz from the band explorer while a station is playing. Audio pauses during the scan and returns to your station when it ends or you cancel. Listen to what it found or compare two completed scans. Results are signals confirmed on that pass, not a complete station list.
- The FM list keeps catalog stations and your presets alongside what your receiver actually picked up. Reception history is grouped by receiver area and stores no RadioText, song tags or precise positions. See [reception history and band scans](docs/runtime.md#fm-reception-history-and-band-scans).
- **System Status** at `/runtime` shows the server's CPU, memory, temperature, battery and power, plus receiver activity, decoder health, open connections and recent USB changes. Status readings never tune the radio, start a decoder or run a throughput test. Download a safe JSON snapshot without paths, frequencies or station names.
- **Capture storage** shows disk usage, estimated recording time and the recordings behind it. Lock recordings, export originals with a manifest as a TAR, or preview a selection before deleting it. Nothing is deleted automatically.
- **Clearing a module's activity log permanently deletes its linked recordings.** The app now checks the entire batch first. It refuses to clear the log if there are more than 25 recordings or if any are locked, kept, flagged, shared, incomplete or owned by another account. Use [Capture storage](docs/runtime.md#capture-storage-and-cleanup) to review or export recordings first.
- Added `GET /api/runtime/status`, `GET` and `POST /api/runtime/storage`, `GET /api/fm/history` and scan control on FM sessions. See [runtime details](docs/runtime.md#system-status).

**Upgrade:** Stop the receiver and shut down the WebUI server before updating. Back up the database and captures. With Node.js 24, run `./start.sh` without `--skip-build` to rebuild the native audio helper and web app together. RDS and band scans need the new helper. Migrations `0008_fm_history.sql` and `0009_capture_protection.sql` add reception history and recording locks without changing existing captures. Capture management requires Linux, and cleanup requires a filesystem with hard links, so it is refused on exFAT.

## 1.4.0 - 2026-12-28

- Tune FM by typing a frequency or using the dial, keyboard, mouse wheel or touch controls. Search in either direction by signal strength. Cancelling returns to the original station without adding search steps to Recents.
- Share favorites and recent stations across browsers on the same server. Organize favorites in folders, add notes and colors, reorder them and import or export JSON. Find favorites from the command palette.
- Check the negotiated USB speed from the header. Runtime offers an optional two-second receive-only throughput test when the HackRF is idle and the link supports it.
- Compare FM signal levels before and after a gain change, save gain profiles and see estimated SNR and clipping when measurements are available.
- Keep volume, mute and EQ preferences per module. The live audio ducks during clip playback. Tabs coordinate audio output without stopping the receiver, and local pause survives FM retuning.
- Keep station controls and the spectrum accessible on short screens.

**Upgrade:** Back up the database and captures, then run `./start.sh` with Node.js 24. Rebuild the native audio helper and the web app. Migration `0007_station_library.sql` adds the station library without replacing local presets.

## 1.3.0 - 2026-12-28

- FM listeners can pause, rewind and return to live without stopping reception. Choose 30 seconds to 5 minutes of in-memory audio and download a selected range as a WAV. Replay requires AudioWorklet on localhost or HTTPS. Improved live MP3 startup and simulator playback.
- Open the command palette with Ctrl+K, ⌘K or the search button. Find stations, saved FM, Airband and Maritime presets, channels, recordings or actions across modules. Searching does not tune the radio. Receiver handovers still require confirmation.
- **While you were away** shows new and pending captures, storage, hourly activity, observed receiver time and issues. Open the corresponding selection in SIGINT or mark the report seen on this browser. Receiver history starts with this version; no database migration is needed.
- Added protected read APIs for [activity and search](docs/runtime.md#activity-and-search) and links to individual captures and time windows.

## 1.2.0 - 2026-12-28

- The global RX bar shows the active module, exact frequency, channel, state and recording indicator. Mute and Stop remain available when navigating. Switching modules requires confirmation; a stale handover cannot stop a newer session.
- FM, PMR, Airband, Maritime, MORSE, AIS and ADS-B now have independent resizable panels, a focus mode, keyboard controls and narrow-screen drawers. Scanner actions stay visible. Phone navigation moves to the bottom.
- SIGINT saves review decisions immediately and keeps priority separate. Search and filter counts include the full archive, with pagination and automatic refresh that preserves selection, scroll and pending notes.
- Fixed decimal-comma tuning, FM frequency search, incorrect channel selection in Airband and Maritime, and accidental loss of presets and saved locations. Improved the setup dialog, diagnostics, Settings and FM coverage on small screens.
- Added MORSE scanning and review, persistent receiver settings and controls for local AI jobs since 1.1.0. Updated web, catalog and offline audio dependencies and pinned dump1090-fa 11.1. Fixed map request headers and receiver identification.
- API change: clients replacing another module must send the confirmed session ID in `X-Receiver-Session`. Conflicts return HTTP 409. See [runtime details](docs/runtime.md#live-receiver).

## 1.1.0 - 2026-08-11

- Replaced the previous YAMNet/WebRTC audio-analysis pipeline with local SIGINT Audio v2: Silero VAD v6 detects bounded radio-voice regions and `Systran/faster-whisper-base` transcribes only those regions, with pinned model assets and revisions, benchmark tooling and the original WAV retained as the source of truth.
- Expanded the SIGINT review workspace with reusable saved views, richer filters and counts, active-filter chips, queue-aware review progression, persisted resizable panels, note autosave and race-safe review updates.
- Added persistent AIS and ADS-B contact views with search, live/history scope, operational filters and sorting, plus clearer runtime diagnostics and tracking summaries.
- Made AIS and ADS-B reception explicitly operator-controlled: opening either workspace no longer starts a decoder or claims the HackRF until `START SCANNING` is selected.
- Improved narrow-screen SIGINT usability with filter and evidence drawers instead of clipped fixed-width panels.
- Added byte-range streaming for stored WAV captures, including `Content-Length`, `Accept-Ranges`, `206 Partial Content` and `416 Range Not Satisfiable`, restoring reliable duration and seeking for recordings.
- Added accessible names and state semantics to SIGINT search, FM catalog filters and AIRBAND/MARITIME manual tuning and scan-mode controls.
- Hardened local browser hardware controls, API origin handling, runtime setup diagnostics, HackRF detection and GCC 16 ADS-B builds.
- Added focused unit and Playwright coverage for the AI pipeline, review workflows, filters, responsive layout, explicit decoder startup, accessible controls and WAV range responses.
- Kept downloaded faster-whisper model weights out of release package contents while preserving the small pinned Silero VAD asset required by the application.

## 1.0.2 - 2026-08-10

- Updated the application and catalog dependency sets, including Next.js 16.3, React 19.2.8, Playwright 1.62, Tailwind CSS 4.3 and better-sqlite3 13.
- Refreshed transitive security overrides and lockfiles; root and catalog dependency audits report zero vulnerabilities.
- Updated GitHub Actions workflows to `actions/checkout@v7` and `actions/setup-node@v7`.
- Kept the protected `/runtime` page out of the unauthenticated browser-console smoke suite while retaining dedicated token-auth E2E coverage.
- Simplified GitHub Release titles to use the version tag directly.

## 1.0.1 - 2026-05-11

- Moved the repository and CI baseline to Node.js 24 LTS / npm 11 with GitHub Actions using the pinned `.node-version`.
- Added token-auth Playwright smoke coverage so protected runtime APIs and browser token injection are verified in CI.
- Added `start.sh` runtime-gate tests, idempotent DB migration tests, SIGINT capture path-traversal coverage and offline-map fallback tests.
- Added a redacted `/runtime` diagnostics page backed by `/api/runtime/diagnostics` for support-friendly health checks.
- Added a manual GitHub Actions release workflow that verifies checks, build, bundle budget and E2E smoke before publishing a tag/release.
- Fixed the diagnostics map manifest path to match `public/tiles/osm/manifest.json` and hardened SIGINT capture summaries so unsafe paths are not exposed.

## 1.0.0 - 2026-05-06

- Initial public local-first HackRF web UI release with FM, PMR, AIRBAND, MARITIME, AIS, ADS-B and SIGINT workspaces.
- Added CI-oriented quality scripts for linting, clean typechecking, tests, audits, catalog checks, package dry-runs and script syntax checks.
- Added Node test coverage for catalog, location, scanner activity, API auth and radio-session validation logic.
- Hardened local API access with token enforcement for non-loopback hosts, origin checks for unsafe methods and browser helpers for protected API/SSE/audio calls.
- Added server-side validation for radio session create/update payloads, including channel deck limits, gain ranges, frequencies and location bounds.
- Added catalog and bundle budget checks for release hygiene.
- Added supply-chain guardrails for pinned ADS-B backend refs and optional SHA-256 checks for downloaded runtime assets.
- Added release, contribution and security documentation.
- Added an opt-in HackRF simulator for FM/PMR/AIRBAND/MARITIME development without physical SDR hardware.
- Added Playwright simulator smoke coverage for hardware status, FM audio, retune, spectrum and shutdown flows.
- Added `HACKRF_WEBUI_REPLAY=1` deterministic AIS / ADS-B map feeds with local history fixtures for hardware-free demos and CI.
- Added a redacted `/api/runtime/diagnostics` endpoint for release/support checks without leaking tokens, serials or external paths.
- Added Playwright replay-map and release smoke coverage across main routes, APIs and browser console errors.
