const byId = id => document.getElementById(id);
const status = byId('status');
const controls = byId('controls');
const progress = byId('progress');
const play = byId('play');
const advance = byId('advance');
const rate = byId('rate');
const muteNow = byId('mute-now');
const captions = byId('captions');
const feedback = byId('feedback');
const switches = { continuous: byId('continuous'), resume: byId('resume'), mute: byId('mute'),
  autoNext: byId('auto-next'), skipQuiz: byId('skip-quiz') };

let tabId;
let busy = false;
let playAction = 'play';
let playTarget;
let selectedMedia;
const mediaSelect = byId('media-select');
let polling, writes, backoff = 0;
const header = status.closest('header');
const retry = header.querySelector('button');
const stateLabel = header.querySelector('.state-label');
const panels = document.querySelectorAll('details');
function write(change) {
  if (writes) writes.push(change);
  else change();
}
const set = (node, key, value) => { if (node[key] !== value) write(() => { node[key] = value; }); };
const setText = (node, text) => set(node, 'textContent', text);
function setAttr(node, key, value) {
  if (node.getAttribute(key) !== value) write(() => node.setAttribute(key, value));
}

function formatTime(seconds) {
  const total = Math.floor(seconds || 0);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

async function send(type, options = {}) {
  const response = chrome.runtime.sendMessage({ type, tabId, target: selectedMedia, ...options }).catch(error => {
    const missing = /receiving end|no frame|no tab/i.test(error.message);
    return { ok: false, code: missing ? 'no-frame' : 'error', detection: missing ? 'disconnected' : 'error' };
  });
  if (type !== 'status') return response;
  let timeout;
  try {
    return await Promise.race([response, new Promise(resolve => {
      timeout = setTimeout(() => resolve({ ok: false, detection: 'timeout' }), 4200);
    })]);
  } finally { clearTimeout(timeout); }
}

async function refresh() {
  if (busy || polling) return;
  polling = send('status').then(async state => {
    if (busy) return;
    const changes = writes = [];
    try { render(state || {}); } finally { writes = null; }
    for (let i = 0; i < changes.length && !busy; i += 10) {
      await new Promise(requestAnimationFrame);
      if (!busy) changes.slice(i, i + 10).forEach(change => change());
    }
  });
  try { await polling; } finally { polling = null; }
}

function render({ detection, ok, video, media = [], count, course, site, endedCount, next, config, automation, taskPoints = [] }) {
  const error = ok === false || ['disconnected', 'timeout', 'error'].includes(detection) || video?.error;
  const mode = error ? 'error' : detection === 'loading' ? 'loading' : count || taskPoints.length ? 'ready' : 'empty';
  backoff = !course || error ? Date.now() + 2300 : 0;
  setAttr(header, 'data-state', mode);
  setText(stateLabel, stateLabel.dataset[mode]);
  set(retry, 'hidden', mode === 'ready');
  for (const panel of panels) set(panel, 'hidden', !site);
  set(progress.parentElement, 'hidden', !video);
  const label = mode === 'error' ? status.dataset[detection] || status.dataset.error :
    status.dataset[course ? mode : site ? 'study' : 'outside'];
  const description = error ? label : count ? `本节媒体已播完 ${endedCount} / ${count} 项` :
    taskPoints.length ? '本节是文档任务点。' : automation && !course ? automation : label;
  if (status.textContent !== description) {
    write(() => header.toggleAttribute('data-changed'));
    setText(status, description);
  }
  if (!course) return set(controls, 'hidden', true);
  set(byId('media-picker'), 'hidden', media.length < 2);
  if (!media.some(item => item.target === selectedMedia)) selectedMedia = undefined;
  const signature = JSON.stringify(media);
  if (mediaSelect.dataset.media !== signature) {
    setAttr(mediaSelect, 'data-media', signature);
    write(() => mediaSelect.replaceChildren(...media.map((item, index) =>
      new Option(`${item.kind === 'audio' ? '音频' : '视频'} ${index + 1}${item.completed ? '（任务已完成）' : item.ended ? '（已播完）' : ''}`, item.target))));
  }
  write(() => { if (video?.target) mediaSelect.value = video.target; });
  const unfinished = taskPoints.filter(task => !task.completed).length;
  set(byId('pdf-tasks'), 'hidden', !taskPoints.length);
  setText(byId('pdf-summary'), unfinished ? `本节另有 ${unfinished} 个 PDF 任务点未完成` : '本节的 PDF 任务点已完成');
  const pdfLinks = byId('pdf-links');
  const addresses = JSON.stringify(taskPoints.map(task => [task.taskId, task.url, task.reader]));
  if (pdfLinks.dataset.addresses !== addresses) {
    setAttr(pdfLinks, 'data-addresses', addresses);
    write(() => pdfLinks.replaceChildren(...taskPoints.map(({ url, reader, progress: reading }, index) => {
      const item = document.createElement('li');
      const link = document.createElement('a');
      if (URL.canParse(url)) {
        const address = new URL(url);
        if (address.protocol === 'https:' && !address.username && !address.password) {
          Object.assign(link, { href: url, target: '_blank', rel: 'noopener noreferrer', textContent: `打开 PDF ${index + 1}` });
          item.append(link);
        }
      }
      const info = document.createElement('p');
      item.append(info);
      if (reader) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = reading?.running ? '暂停自动阅读' : '开始自动阅读';
        button.dataset.running = String(Boolean(reading?.running));
        button.disabled = !reading;
        button.addEventListener('click', () => act('pdfRead', { reader, enabled: button.dataset.running !== 'true' }));
        item.append(button);
      }
      return item;
    })));
  }
  write(() => taskPoints.forEach(({ progress: reading }, index) => {
    const row = pdfLinks.children[index];
    const info = row?.querySelector('p');
    if (!info) return;
    const parts = reading ? [
      reading.page && (reading.total ? `第 ${reading.page} / ${reading.total} 页` : `第 ${reading.page} 页`),
      reading.percent != null && `滚动 ${reading.percent}%`,
      reading.message || (reading.running ? '自动阅读中' : '')
    ].filter(Boolean) : ['此阅读器暂不可自动控制。'];
    setText(info, parts.join(' · ') || '可开始自动阅读。');
    const button = row.querySelector('button');
    if (button) {
      set(button, 'disabled', !reading);
      setText(button, reading?.running ? '暂停自动阅读' : '开始自动阅读');
      setAttr(button, 'data-running', String(Boolean(reading?.running)));
    }
  }));
  playAction = video && !video.paused && !video.ended ? 'pause' : 'play';
  playTarget = video?.target;
  setText(play, playAction === 'pause' ? '暂停' : '播放');
  set(play, 'disabled', !video || video.ended || Boolean(video.error));
  set(advance, 'disabled', !next);
  set(controls, 'hidden', false);
  for (const [key, input] of Object.entries(switches)) set(input, 'checked', config[key]);
  set(muteNow, 'disabled', !video);
  setText(muteNow, video?.muted ? '取消静音' : '静音');
  set(captions, 'disabled', !video?.captions);
  setText(captions, video?.captionsOn ? '关闭字幕' : '开启字幕');
  set(rate, 'value', String(config.rate));
  setText(byId('actual-rate'), video ? `当前 ${video.rate}×` : '');
  const duration = video?.duration || 0, position = Math.min(duration, Math.floor(video?.time || 0));
  setAttr(progress, 'aria-valuemax', String(Math.ceil(duration) || 1));
  setAttr(progress, 'aria-valuenow', String(position));
  setAttr(progress, 'style', `--fraction:${duration ? position / duration : 0}`);
  setText(byId('time'), video ? `${formatTime(video.time)} / ${duration ? formatTime(duration) : '—'}` : '—');
  const mediaInfo = byId('media-info');
  const mediaState = video?.error ? 'error' : video?.ended ? 'ended' :
    !video?.ready ? 'loading' : video?.buffering ? 'buffering' : video?.paused ? 'paused' : 'playing';
  const remaining = video?.duration && !video.ended ?
    ` · 预计剩余 ${formatTime(Math.max(0, video.duration - video.time) / (video.rate || 1))}` : '';
  setText(mediaInfo, video ? `${video.kind === 'audio' ? '音频' : '视频'} · ${mediaInfo.dataset[mediaState]}${remaining}` : '');
  const notice = automation === feedback.textContent ? '' : automation || '';
  setText(byId('automation'), notice);
  set(byId('automation'), 'hidden', !notice);
}

async function act(type, options) {
  if (busy) return;
  busy = true;
  set(controls, 'disabled', true);
  setText(feedback, '');
  const result = await send(type, options);
  setText(feedback, result?.message || (result?.ok ? '' : feedback.dataset.fallback));
  await polling;
  busy = false;
  set(controls, 'disabled', false);
  await refresh();
}

play.addEventListener('click', () => act(playAction, { target: playTarget }));
mediaSelect.onchange = () => { selectedMedia = mediaSelect.value; void refresh(); };
for (const [key, input] of Object.entries(switches)) {
  input.addEventListener('change', () => act(key, { enabled: input.checked }));
}
for (const [key, button] of Object.entries({ advance, muteNow, captions })) {
  button.addEventListener('click', () => act(key));
}
rate.addEventListener('change', () => act('rate', { rate: Number(rate.value) }));
retry.addEventListener('click', () => refresh());

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  tabId = tab?.id;
  await refresh();
  setInterval(() => { if (!document.hidden && Date.now() >= backoff) void refresh(); }, 2000);
}

init();
