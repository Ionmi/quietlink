# Changelog

## Unreleased
- The panel says when the background service has stopped and offers to restart it, instead of asking for a permission that is already installed.

## 0.1.11 — 2026-12-30
- Fix 0.1.10 leaving the background helper stopped after an update, which made the panel ask for a permission that was already installed. The app now retries until macOS accepts the new helper, and starts it at launch if it isn't loaded.

## 0.1.10 — 2026-12-30
- Restart the background helper after an update. Until now the previous version's helper kept running until the next login, so the 0.1.9 memory fix only applied after logging out or restarting the Mac.

## 0.1.9 — 2026-12-30
- Fix a memory leak in the background helper: it kept about 4.6 KB per request from the app and could reach several GB after a week. A smaller leak of the same kind in the sensor process is fixed too.

## 0.1.8 — 2026-12-19
- Optional automatic Wi-Fi reconnect on 5 GHz at a router previously seen on 6 GHz. Choose alerts, outside sessions or always in Monitor. Cancel from the menu bar during the 30-second countdown.
- Count a router interruption once as old samples expire. Record the band, channel and external probe results for later review.
- Reconnect waits for a new Wi-Fi reading before reporting the resulting band.

## 0.1.7 — 2026-10-21
- The `quietlink` CLI reaches every action the app's windows use, through the same API: event history, sessions, per-second probe stats, diagnostics export, reading and changing settings, Wi-Fi reconnect, privilege, updates. `quietlink call <method> [json args…]` covers the rest; `--json` gives raw output.
- The CLI no longer waits 3 s before exiting.

## 0.1.6 — 2026-09-24
- Updates no longer show Electrobun's installer window: the updater unpacks the self-extracting bundle itself, so Quietlink relaunches directly. The local signature is now applied to the app that actually runs.

## 0.1.5 — 2026-09-24
- Fix: during a fullscreen game macOS App Nap could delay lease renewals, so the warden briefly turned AirDrop back on (4 times in one real match), causing latency spikes. App Nap is now disabled for the app and helper.
- Stalls of the app's 1-second loop are recorded and shown, to diagnose this kind of problem.

## 0.1.4 — 2026-09-24
- Router probes work with macOS Local Network privacy: the helper is its own app bundle with a usage description, builds and installed updates are signed with a local self-signed identity so permissions survive updates, and a `/sbin/ping` fallback kicks in if access is still refused.
- The panel explains when macOS blocks access to the router and opens the right setting.

## 0.1.3 — 2026-09-24
- First update delivered by the in-app installer.

## 0.1.2 — 2026-09-24
- Updates install themselves: Install and restart downloads the release, checks its SHA-256 and bundle, swaps it in (old version to the Trash) and relaunches. Also `quietlink update`.

## 0.1.1 — 2026-09-24
- First release built and published automatically by the Release workflow.
- In-app update notice (Settings → About, and the menu-bar panel).

## 0.1.0 — 2026-09-24
- First public version: quiet mode for games and calls, warden with crash recovery, network monitor, Wi-Fi inspector, Quiet test, menu-bar ping and traffic.
