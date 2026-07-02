// Download Scheduler — MV3 background service worker.
// All state lives in chrome.storage.local because the service worker is ephemeral.
// Storage schema:
//   settings:  { queueEnabled: boolean, maxConcurrent: number }
//   queue:     [downloadId, ...]            downloads waiting for a free slot, in order
//   schedules: { [downloadId]: { resumeAt, url, filename } }

const DEFAULT_SETTINGS = { queueEnabled: true, maxConcurrent: 1 };

// URLs we are restarting ourselves — their onCreated event must bypass the queue engine.
// In-memory is safe: the restart and its onCreated happen in the same SW lifetime.
const restartingUrls = new Set();

// ---------------------------------------------------------------------------
// State access, serialized so concurrent events don't clobber each other's
// read-modify-write cycles on chrome.storage.local.
// ---------------------------------------------------------------------------
let stateChain = Promise.resolve();

function withState(fn) {
  const run = stateChain.then(async () => {
    const data = await chrome.storage.local.get({
      settings: DEFAULT_SETTINGS,
      queue: [],
      schedules: {},
    });
    const state = {
      settings: { ...DEFAULT_SETTINGS, ...data.settings },
      queue: data.queue,
      schedules: data.schedules,
    };
    const result = await fn(state);
    await chrome.storage.local.set({
      settings: state.settings,
      queue: state.queue,
      schedules: state.schedules,
    });
    return result;
  });
  stateChain = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alarmName = (id) => 'resume-' + id;

async function getDownload(id) {
  const results = await chrome.downloads.search({ id: Number(id) });
  return results[0] || null;
}

async function countRunning(excludeId) {
  const inProgress = await chrome.downloads.search({ state: 'in_progress' });
  return inProgress.filter((d) => !d.paused && d.id !== excludeId).length;
}

function notify(title, message) {
  try {
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title,
      message,
    });
  } catch (e) {
    // notifications are best-effort
  }
}

function displayName(d) {
  const path = d && d.filename;
  if (path) {
    const name = path.split(/[\\/]/).pop();
    if (name) return name;
  }
  return (d && (d.finalUrl || d.url)) || 'download';
}

// Resume a download, falling back to restarting it from its URL when Chrome
// can't resume (server without range support, expired item, etc.).
// Returns true if the download is running again.
async function startDownloadItem(d, state) {
  try {
    if (d.state === 'in_progress' && d.paused) {
      await chrome.downloads.resume(d.id);
      return true;
    }
    if (d.state === 'in_progress' && !d.paused) {
      return true; // already running
    }
    if (d.state === 'interrupted' && d.canResume) {
      await chrome.downloads.resume(d.id);
      return true;
    }
  } catch (e) {
    // fall through to restart
  }
  const sched = state.schedules[d.id];
  const url = d.finalUrl || d.url || (sched && sched.url);
  if (!url || !/^https?:/i.test(url)) return false;
  restartingUrls.add(url);
  try {
    await chrome.downloads.erase({ id: d.id });
    await chrome.downloads.download({ url });
    return true;
  } catch (e) {
    restartingUrls.delete(url);
    return false;
  }
}

// Fill free download slots from the front of the queue. Must run inside withState.
async function promoteNext(state) {
  if (!state.settings.queueEnabled) return;
  let running = await countRunning();
  while (running < state.settings.maxConcurrent && state.queue.length > 0) {
    const id = state.queue.shift();
    if (state.schedules[id]) continue; // scheduled items wait for their alarm
    const d = await getDownload(id);
    if (!d || d.state === 'complete') continue;
    const started = await startDownloadItem(d, state);
    if (started) running++;
  }
}

// ---------------------------------------------------------------------------
// Queue engine
// ---------------------------------------------------------------------------
chrome.downloads.onCreated.addListener((item) => {
  if (restartingUrls.has(item.url)) {
    restartingUrls.delete(item.url);
    return;
  }
  withState(async (state) => {
    if (!state.settings.queueEnabled) return;
    const running = await countRunning(item.id);
    if (running < state.settings.maxConcurrent) return;

    // A just-created download may not be pausable for a moment — retry once.
    try {
      await chrome.downloads.pause(item.id);
    } catch (e) {
      await sleep(250);
      await chrome.downloads.pause(item.id).catch(() => {});
    }
    const d = await getDownload(item.id);
    if (d && d.state === 'in_progress' && d.paused && !state.queue.includes(item.id)) {
      state.queue.push(item.id);
    }
  });
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!delta.state) return;
  const newState = delta.state.current;
  if (newState !== 'complete' && newState !== 'interrupted') return;
  withState(async (state) => {
    state.queue = state.queue.filter((id) => id !== delta.id);
    if (newState === 'complete' && state.schedules[delta.id]) {
      delete state.schedules[delta.id];
      await chrome.alarms.clear(alarmName(delta.id));
    }
    // A finished or failed download frees a slot — start the next queued one.
    await promoteNext(state);
  });
});

