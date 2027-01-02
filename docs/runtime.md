# Runtime Guide

This page keeps the operational details out of the public README while preserving the commands and behavior needed by users who want to understand or customize the runtime.

## Live receiver

One HackRF serves one live session. Leaving its module does not stop reception. Use the RX strip to return, adjust browser volume, mute or stop the displayed session. A new browser tab can join audio with Play; simply opening a view does not take over the device. REC reflects open native capture files, not just a squelch hit. A separate capture player is unaffected by the receiver volume.

For API clients, `GET /api/radio/sessions` returns the current owner. Send `X-Receiver-Session: idle` on `POST /api/radio/sessions` for an idle-only start. To change modules, obtain confirmation and send the exact current session ID instead. A mismatched expectation or a cross-module request without confirmation returns `409` without stopping the current owner. Legacy FM stream URLs also refuse to take over another module. Use `PATCH` or `DELETE` on `/api/radio/sessions/{id}` to target a specific session.

### System Status

Open `/runtime` or search for **System Status** in the command palette. Resource readings refer to the machine running HackRF WebUI, not your browser. CPU usage needs two samples. The first reading and the first after a long gap are blank, not zero. Linux reports available memory including reclaimable cache, a CPU package sensor if recognized, and the first present system battery. A USB peripheral battery does not count. External power is reported independently, even without a battery. Missing sensors stay unavailable.

The receiver panel counts open session event connections, not people or IP addresses. Stopping a session closes its subscriptions, including those opened by other tabs. A tab can hold multiple connections. During an FM search or survey, the probe is not presented as a listening frequency. FM SNR is an estimate, RF level is in dBFS, and clipping is the proportion of samples that reached the limit. The RDS indicator reports decoder state without copying broadcast text or station names into the status history.

`GET /api/runtime/status` uses the normal sensitive API access rules and returns an uncached JSON sample. It uses existing telemetry and USB enumeration data. It does not start a decoder, tune the radio, call `hackrf_info` or run a throughput test. The shared hardware header can identify an idle device once per observed USB enumeration and retry failed identification after a minute. Successful identification is discarded when the device disappears or changes. The timeline shows up to 100 recent events from observed receiver intervals, incidents and USB transitions within the last 30 days. It is not a continuous system log. Hardware and simulated USB changes are kept separate.

### Capture storage and cleanup

**Capture storage** shows capacity on the capture volume, not the browser device. Recording time uses free bytes divided by 100,000 bytes/s for 50 kHz mono PCM16 WAV or 4,100,000 bytes/s with 2 MS/s signed 8-bit I/Q. This is an estimate, not guaranteed runtime. The volume meter excludes unused blocks reserved for the system. Available recording time uses only space available to the recorder; it does not reserve space. Maps and the database can be on different volumes. Usage by module describes linked recordings. A tree scan can also see unlinked files. A partial result is not an authoritative total.

The warning threshold defaults to 5 GiB per browser. Set it to zero to disable the warning. No threshold deletes files. Live telemetry refreshes about every four seconds, the capture inventory every minute while visible. Use **Refresh storage** after an external change. **Refresh diagnostics** takes a separate technical snapshot. **Download safe JSON** exports only selected status fields, not paths, tuned frequencies, GPS, station names, raw messages or recordings.

- **Lock** protects a recording independently of its review. Kept and flagged items, active streams, unfinished jobs and shared, unverifiable or broken media are also ineligible for cleanup. Review status can be changed in SIGINT. Locking does not make a backup.
- **Export selected** downloads a TAR of the original media and a JSON manifest with recording times, frequencies, formats and review/lock state. Treat it as private. Select at most 25 recordings on one page and keep each archive below 512 MiB. Verify the download before cleanup. If a file changes while transferring, the archive can fail. Try a smaller selection after refreshing.
- **Preview cleanup** shows the file count and estimated bytes. Only the separate delete confirmation removes eligible data. Selection changes, lock changes, restart or an expired preview require a fresh preview. Deletion also removes related analysis and reviews, not unrelated activity or tracks. This is permanent. Unlinked recordings are never selected automatically.
- **Clear** in a module's activity log permanently deletes the log and the module's linked recordings. The app checks the whole batch first and refuses to clear it if there are more than 25 recordings or any recording is ineligible. Use **System Status** to review or export recordings before clearing the log.
- Both cleanup paths require the WebUI account to own every selected file. Linux may allow moving a file owned by another account but prevent restoring it after a database error. Readable imports can still be exported if they pass the other checks. The WebUI never changes file ownership or permissions to make a recording eligible.
- Export, preview, confirmed deletion and module clearing check file sizes against the database before verifying any saved checksums. Verification covers at most 512 MiB of checksummed files per request, across the entire selection. Choose a smaller batch if necessary. A single checksummed file over that limit cannot be exported or deleted here. Files without a saved checksum still undergo the usual ownership and file checks. The separate TAR limit includes the manifest, headers and padding.

