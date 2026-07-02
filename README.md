# Download Scheduler (Chrome Extension)

Queue your Chrome downloads and schedule paused downloads to resume later — after a delay ("resume in 30 min") or at a specific time ("resume at 2:00 AM").

## Features

- **Download queue** — with the Queue toggle ON, new downloads are paused automatically and only N run at a time (Parallel: 1–3). When one finishes, the next in line starts. Reorder queued items with ▲/▼.
- **Schedule resume** — pause any download and schedule it: preset delays (15 min / 30 min / 1 h / 2 h), custom minutes, or a clock time (rolls to tomorrow if the time already passed today).
- **Resilient** — queue and schedules survive browser/service-worker restarts (stored in `chrome.storage.local`, timed with `chrome.alarms`). If a server doesn't support resuming, the download is restarted from its URL instead.

## Install

1. Open `chrome://extensions`
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select this folder

## Usage

Click the toolbar icon to open the popup:

- **Downloading** — running downloads: Pause / Schedule / Cancel
- **Scheduled** — shows the resume time: Resume now / Unschedule / Cancel
- **Queued** — waiting for a free slot: reorder, Resume now, Schedule, Cancel
- **Paused** — manually paused or resumable interrupted downloads: Resume / Schedule / Cancel

## Files

- `manifest.json` — MV3 manifest (permissions: downloads, storage, alarms, notifications)
- `background.js` — service worker: queue engine, scheduler, message API
- `popup/` — popup UI
- `icons/` — toolbar/store icons
