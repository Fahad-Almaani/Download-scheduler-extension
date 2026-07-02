const $ = (sel) => document.querySelector(sel);

let openScheduleFor = null; // download id whose schedule panel is open

function send(action, extra = {}) {
  return chrome.runtime.sendMessage({ action, ...extra });
}

async function act(action, extra) {
  openScheduleFor = null;
  await send(action, extra);
  await refresh();
}

async function refresh() {
  // Don't redraw while the user is filling in a schedule panel.
  if (openScheduleFor !== null) return;
  const state = await send('getState');
  if (!state || state.error) return;
  render(state);
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
function basename(d) {
  if (d.filename) {
    const name = d.filename.split(/[\\/]/).pop();
    if (name) return name;
  }
  try {
    const name = new URL(d.finalUrl || d.url).pathname.split('/').pop();
    if (name) return decodeURIComponent(name);
  } catch (e) { /* ignore */ }
  return d.url || 'download';
}

function fmtBytes(n) {
  if (!n || n <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return (n / 1024 ** i).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

function fmtWhen(ts) {
  const date = new Date(ts);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (sameDay) return time;
  const tomorrow = new Date(now.getTime() + 86400000);
  if (date.toDateString() === tomorrow.toDateString()) return 'tomorrow ' + time;
  return date.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, onClick) {
  const b = el('button', className, label);
  b.addEventListener('click', onClick);
  return b;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function render(state) {
  $('#queue-toggle').checked = state.settings.queueEnabled;
  $('#max-concurrent').value = String(state.settings.maxConcurrent);

  const scheduledIds = new Set(Object.keys(state.schedules).map(Number));
  const queuedIds = new Set(state.queue);
  const byId = new Map(state.downloads.map((d) => [d.id, d]));

  const active = state.downloads.filter(
    (d) => d.state === 'in_progress' && !d.paused && !scheduledIds.has(d.id)
  );
  const scheduled = state.downloads.filter((d) => scheduledIds.has(d.id));
  const queued = state.queue.map((id) => byId.get(id)).filter(Boolean);
  const paused = state.downloads.filter((d) => {
    if (scheduledIds.has(d.id) || queuedIds.has(d.id)) return false;
    if (d.state === 'in_progress' && d.paused) return true;
    // resumable network failures show up here; user-canceled ones don't
    if (d.state === 'interrupted' && d.canResume) return true;
    return false;
  });

  fillList('active', active, (d) => makeItem(d, 'active', state));
  fillList('scheduled', scheduled, (d) => makeItem(d, 'scheduled', state));
  fillList('queued', queued, (d, i) => makeItem(d, 'queued', state, i, queued.length));
  fillList('paused', paused, (d) => makeItem(d, 'paused', state));

  $('#empty').hidden = active.length + scheduled.length + queued.length + paused.length > 0;
}

function fillList(kind, items, makeFn) {
  const section = $('#section-' + kind);
  const list = $('#list-' + kind);
  section.hidden = items.length === 0;
  $('#count-' + kind).textContent = items.length ? '(' + items.length + ')' : '';
  list.replaceChildren(...items.map((d, i) => makeFn(d, i)));
}

function makeItem(d, kind, state, index, total) {
  const li = el('li', 'item');
  li.appendChild(el('div', 'name', basename(d)));

  const meta = el('div', 'meta');
  if (kind === 'scheduled') {
    const sched = state.schedules[d.id];
    meta.appendChild(el('span', 'sched-time', 'Resumes ' + fmtWhen(sched.resumeAt)));
    meta.appendChild(document.createTextNode(' · ' + progressText(d)));
  } else if (kind === 'queued') {
    meta.textContent = '#' + (index + 1) + ' in queue · ' + progressText(d);
  } else {
    meta.textContent = progressText(d);
  }
  li.appendChild(meta);

  if (kind === 'active') {
    const progress = el('div', 'progress');
    const bar = el('div', 'bar');
    if (d.totalBytes > 0) {
      bar.style.width = Math.min(100, (d.bytesReceived / d.totalBytes) * 100) + '%';
    } else {
      bar.classList.add('indeterminate');
    }
    progress.appendChild(bar);
    li.appendChild(progress);
  }

  const actions = el('div', 'actions');
  if (kind === 'active') {
    actions.appendChild(button('Pause', '', () => act('pause', { id: d.id })));
    actions.appendChild(button('Schedule…', '', () => toggleSchedulePanel(li, d)));
    actions.appendChild(button('Cancel', 'danger', () => act('cancelDownload', { id: d.id })));
  } else if (kind === 'scheduled') {
    actions.appendChild(button('Resume now', 'primary', () => act('resumeNow', { id: d.id })));
    actions.appendChild(button('Unschedule', '', () => act('cancelSchedule', { id: d.id })));
    actions.appendChild(button('Cancel', 'danger', () => act('cancelDownload', { id: d.id })));
  } else if (kind === 'queued') {
    actions.appendChild(button('▲', 'icon', () => act('moveUp', { id: d.id })));
    actions.appendChild(button('▼', 'icon', () => act('moveDown', { id: d.id })));
    actions.appendChild(button('Resume now', 'primary', () => act('resumeNow', { id: d.id })));
    actions.appendChild(button('Schedule…', '', () => toggleSchedulePanel(li, d)));
    actions.appendChild(button('Cancel', 'danger', () => act('cancelDownload', { id: d.id })));
    void index; void total;
  } else if (kind === 'paused') {
    const resumeLabel = d.state === 'interrupted' && !d.canResume ? 'Restart' : 'Resume';
    actions.appendChild(button(resumeLabel, 'primary', () => act('resumeNow', { id: d.id })));
    actions.appendChild(button('Schedule…', '', () => toggleSchedulePanel(li, d)));
    actions.appendChild(button('Cancel', 'danger', () => act('cancelDownload', { id: d.id })));
  }
  li.appendChild(actions);

  if (openScheduleFor === d.id) {
    li.appendChild(makeSchedulePanel(d));
  }
  return li;
}

function progressText(d) {
  const received = fmtBytes(d.bytesReceived);
  if (d.totalBytes > 0) {
    const pct = Math.floor((d.bytesReceived / d.totalBytes) * 100);
    return received + ' / ' + fmtBytes(d.totalBytes) + ' (' + pct + '%)';
  }
  return received + ' downloaded';
}

// ---------------------------------------------------------------------------
// Schedule panel
// ---------------------------------------------------------------------------
function toggleSchedulePanel(li, d) {
  const existing = li.querySelector('.sched-panel');
  if (existing) {
    existing.remove();
    openScheduleFor = null;
    refresh();
    return;
  }
  document.querySelectorAll('.sched-panel').forEach((p) => p.remove());
  openScheduleFor = d.id;
  li.appendChild(makeSchedulePanel(d));
}

function makeSchedulePanel(d) {
  const panel = el('div', 'sched-panel');

  const schedule = (resumeAt) => act('schedule', { id: d.id, resumeAt });

  const rowDelay = el('div', 'row');
  rowDelay.appendChild(el('span', 'lbl', 'Resume in'));
  for (const [label, minutes] of [['15 min', 15], ['30 min', 30], ['1 h', 60], ['2 h', 120]]) {
    rowDelay.appendChild(button(label, 'chip', () => schedule(Date.now() + minutes * 60000)));
  }
  panel.appendChild(rowDelay);

  const rowCustom = el('div', 'row');
  rowCustom.appendChild(el('span', 'lbl', 'Custom'));
  const minInput = el('input');
  minInput.type = 'number';
  minInput.min = '1';
  minInput.max = '10080';
  minInput.placeholder = 'min';
  rowCustom.appendChild(minInput);
  rowCustom.appendChild(button('Set', 'primary', () => {
    const m = Number(minInput.value);
    if (m >= 1) schedule(Date.now() + m * 60000);
  }));
  panel.appendChild(rowCustom);

  const rowTime = el('div', 'row');
  rowTime.appendChild(el('span', 'lbl', 'At time'));
  const timeInput = el('input');
  timeInput.type = 'time';
  rowTime.appendChild(timeInput);
  rowTime.appendChild(button('Set', 'primary', () => {
    if (!timeInput.value) return;
    const [h, m] = timeInput.value.split(':').map(Number);
    const when = new Date();
    when.setHours(h, m, 0, 0);
    if (when.getTime() <= Date.now()) when.setDate(when.getDate() + 1); // next occurrence
    schedule(when.getTime());
  }));
  panel.appendChild(rowTime);

  return panel;
}

// ---------------------------------------------------------------------------
// Header controls + polling
// ---------------------------------------------------------------------------
$('#queue-toggle').addEventListener('change', (e) => {
  send('setQueueEnabled', { enabled: e.target.checked });
});
$('#max-concurrent').addEventListener('change', (e) => {
  send('setMaxConcurrent', { value: Number(e.target.value) });
});

refresh();
setInterval(refresh, 1000);