`GET /api/runtime/storage` accepts optional `page` (one-based), `module` (`pmr`, `airband`, `maritime`, `morse`) and `filter` (`all`, `protected`, `discarded`, `issues`). The response includes usage totals, issue counts, partial and writable flags and up to 25 inventory items. Inspection is bounded to 10,000 recordings, 50,000 file references and 50,000 entries per scanned tree. The server requires Linux `/proc` for descriptor-based media checks. Pre-linkage recordings require corroborated ownership, not a guessed parent directory.

`POST /api/runtime/storage` accepts JSON containing `ids` (1–25 distinct capture IDs) and `action`: `protect` with a boolean `protected`, `export` for an `application/x-tar` attachment, `preview` for a 60-second single-use ticket, or `delete` with that `ticket` and the same IDs. The ticket is valid on the issuing process only. The preview includes `validForMs` for the browser countdown and `expiresAt` for the server deadline. The server checks expiry on confirmation. Normal sensitive API access and mutation origin rules apply. Errors include 400 (invalid input), 409 (conflict), 413 (archive too large) and 503 (unavailable). Do not retry deletion automatically. Cleanup checks hard-link support before moving any original, stages files on their own filesystem and restores them on a failed transaction. On filesystems without hard links, such as exFAT, cleanup is refused. A shared file or unverified link can also prevent cleanup. After a sudden shutdown or reported staging error, stop further changes, preserve the database and any `.vault-stage-*` directories, and reconcile them with backups before retrying. There is no automatic recovery after a crash.

### USB link

Select the USB status in the header by touch, click or keyboard to see the negotiated speed, device, firmware, configured sample rate and nominal I/Q payload. **Open USB diagnostics in System Status** takes you to the full panel. On Linux the indicator reads the device's negotiated speed, not the root hub's maximum. A HackRF One normally reports **High-speed · 480 Mb/s**. At **12 Mb/s** even the 2 MS/s FM stream needs more bandwidth than the link can supply. Check the connection before listening. An unknown speed, missing sysfs access or multiple candidate devices is not evidence of a bad cable. The device model is shown only when identified.

The configured sample rate and nominal I/Q payload (two bytes per complex sample) are not measured throughput. **Run RX throughput test** reserves an idle receiver in this server, receives at 100 MHz and 8 MS/s for two seconds, counts and discards 32 MB, then releases the reservation. It needs `hackrf_transfer`. Timing includes startup and shutdown. An incomplete read or changed device is not reported as a successful measurement. You can cancel; the server also limits the operation to eight seconds plus cleanup. A 12 Mb/s link cannot carry 32 MB in eight seconds even before USB overhead; Runtime disables the physical test and the API refuses it with `insufficient-bandwidth` (HTTP 503). In simulator mode the operation exercises the reservation but never reports physical throughput. Do not run a second radio application during the test.

`GET /api/hardware` includes `usbLink`. To start the explicit test send a JSON body containing only `id` (a UUID) to `POST /api/hardware/usb-test`. To cancel, send the same body to `DELETE /api/hardware/usb-test`. Normal API access rules apply. **While you were away** lists changes observed at status checks, not a continuous OS event log. The app does not reset USB or change firmware.

### Station library

The library icon opens Favorites and Recents. Star the current station in the header or a selected station in a compatible module. Drag to reorder, or use the up and down buttons. Edit a favorite to add a color, notes and folder. Removing a folder returns its favorites to Unfiled. This never edits scanning lists or deletes local presets.

The library is shared by clients connected to the same server, not private to a tab. A favorite is identified by module and frequency. The server keeps up to 300 favorites, 100 folders and 50 distinct recent stations. Recents use confirmed tunes, not search input or exploratory FM hops. The dial shows nearby FM favorites as gold diamonds.

**Export** saves folders and favorites, not history, to a versioned JSON file. **Import** validates the whole file before merging. Existing favorites are retained and folders with matching names are reused. The file limit is 1 MiB. `GET /api/library` reads the shared view; `GET /api/library?export=1` returns the portable file. Changes go to `POST /api/library`.

### Listening controls

Volume, mute and equalizer are saved per module in the current browser. Use **Audio settings** for Flat, Voice or Music and browser-supported output devices. Output selection can require HTTPS or loopback, browser permission and OS support. Media keys affect listening, not the radio session. The tab title follows the confirmed station.