// ---------------------------------------------------------------------------
// Scheduler
// ---------------------------------------------------------------------------
chrome.alarms.onAlarm.addListener((alarm) => {
  if (!alarm.name.startsWith('resume-')) return;
  const id = Number(alarm.name.slice('resume-'.length));
  withState(async (state) => {
    const sched = state.schedules[id];
    delete state.schedules[id];
    if (!sched) return;

    const d = await getDownload(id);
    let started = false;
    let name = sched.filename ? sched.filename.split(/[\\/]/).pop() : '';
    if (d) {
      name = displayName(d);
      started = await startDownloadItem(d, state);
    } else if (sched.url && /^https?:/i.test(sched.url)) {
      restartingUrls.add(sched.url);
      try {
        await chrome.downloads.download({ url: sched.url });
        started = true;
      } catch (e) {
        restartingUrls.delete(sched.url);
      }
    }
    if (started) {
      notify('Download resumed', name || 'Scheduled download resumed.');
    } else {
      notify('Could not resume download', name || 'The scheduled download could not be resumed.');
    }
  });
});

// ---------------------------------------------------------------------------
// Popup message API
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg)
    .then((result) => sendResponse(result === undefined ? { ok: true } : result))
    .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
  return true; // keep the channel open for the async response
});

async function handleMessage(msg) {
  switch (msg.action) {
    case 'getState':
      return withState(async (state) => {
        const downloads = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 25 });
        return {
          settings: state.settings,
          queue: state.queue,
          schedules: state.schedules,
          downloads,
        };
      });

    case 'pause':
      return withState(async (state) => {
        await chrome.downloads.pause(msg.id).catch(() => {});
        state.queue = state.queue.filter((id) => id !== msg.id);
        await promoteNext(state); // pausing freed a slot
      });

    case 'resumeNow':
      return withState(async (state) => {
        state.queue = state.queue.filter((id) => id !== msg.id);
        if (state.schedules[msg.id]) {
          delete state.schedules[msg.id];
          await chrome.alarms.clear(alarmName(msg.id));
        }
        const d = await getDownload(msg.id);
        if (d) await startDownloadItem(d, state);
      });

    case 'schedule':
      return withState(async (state) => {
        const d = await getDownload(msg.id);
        if (!d) throw new Error('Download not found');
        if (d.state === 'in_progress' && !d.paused) {
          await chrome.downloads.pause(msg.id).catch(() => {});
        }
        state.queue = state.queue.filter((id) => id !== msg.id);
        state.schedules[msg.id] = {
          resumeAt: msg.resumeAt,
          url: d.finalUrl || d.url,
          filename: d.filename,
        };
        await chrome.alarms.create(alarmName(msg.id), { when: msg.resumeAt });
        await promoteNext(state); // pausing may have freed a slot
      });

    case 'cancelSchedule':
      return withState(async (state) => {
        delete state.schedules[msg.id];
        await chrome.alarms.clear(alarmName(msg.id));
      });

    case 'cancelDownload':
      return withState(async (state) => {
        state.queue = state.queue.filter((id) => id !== msg.id);
        if (state.schedules[msg.id]) {
          delete state.schedules[msg.id];
          await chrome.alarms.clear(alarmName(msg.id));
        }
        await chrome.downloads.cancel(msg.id).catch(() => {});
        await chrome.downloads.erase({ id: msg.id }).catch(() => {});
        await promoteNext(state);
      });

    case 'dequeue':
      return withState(async (state) => {
        state.queue = state.queue.filter((id) => id !== msg.id);
      });

    case 'moveUp':
      return withState(async (state) => {
        const i = state.queue.indexOf(msg.id);
        if (i > 0) {
          [state.queue[i - 1], state.queue[i]] = [state.queue[i], state.queue[i - 1]];
        }
      });

    case 'moveDown':
      return withState(async (state) => {
        const i = state.queue.indexOf(msg.id);
        if (i !== -1 && i < state.queue.length - 1) {
          [state.queue[i], state.queue[i + 1]] = [state.queue[i + 1], state.queue[i]];
        }
      });

    case 'setQueueEnabled':
      return withState(async (state) => {
        state.settings.queueEnabled = Boolean(msg.enabled);
        if (state.settings.queueEnabled) await promoteNext(state);
      });

    case 'setMaxConcurrent':
      return withState(async (state) => {
        const n = Number(msg.value);
        if (n >= 1 && n <= 5) state.settings.maxConcurrent = n;
        await promoteNext(state);
      });

    default:
      throw new Error('Unknown action: ' + msg.action);
  }
}

// ---------------------------------------------------------------------------
// Reconciliation — drop stale queue/schedule entries after the SW (or browser)
// was asleep, and make sure every schedule still has an alarm.
// ---------------------------------------------------------------------------
function reconcile() {
  return withState(async (state) => {
    const all = await chrome.downloads.search({});
    const byId = new Map(all.map((d) => [d.id, d]));

    state.queue = state.queue.filter((id) => {
      const d = byId.get(id);
      return d && d.state !== 'complete';
    });

    for (const key of Object.keys(state.schedules)) {
      const id = Number(key);
      const d = byId.get(id);
      const sched = state.schedules[key];
      // Keep url-only schedules (download item may have been erased) — the
      // alarm can still restart them from the stored URL.
      if (d && d.state === 'complete') {
        delete state.schedules[key];
        await chrome.alarms.clear(alarmName(id));
        continue;
      }
      const alarm = await chrome.alarms.get(alarmName(id));
      if (!alarm) {
        const when = Math.max(sched.resumeAt, Date.now() + 2000);
        await chrome.alarms.create(alarmName(id), { when });
      }
    }

    await promoteNext(state);
  });
}

chrome.runtime.onInstalled.addListener(() => {
  reconcile();
});
chrome.runtime.onStartup.addListener(() => {
  reconcile();
});