Tabs on the same origin and in the same browser profile use an exclusive Web Lock where available. Choose **Listen in this tab** to move playback. The requesting tab stays silent until the previous tab silences its output and releases the lock. A suspended tab may delay the handoff; closing or reloading it frees the lock. In-app navigation keeps listening; a reloaded tab does not claim output automatically. If Web Locks are unavailable, storage events or BroadcastChannel provide best-effort coordination only: delays can cause brief overlap, and without either channel, tabs cannot coordinate. If lock access is denied, the receiver stays silent rather than bypassing exclusion.

Moving playback does not stop the radio or restart or transfer either tab's replay buffer. While a recording plays, live output falls to 25% of its current setting. Pausing or ending the last clip restores the current level without undoing manual mute. Listening effects are downstream of the FM replay buffer and do not alter exported WAV samples.

### FM dial and signal quality

The dial covers 64 to 108 MHz. Typing alone does not tune. Press Enter or **Tune** to submit, Escape to discard, or select a step and drag the scale. A drag tunes on release. The wheel groups adjacent movements into one change. The focused scale also accepts arrow keys, Page Up/Down (five steps), Home and End. Dots mark frequencies in the filtered catalog, not confirmed broadcasts.

The double arrows search for a persistent peak with occupied bandwidth in fresh WFM spectra. They do not walk the catalog or identify the broadcaster. A search needs an active FM session. It interrupts listening and clears replay. **Stop** on the dial cancels the search; **Stop** on the RX bar ends the session. Searching runs on the server for up to 20 seconds plus time to settle an outstanding change or return to the original station. A busy band, weak signals, the LO spur mask or changing conditions can cause false hits or missed stations. Fine-tune the result if needed.

Send `PATCH /api/radio/sessions/{id}` with only `{"seek":1}` for up, `{"seek":-1}` for down or `{"seek":0}` to cancel. A search uses the current FM stream. The snapshot reports `seeking`, `seekMessage`, and the active and pending stations. The server stops sending audio to open players during a search. The native WFM receiver also stops feeding audio to FFmpeg before the first hop, while continuing to measure signals. Only a confirmed selection or return releases audio. Rebuild the bundled helper with `npm run build:native` when upgrading; older helpers do not implement `SEEK` and `LISTEN`. Cancelling or timing out ends the search, even if the receiver replies late. The server waits for any pending reply before retuning to the starting frequency. If the receiver cannot confirm the return, select a station explicitly or stop the receiver. Changing gain alone will not resume audio. Cancelled results never appear in Recents.

The meter and plot use the same confirmed FM session. The plot clears during tuning or search, when the frequency changes, and when fresh spectrum frames stop arriving. A fresh RF level can still appear without a spectrum.

Read the meter below the spectrum controls while FM is active:

- **RF** is filtered complex RMS in dBFS, referenced to 128 ADC counts. It is not antenna power in dBm.
- **Floor** is the median background bin in dB relative to this spectrum's peak, excluding the tuned channel and offset-tuning spur. It is not comparable across different peaks. **Est. SNR** uses the average power within ±90 kHz above that background. Nearby stations can bias the estimate. A dash means insufficient evidence, not zero.
- **Clipping** counts raw I/Q pairs where either component hits an 8-bit limit before demodulation. Persistent rail hits suggest reducing gain. No rail hits cannot rule out analog overload. Older native helpers and the simulator omit these counters.

In **Station details**, edit LNA, VGA and audio gain, then choose **Apply to live FM**. This restarts the stream and resets replay. The comparison uses the preceding RF level on that frequency. Loading a named profile edits the controls without starting reception. Up to 20 profiles are saved in this browser; saving the same name replaces that profile.

### Live FM RDS

Tune a broadcast station and give it a few seconds. The short name (PS) can change as the broadcaster cycles through messages. RadioText may take longer: the receiver needs several groups to put the message together. The program identifier (PI) is a hexadecimal code and the program type (PTY) uses the European RDS labels. Alternative frequencies (AF) are announcements, not signal measurements. The receiver never retunes to them automatically. Artist and title require explicit RadioText Plus (RT+) tags; a line of plain text is not proof of either.

This information comes from the **live** frequency, even when listening to earlier audio. It does not rename a preset, change the catalog or travel with a WAV clip. A weak signal can give clear audio but no usable RDS. Missing information does not mean the station isn't transmitting it.

The native WFM receiver taps the 57 kHz subcarrier in the 500 kHz FM multiplex before filtering the mono audio. It uses the existing IQ stream, not a second USB connection or an online lookup. With telemetry enabled (`-R`), only groups with all four checkwords and the correct block offsets reach the server. Exploratory seek steps are excluded. If you reuse an older native binary, rebuild it with `npm run build:native` before testing RDS. Do not rebuild underneath a running receiver.

### FM reception history and band scans

Catalog names describe a reference list, not a radio measurement. Two stations can use the same frequency. Use **Station details** to compare the live broadcast with earlier observations. A different PI is a reason to check a frequency, not proof that a preset is wrong. PS names can change even when the PI stays the same. Neither listening nor scanning edits the catalog, manual presets or favorites.

Tune a station first. A band scan pauses playback and clears the replay buffer. It sweeps overlapping windows from 87.5 to 108 MHz, then revisits candidates on a 100 kHz grid with audio muted. The same receiver checks for a persistent signal centered on the channel. A strong neighboring station can still send readable RDS when the dial is off center. The receiver can show that text live, but only saves a PI when fresh spectrum and the measured FM offset support the tuned frequency. The results are **not** an exhaustive station list. A weak signal can be missed, a non-broadcast signal can look like FM, and a short visit may not recover a station name. Estimated SNR is relative to the measured background, not calibrated field strength.

Cancel to return to the original frequency. The server waits for the receiver to confirm its return before resuming audio. If confirmation fails, reselect the station or stop the receiver. Closing the panel is not cancellation. Stopping the receiver ends the scan without starting another stream. Incomplete runs are labeled separately. Compare completed scans under similar gain and antenna conditions: a missing signal means it was not confirmed on that pass.

Local SQLite history separates simulator and hardware, and groups observations by receiver area at tune time, not the station's transmitter or search filters. Catalog mode uses the configured city or country. Map and GPS positions are rounded to two decimal places. Unconfigured sessions use Local. Retune after changing location. Listening saves a frequency only when a signal centered on it holds an estimated SNR of at least 8 dB, so a weak station can play without appearing in history. History stores reception times, estimated SNR when available, confirmed PI variants, short PS names and announced alternative frequencies. It does not store RadioText, RT+ song fields or precise GPS tracks. **Live RDS** in the receiver bar refers to the current broadcast, even during replay.

The FM session accepts `PATCH /api/radio/sessions/{id}` with `{"scan":"start"}` or `{"scan":"cancel"}` alone. `GET /api/fm/history?site=local` reads that site's station history and recent runs; there is no client endpoint for submitting measurements. For the native helper, `SEEK` and `SURVEY` both suppress PCM until `LISTEN`. Only `SURVEY` enables private RDS verification on the probe. Rebuild the native helper and server together.

### FM replay

During a native FM retune, playback waits for the receiver to confirm the new frequency. A rejected change resumes the previous station live. If no reply arrives within five seconds, the RX strip reports the missing confirmation instead of guessing the frequency. A late reply can still settle the change. Selecting the station again after that warning opens a fresh audio stream in the same session.

The listening tab keeps two minutes by default. Choose 30 seconds, 1, 2 or 5 minutes on the RX bar. Only the length preference is stored in this browser. The buffer holds decoded mono PCM in RAM (about 29 MB at five minutes, 48 kHz). A long pause stops at the oldest available sample. Mute and volume apply after buffering. Changing the station, restarting audio, stopping reception or reloading the tab clears the buffer. Navigation within the app does not.

**Clip** downloads a 16-bit mono WAV from the current playhead to live, or a custom range measured back from live. For example, Start 20 and End 5 saves 15 seconds. This is a listening copy of the decoded stream, not original RF evidence or a new SIGINT entry. The server does not write a replay file.

Replay requires a secure context (localhost, loopback or HTTPS), Web Audio and AudioWorklet. Without these you can still listen live. Where available, Media Source Extensions feed the existing MP3 session into the player incrementally. Browser suspension or a loss of connectivity can interrupt buffering.

### Activity and search

**While you were away** reads saved captures and logged activity. On first use it shows the past 24 hours. **Mark seen** remembers the displayed end time in this browser. The next report starts there, up to 30 days back. Closing the dialog, opening SIGINT and the one-minute refresh while visible do not advance it. The time window includes its start and excludes its end. Capture totals use the archive creation time and count a WAV/IQ pair once; file totals sum known sizes. The UTC chart groups events by start hour, not recordings by save time.

Receiver time is sampled from managed sessions. Only observed intervals, not downtime between observations, contribute. Checkpoints may lag by 30 seconds; prior versions did not record this history. Error counts distinguish session errors, missing devices and lost streams. The existing `scan_runs` table stores these spans and categories, not audio or error text. Only this feature's spans and issues older than 30 days are pruned on daily maintenance.

- `GET /api/activity-summary?since=<Unix milliseconds>` returns the server's time window and counts. Use `savedFrom` and `savedBefore` with `/sigint` to reopen that window, optionally with `reviewStatus=pending`.
- `GET /api/command-palette?q=<text>&country=<catalog ID>` returns matching station and capture metadata. Local presets remain in the browser. `/sigint?capture=<id>` opens that recording without autoplay. Both API reads use the normal sensitive-request policy and do not enqueue analysis. SIGINT lists filtered by these links skip worker startup. While the scope is active, detail and refresh requests use `?analysis=existing` to read existing results only. Returning to the unfiltered archive restores its usual analysis policy.

## Start script

The recommended production-style start is:

```bash
./start.sh
```

By default, `start.sh`:

- installs missing system dependencies on common Linux distributions
- installs `gpsd` packages when the distribution exposes them, so live GPS positioning is ready when needed
- installs Node dependencies
- prepares the local `SQLite` runtime storage under `db/` and runs pending migrations automatically
- verifies the bundled Silero VAD model under `assets/ai/`
- installs a local SIGINT Audio v2 runtime under `runtime/` using `uv`, managed `Python 3.13`, ONNX Runtime and faster-whisper
- prepares the multilingual `Systran/faster-whisper-base` model under `runtime/ai-models/`; normal analysis stays offline after this explicit setup step
- ensures a managed offline map stack unless `--skip-maps` is used
- installs a dark global basemap capped near `4 GB` by default
- optionally adds one high-detail country overlay when `--map-country` is set
- prompts for a country overlay in interactive terminals if none is configured yet
- installs or updates the local `dump1090-fa` ADS-B backend unless `--skip-adsb-runtime` is used
- builds the native `HackRF` receiver binaries
- builds the Next.js app
- starts the web UI in production mode

Default address:

```text
http://127.0.0.1:3000
```

Module routes:

- `/sigint`
- `/fm`
- `/pmr`
- `/airband`
- `/maritime`
- `/ais`
- `/adsb`
- `/morse`

`/settings` controls startup, sidebar and local AI preferences. `/runtime` shows [System Status](#system-status) and redacted diagnostics.

The root route `/` restores the last operational module if enabled and available. Otherwise it opens the default module chosen in Settings, or `/fm` if none is set.

If the default port is busy and you did not explicitly force a port, the script automatically falls forward to the next free one it can find.

## Supported package managers

`start.sh` knows how to install common runtime dependencies through:

- `apt` for Debian / Ubuntu
- `dnf` for Fedora / RHEL-like systems
- `pacman` for Arch-based systems
- `zypper` for openSUSE

If your distribution does not expose one of the required packages in its enabled repositories, the script stops with a clear error so you can install that package manually and rerun it.

## Useful start options

```bash
./start.sh --check
HACKRF_WEBUI_TOKEN="$(openssl rand -hex 32)" ./start.sh --host 0.0.0.0 --port 4000
./start.sh --skip-system-deps
./start.sh --skip-npm --skip-build
./start.sh --skip-ai
./start.sh --map-global-budget 4G
./start.sh --map-global-zoom 10
./start.sh --map-country ES
./start.sh --map-country ES --map-country-zoom 14
./start.sh --skip-adsb-runtime
./start.sh --reinstall-adsb-runtime
HACKRF_WEBUI_SIMULATOR=1 HACKRF_WEBUI_REPLAY=1 ./start.sh --skip-system-deps --skip-maps --skip-adsb-runtime --skip-ai
./start.sh --rebuild
HACKRF_WEBUI_GPSD_HOST=127.0.0.1 HACKRF_WEBUI_GPSD_PORT=2947 ./start.sh
```

What they do:

- `--check` validates the local setup and prints a status report without changing the machine
- `--host` and `--port` override the bind address; non-loopback hosts require `HACKRF_WEBUI_TOKEN`
- `--skip-system-deps` avoids package-manager changes
- `--skip-npm` and `--skip-build` reuse existing local artifacts
- `--skip-ai` leaves the local SIGINT AI runtime untouched or absent
- `--map-global-budget` controls the target size of the shared global basemap layer
- `--map-global-zoom` forces the shared global basemap max zoom
- `--map-country` installs or refreshes one high-detail country overlay on top of the shared world layer
- `--map-country-zoom` controls the overlay max zoom for that country
- `--skip-maps` keeps AIS and ADS-B in live-tile mode
- `--skip-adsb-runtime` keeps the existing ADS-B backend untouched or skips it entirely
- `--reinstall-adsb-runtime` forces a rebuild of the pinned local `dump1090-fa` backend; a normal start also rebuilds it if its installed revision does not match the requested pin
- `HACKRF_WEBUI_SIMULATOR=1` enables a virtual HackRF for browser-audio module development without physical SDR hardware
- `HACKRF_WEBUI_REPLAY=1` serves deterministic AIS / ADS-B map fixtures and history through the live APIs
- `--reinstall-ai` rebuilds the local SIGINT AI runtime and Python packages
- `--rebuild` forces a fresh `npm ci` and production rebuild
- `HACKRF_WEBUI_GPSD_HOST` and `HACKRF_WEBUI_GPSD_PORT` point the app at a non-default GPSD listener when needed

Environment overrides also work:

```bash
HOST=0.0.0.0 PORT=4000 HACKRF_WEBUI_TOKEN="$(openssl rand -hex 32)" ./start.sh
MAP_GLOBAL_BUDGET=4G ./start.sh
MAP_GLOBAL_MAX_ZOOM=10 ./start.sh
MAP_COUNTRY=ES MAP_COUNTRY_MAX_ZOOM=14 ./start.sh
DUMP1090_FA_REINSTALL=1 ./start.sh
AI_REINSTALL=1 ./start.sh
HACKRF_WEBUI_SIMULATOR=1 ./start.sh
HACKRF_WEBUI_REPLAY=1 ./start.sh
HACKRF_WEBUI_AI_PYTHON=3.13 ./start.sh
HACKRF_WEBUI_AI_ASR_MODEL=Systran/faster-whisper-base ./start.sh
HACKRF_WEBUI_AI_ASR_MODEL=<model-id> HACKRF_WEBUI_AI_ASR_REVISION=<commit-sha> ./start.sh
HACKRF_WEBUI_AI_CPU_THREADS=4 HACKRF_WEBUI_AI_HOTWORDS="PMR, Bilbao, recibido, cambio" ./start.sh
HACKRF_WEBUI_GPSD_PORT=2947 ./start.sh
```

## Development without a physical HackRF

Set `HACKRF_WEBUI_SIMULATOR=1` when you want to develop or smoke-test the web UI on a machine that does not have a HackRF attached:

```bash
HACKRF_WEBUI_SIMULATOR=1 HACKRF_WEBUI_REPLAY=1 ./start.sh --skip-system-deps --skip-maps --skip-adsb-runtime --skip-ai
```

Simulator mode affects the browser-audio modules: `FM`, `PMR`, `AIRBAND` and `MARITIME`. It reports a virtual connected HackRF, streams short MP3 audio chunks to the browser, and generates synthetic signal telemetry plus spectrum frames so tune, retune, scanner and status flows can be exercised without USB hardware. When launched through `start.sh`, simulator mode builds only the web bundle (`npm run build:web`) because the native HackRF binaries are not needed.

Replay mode is the matching map/feed fixture layer. Set `HACKRF_WEBUI_REPLAY=1` to serve deterministic `AIS` vessels and `ADS-B` aircraft through `/api/ais`, `/api/adsb` and their history endpoints without starting the live RF decoders or the managed `dump1090-fa` backend. This is intended for demos, UI development and CI smoke tests; leave it unset for real radio operation.

The redacted diagnostics endpoint is available at `/api/runtime/diagnostics`. It reports app version, simulator/replay mode, auth configuration status, path availability, hardware status, AIS/ADS-B runtime health and radio-session counters while redacting tokens, serials, bearer values and external paths.

Both simulator and replay modes are opt-in only. Leave `HACKRF_WEBUI_SIMULATOR` and `HACKRF_WEBUI_REPLAY` unset for real radio operation.

## API token and LAN mode

`hackrf-webui` controls local radio hardware, starts streams and writes captures. The default host is `127.0.0.1`; this needs no token for normal local use.

When you bind to a non-loopback host, `start.sh` requires `HACKRF_WEBUI_TOKEN`:

```bash
HACKRF_WEBUI_TOKEN="$(openssl rand -hex 32)" ./start.sh --host 0.0.0.0 --port 4000
```

The token is accepted through `Authorization: Bearer`, `X-HackRF-WebUI-Token`, or an `apiToken` query parameter for browser transports that cannot set headers. `start.sh` mirrors `HACKRF_WEBUI_TOKEN` into `NEXT_PUBLIC_HACKRF_WEBUI_TOKEN` so the browser UI can authenticate protected API, SSE and audio-stream requests.

This is intended for trusted LAN protection. Anyone who can load the UI can read the browser token, so do not treat it as multi-user auth and do not expose the service directly to the internet. For remote use, prefer VPN / SSH tunnel / authenticated reverse proxy and HTTPS.

If you embed the UI behind another origin, set an explicit unsafe-request allow-list:

```bash
HACKRF_WEBUI_ALLOWED_ORIGINS="https://radio.example.net" ./start.sh
```

## Runtime requirements

For normal usage, the app needs:

- `HackRF` userspace tools, including `hackrf_info`
- `libhackrf` development headers so the bundled native binary can be built
- `ffmpeg`
- `cc`
- `pkg-config`
- `ncurses` development headers
- `Node.js` `24.x` LTS
- `npm` `11+`
- `curl`

Optional but supported:

- `gpsd`
- a compatible GPS receiver, such as a USB `u-blox`, if you want live physical positioning

`start.sh` tries to install `gpsd` on the supported Linux package managers, but the app still runs without it if you only want fixed manual positions.

## Local runtime storage

`hackrf-webui` is local-first, so runtime evidence is stored on disk next to the project:

- `db/app.sqlite`
  - the local `SQLite` database
  - stores module activity events, route history for `AIS` / `ADS-B`, capture metadata for linked audio / IQ evidence, and `SIGINT` review / AI state
- `data/captures/`
  - stores activity-triggered `WAV` audio and raw `IQ .cs8` captures for `PMR`, `AIRBAND` and `MARITIME`
  - is organized per day and per stream session under the project tree
  - keeps large binaries on disk while `SQLite` stores the linkage and metadata
- `runtime/`
  - stores the local AI toolchain
  - includes the managed `uv` bootstrap, the pinned `Python 3.13` install, the AI virtualenv and the faster-whisper model cache

What already persists today:

- `PMR`, `AIRBAND`, `MARITIME` activity logs
- `PMR`, `AIRBAND`, `MARITIME` activity-linked `WAV` and raw `IQ` captures
- local AI queue state, classifications and tags for `PMR`, `AIRBAND` and `MARITIME` captures
- local Silero voice regions and accepted faster-whisper transcriptions, with language and quality metadata
- `AIS` vessel position history
- `ADS-B` aircraft position history

The FM station catalog is intentionally not stored in the database. It remains a sharded static catalog under `public/catalog`.

## Global location

The top bar exposes a shared location button on every module. That dialog controls two separate things:

- `Catalog scope`
  - country and optional city
  - used by FM defaults and regional scan logic such as Maritime Smart Local
- `Exact position`
  - used by map-centric views and any feature that needs true operating coordinates
  - can come from:
    - the selected city centroid
    - an exact map pin you place manually
    - a live fix from local `gpsd`

This split matters:

- you can keep `Bilbao` as the catalog scope for FM and Maritime
- while using a more exact rooftop antenna pin for map centering
- or while letting `gpsd` drive the exact coordinates when operating mobile

The exact position picker uses the same offline-capable basemap stack as `AIS` and `ADS-B`, so it stays usable without internet once the local map pack is installed.

## Managed maps

The map stack is managed by [`manage_maps.sh`](../manage_maps.sh), which wraps [`scripts/manage-maps.mjs`](../scripts/manage-maps.mjs).

Useful commands:

```bash
./manage_maps.sh status
./manage_maps.sh ensure
./manage_maps.sh ensure --global-budget 4G
./manage_maps.sh add-country ES
./manage_maps.sh add-country ES --country-max-zoom 14
./manage_maps.sh remove-country ES
./manage_maps.sh list-countries
./manage_maps.sh clean
```

Upgrade examples:

```bash
./manage_maps.sh install-global --global-max-zoom 11 --reinstall
./manage_maps.sh add-country ES --country-max-zoom 14 --reinstall
./manage_maps.sh ensure --global-max-zoom 11 --country ES --country-max-zoom 14 --reinstall
```

Behavior:

- the global layer is chosen from a size budget, not a hardcoded profile
- the default `4 GB` budget currently lands on a world extract up to `z10`
- country overlays start at the first zoom above the global layer and extend to the configured country zoom
- maps are stored under `public/tiles/osm/global` and `public/tiles/osm/countries`
- if a layer already exists at the same or higher zoom, the manager keeps it
- use `--reinstall` when you want to force a rebuild or move to a higher target zoom
- with the current Protomaps `v4.pmtiles` source, the practical hard limit is `z15`

The managed manifest lives at `public/tiles/osm/manifest.json` and uses a single clean layered schema:

- `version: 1`
- one global PMTiles layer
- zero or more country PMTiles overlays

There is no legacy compatibility layer for earlier map manifest formats in the current tree.

## Manual production start

If you prefer to handle dependencies yourself:

```bash
npm ci
npm run db:migrate
node ./scripts/install-dump1090-fa.mjs
npm run build
npm run start -- --hostname 127.0.0.1 --port 3000
```

If you also want the local SIGINT AI runtime without using `start.sh`, install it under the project tree:

```bash
export UV_UNMANAGED_INSTALL="$PWD/runtime/tools/uv"
curl -fsSL https://astral.sh/uv/install.sh | sh
runtime/tools/uv/uv python install --install-dir runtime/python 3.13
runtime/tools/uv/uv venv --python 3.13 runtime/ai-venv
UV_CACHE_DIR=runtime/uv-cache runtime/tools/uv/uv pip sync --python runtime/ai-venv/bin/python scripts/ai/requirements.txt
runtime/ai-venv/bin/python scripts/ai/audio_analyzer.py \
  --prepare \
  --vad-model assets/ai/silero_vad_v6.onnx \
  --model-cache runtime/ai-models \
  --asr-model Systran/faster-whisper-base \
  --asr-revision ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66
runtime/ai-venv/bin/python scripts/ai/audio_analyzer.py \
  --check \
  --vad-model assets/ai/silero_vad_v6.onnx \
  --model-cache runtime/ai-models \
  --asr-model Systran/faster-whisper-base
```

SIGINT Audio v2 replaces the previous YAMNet/WebRTC pipeline. Silero identifies short radio voice regions and faster-whisper transcribes only those bounded regions. Accepted text is review assistance, not authoritative evidence; the original WAV remains the source of truth. Set `HACKRF_WEBUI_AI_ASR_MODEL` together with its immutable `HACKRF_WEBUI_AI_ASR_REVISION` commit SHA to benchmark another faster-whisper model, `HACKRF_WEBUI_AI_CPU_THREADS` to tune CPU use, and `HACKRF_WEBUI_AI_HOTWORDS` to supply optional local radio vocabulary. The default is `Systran/faster-whisper-base`; benchmark runs found it materially faster and smaller than `small` on the T14 while still producing useful radio transcripts.

Optional offline maps can also be prepared manually:

```bash
./manage_maps.sh ensure
./manage_maps.sh add-country ES
./manage_maps.sh status
```

You can validate the environment without starting the server:

```bash
./start.sh --check
```

## AIS runtime notes

The AIS module tunes the HackRF directly, demodulates AIS in the native binary, validates frames, parses AIS messages in the backend and renders decoded vessels on the map in real time.

Offline basemaps are served from `public/tiles/osm`. By default, `./start.sh` ensures a managed PMTiles stack made of:

- one shared dark world layer sized by `--map-global-budget` or `--map-global-zoom`
- zero or more country overlays managed by `./manage_maps.sh`

The AIS map behavior is:

- if a global exact position is configured, AIS starts from that point
- otherwise it falls back to decoded AIS bounds when traffic exists
- if there is still no traffic, it falls back to the selected country overlay or the installed basemap bounds

## ADS-B runtime notes

The ADS-B module uses the same local-first dashboard model as AIS, but the decoder backend is `dump1090-fa` compiled locally and managed by `hackrf-webui`.

The runtime:

- claims the `HackRF` exclusively while ADS-B is active
- starts `dump1090-fa` with `HackRF` input at `1090 MHz`
- reads `receiver.json`, `aircraft.json` and `stats.json` from `.cache/adsb-runtime/json`
- normalizes those files into the app's own ADS-B snapshot and UI state
- reuses the same offline basemap pipeline as AIS

The ADS-B map behavior is:

- if a global exact position is configured, ADS-B starts from that point
- otherwise it falls back to live aircraft bounds when traffic exists
- if there is still no aircraft position, it falls back to receiver coordinates if configured
- if there is still no location hint, it falls back to the selected country overlay or the installed basemap bounds

Useful environment overrides for the ADS-B backend:

```bash
ADSB_SAMPLE_RATE=2400000 ./start.sh
ADSB_LNA_GAIN=32 ADSB_VGA_GAIN=50 ./start.sh
ADSB_ENABLE_AMP=1 ./start.sh
ADSB_ENABLE_ANTENNA_POWER=1 ./start.sh
ADSB_RECEIVER_LAT=40.4168 ADSB_RECEIVER_LON=-3.7038 ./start.sh
```

If you prefer to build only the ADS-B backend manually:

```bash
node ./scripts/install-dump1090-fa.mjs
```

## Cleaning generated artifacts

To remove local generated artifacts and leave the repo close to a fresh clone:

```bash
./clean.sh
./clean.sh --dry-run
```

`./clean.sh` asks for confirmation by default. Use `./clean.sh --yes` in non-interactive environments.
