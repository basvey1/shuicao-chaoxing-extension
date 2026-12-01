importScripts('quiz/worker.js');
importScripts('practice-store.js');
importScripts('course-overview.js');
const tabQueue = new Map();
const pendingChapter = new Map();
const automation = new Map();
const manualPauses = new Map();
const errors = [];
const settingsKey = tabId => `playback:${tabId}`;
const taskKey = tabId => `task:${tabId}`;
const coursePath = /^\/(?:(?:mooc-ans|mooc2-ans)\/)?(?:mycourse\/studentstudy|knowledge\/cards)\/?$/i;
const playerPath = /^\/ananas\/modules\/(?:video|audio)\/index\.html$/i;
const pdfPath = /^\/ananas\/modules\/pdf\/index\.html$/i;
const cardsPath = /\/knowledge\/cards\/?$/i;
const siteUrl = /^https:\/\/(?:[^/]+\.)?chaoxing\.com\//i;
const noNext = '找不到可用的下一节。';
const pathMatches = (frame, pattern) => siteUrl.test(frame.url) && pattern.test(new URL(frame.url).pathname);

async function settings(tabId) {
  const key = settingsKey(tabId);
  return { continuous: false, resume: false, autoNext: true, skipQuiz: false, mute: false, rate: 1,
    ...(await chrome.storage.session.get(key))[key] };
}

const settingsWrites = new Map();
const automaticPlays = new Map();
const automaticAdvances = new Map();
function cancelAutomaticPlays(tabId, feature) {
  for (const [id, operation] of automaticPlays) {
    if (operation.tabId !== tabId || (feature && operation.feature !== feature)) continue;
    automaticPlays.delete(id);
    void send(tabId, operation.video.frame, { type: 'cancelPlay', id: operation.video.id, operationId: id });
  }
}
function updateSettings(tabId, patch) {
  const next = (settingsWrites.get(tabId) || Promise.resolve()).catch(() => {}).then(async () => {
    const updated = { ...await settings(tabId), ...patch };
    await chrome.storage.session.set({ [settingsKey(tabId)]: updated });
    return updated;
  });
  settingsWrites.set(tabId, next);
  const clear = () => { if (settingsWrites.get(tabId) === next) settingsWrites.delete(tabId); };
  next.then(clear, clear);
  return next;
}

async function exchange(tabId, frame, message) {
  if (!frame.documentId) return { ok: false, code: 'no-frame' };
  let timer;
  try {
    return await Promise.race([
      chrome.tabs.sendMessage(tabId, { ...message, documentId: frame.documentId,
        ...(message.type === 'play' || message.type === 'advance' ? { expiresAt: Date.now() + 1200 } : {})
      }, { documentId: frame.documentId }),
      new Promise(resolve => {
        timer = setTimeout(() => resolve({ ok: false, code: 'timeout' }), message.type === 'play' ? 7000 : 1500);
      })
    ]);
  } catch (error) {
    return { ok: false, code: /receiving end|no frame|no tab|no document/i.test(error.message) ? 'no-frame' : 'error' };
  } finally { clearTimeout(timer); }
}

async function send(tabId, frame, message) {
  const result = await exchange(tabId, frame, message);
  return result?.code ? null : result;
}

function frameMessage(code) {
  return {
    'no-frame': '未连上播放器框架，请刷新课程页面。',
    timeout: '播放器无响应，请重试。',
    error: '页面拒绝响应，请重试。'
  }[code];
}

function recordError(tabId, type, reason) {
  const last = errors.at(-1);
  if (last?.tabId === tabId && last.type === type && last.reason === reason) return;
  errors.push({ tabId, time: Date.now(), type, reason });
  if (errors.length > 20) errors.shift();
}

async function siteFrames(tabId) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId }) || [];
  if (!frames.some(frame => frame.frameId === 0 && siteUrl.test(frame.url))) return [];
  const allowed = new Set(frames.filter(frame => siteUrl.test(frame.url)).map(frame => frame.frameId));
  let added;
  do {
    added = false;
    for (const frame of frames) {
      if (!allowed.has(frame.frameId) && allowed.has(frame.parentFrameId) && /^about:(?:blank|srcdoc)$/.test(frame.url)) {
        allowed.add(frame.frameId);
        added = true;
      }
    }
  } while (added);
  return frames.filter(frame => allowed.has(frame.frameId));
}

async function inspect(tabId) {
  const frames = await siteFrames(tabId);
  const top = frames.find(frame => frame.frameId === 0);
  if (!top) return null;
  const playerFrames = frames.filter(frame => pathMatches(frame, playerPath));
  const documents = frames.filter(frame => pathMatches(frame, pdfPath));
  if (!pathMatches(top, coursePath) && !playerFrames.length && !documents.length) return null;
  const byFrame = new Map(frames.map(frame => [frame.frameId, frame]));
  function pdfOwner(frame) {
    for (let ancestor = frame; ancestor; ancestor = byFrame.get(ancestor.parentFrameId)) {
      if (ancestor.parentFrameId === ancestor.frameId) break;
      if (pathMatches(ancestor, pdfPath)) return ancestor.frameId;
    }
  }
  const results = await Promise.all(frames.sort((a, b) => a.frameId - b.frameId).map(async frame => {
    const owner = pdfOwner(frame);
    return { frame, owner, state: await exchange(tabId, frame, { type: 'inspect', pdfScope: owner !== undefined }) };
  }));
  const page = results[0].state;
  const statesByFrame = new Map(results.map(({ frame, state }) => [frame.frameId, state]));
  function embedFor(frame, kind) {
    const state = statesByFrame.get(frame.frameId);
    const embeds = statesByFrame.get(frame.parentFrameId)?.taskEmbeds || [];
    const position = state?.framePosition;
    const candidates = embeds.filter(item => item.kind === kind && item.url === frame.url);
    if (position >= 0) {
      return embeds.find(item => item.kind === kind && item.position === position);
    }
    if (candidates.length === 1 && frames.filter(item =>
      item.parentFrameId === frame.parentFrameId && item.url === frame.url).length === 1) return candidates[0];
  }
  const completedPlayers = new Set(playerFrames.filter(frame =>
    statesByFrame.get(frame.frameId)?.taskCompleted || embedFor(frame, 'media')?.completed).map(frame => frame.frameId));
  function completedMedia(frame) {
    for (let ancestor = frame; ancestor; ancestor = byFrame.get(ancestor.parentFrameId)) {
      if (completedPlayers.has(ancestor.frameId)) return true;
    }
    return false;
  }
  const mediaFrames = playerFrames.length ? results.filter(({ frame }) =>
    playerFrames.some(player => player.frameId === frame.frameId || player.frameId === frame.parentFrameId)
  ) : results;
  const candidates = mediaFrames.flatMap(({ frame, state }) =>
    (state?.videos || []).map(video => ({ ...video, frame, completed: completedMedia(frame) }))
  );
  const primary = candidates.filter(video => video.primary);
  const videos = [...new Map((!playerFrames.length && primary.length ? primary : candidates)
    .map(video => [mediaId(video), video])).values()];
  const states = results.map(({ state }) => state);
  const quizTasks = results.filter(({ state }) => state?.quizTask).map(({ frame }) => frame.documentId);
  const chapterMarker = JSON.stringify([page?.chapterMarker || '',
    ...frames.filter(frame => frame.frameId !== 0 && pathMatches(frame, cardsPath)).map(frame => frame.url)]);
  const required = results.filter(({ frame }) => frame.frameId === 0 ||
    (pathMatches(frame, playerPath) && !completedPlayers.has(frame.frameId)));
  const chapterFrames = results.filter(({ frame }) => frame.frameId === 0 || pathMatches(frame, cardsPath));
  const emptyChapter = pathMatches(top, coursePath) && chapterFrames.every(({ frame, state }) => state?.chapterContent &&
    state.chapterContent.cards <= chapterFrames.filter(item => item.frame.parentFrameId === frame.frameId).length) &&
    !playerFrames.length && !documents.length && !videos.length && !quizTasks.length &&
    !states.some(state => state?.pendingTask || state?.quiz || state?.blocked);
  const chapterContentId = JSON.stringify(chapterFrames.map(({ frame }) => frame.documentId));
  const quizNotReady = results.some(({ frame, state }) => state?.quizFrames?.some(embed => {
    const children = results.filter(child => child.frame.parentFrameId === frame.frameId && child.frame.url === embed.url);
    const match = children.find(child => child.state?.framePosition === embed.position);
    return !match?.state?.quizReady;
  })) || results.some(({ frame, state }) => pathMatches(frame, /\/(?:ananas\/modules\/work\/index\.html|work\/(?:doHomeWorkNew|dowork))\/?$/i) && !state?.quizReady);
  const unsafeToAdvance = quizNotReady || chapterFrames.some(({ state }) => !state?.chapterLoaded || state.unaccountedTask) ||
    required.some(({ state }) => !state || state.code);
  const missingFrames = required.filter(({ state }) => !state || state.code === 'no-frame').length;
  const waitingForPlayer = playerFrames.some(frame => !completedPlayers.has(frame.frameId) &&
    !videos.some(video => video.frame.frameId === frame.frameId || video.frame.parentFrameId === frame.frameId));
  const taskPoints = documents.map(frame => {
    const pdf = results.find(result => result.frame === frame)?.state?.pdf;
    const task = embedFor(frame, 'pdf');
    const depth = result => {
      let count = 0;
      for (let node = result.frame; node && node.frameId !== frame.frameId; node = byFrame.get(node.parentFrameId)) count++;
      return count;
    };
    const reader = results.filter(result => result.owner === frame.frameId && result.state?.pdfProgress)
      .sort((a, b) => depth(b) - depth(a))[0];
    return {
      url: pdf?.links[0]?.url || frame.url,
      taskId: frame.documentId,
      parentId: results.find(result => result.frame.frameId === frame.parentFrameId)?.frame.documentId,
      position: pdf?.position ?? task?.position,
      completed: pdf?.completed === true || task?.completed === true,
      reader: reader?.frame.documentId,
      progress: reader?.state.pdfProgress
    };
  });
  const allTasksCompleted = chapterFrames.every(({ state }) => state?.chapterLoaded && !state.pendingTask &&
    !state.unaccountedTask) && (playerFrames.length > 0 || taskPoints.length > 0) &&
    playerFrames.every(frame => completedPlayers.has(frame.frameId)) &&
    videos.every(video => video.completed) && taskPoints.every(item => item.completed) &&
    !states.some(state => state?.pendingTask || state?.quiz || state?.blocked) && !quizTasks.length;
  return { top, next: Boolean(page?.next), videos, results, chapterMarker, emptyChapter, allTasksCompleted, chapterContentId, unsafeToAdvance,
    timeout: required.some(({ state }) => state?.code === 'timeout'),
    rejected: required.some(({ state }) => state?.code === 'error'),
    missingFrames, disconnected: missingFrames > 0, waitingForPlayer, taskPoints,
    quiz: states.some(state => state?.quiz),
    quizTasks,
    blocked: states.some(state => state?.blocked),
    pendingTask: states.some(state => state?.pendingTask),
    pendingNonQuizTask: states.some(state => state?.pendingNonQuizTask),
    loading: videos.some(video => !video.completed && !video.ready) };
}

function current(videos) {
  return videos.find(video => !video.paused && !video.ended) || videos.find(video => !video.ended);
}

const nextMedia = videos => current(videos.filter(video => !video.completed));

function mediaId(video) {
  return `${video.frame.documentId}:${video.id}`;
}

function command(tabId, video, type, config) {
  return video && send(tabId, video.frame, { type, id: video.id, rate: config?.rate, mute: config?.mute });
}

function pdfCommand(tabId, reader, enabled, options = {}) {
  return exchange(tabId, { documentId: reader }, { type: 'pdfRead', enabled, pdfScope: true, ...options });
}

async function startPdf(tabId, snapshot, resumePaused = false) {
  if (snapshot.taskPoints.some(item => item.progress?.running)) return true;
  const task = snapshot.taskPoints.find(item => !item.completed && item.reader &&
    (!item.progress.state || item.progress.state === 'media-paused' || (resumePaused && item.progress.state === 'paused')));
  if (!task) return false;
  const result = await pdfCommand(tabId, task.reader, true, { continuous: true, resumePaused });
  if (!result?.ok || !result.running) return false;
  if (!(await settings(tabId)).continuous) await pdfCommand(tabId, task.reader, false, { continuous: true });
  else automation.delete(tabId);
  return true;
}

function stopReason(snapshot, source, skipQuiz = false) {
  if (snapshot.blocked) return '页面需要确认，请在学习通处理后恢复播放。';
  if (source) {
    const branch = new Set([source.frameId]);
    for (const { frame } of snapshot.results) {
      if (branch.has(frame.parentFrameId)) branch.add(frame.frameId);
    }
    const hit = snapshot.results.find(({ frame, state }) => branch.has(frame.frameId) && state?.quiz);
    if (hit) return `播放器框架 ${hit.frame.frameId}检测到测验，请在学习通页面处理。`;
  }
  if (snapshot.quiz) return '检测到测验，等待你在页面处理。';
  if (snapshot.quizTasks.length && !skipQuiz) return '检测到答题任务，等待你在页面处理。';
}

function canSkipQuiz(snapshot, config) {
  return config.continuous && config.autoNext && config.skipQuiz && snapshot.quizTasks.length > 0 &&
    !snapshot.unsafeToAdvance &&
    !stopReason(snapshot, null, true) && !snapshot.loading && !snapshot.waitingForPlayer &&
    !snapshot.pendingNonQuizTask && !snapshot.taskPoints.some(item => !item.completed || item.progress?.running) &&
    !nextMedia(snapshot.videos);
}

async function skipCurrentQuiz(tabId, before, config) {
  if (!canSkipQuiz(before, config)) return;
  if (!before.next) return automation.set(tabId, '检测到答题任务，但找不到可用的下一节。');
  const key = taskKey(tabId);
  const task = (await chrome.storage.session.get(key))[key];
  if (task?.phase === 'manual' && chapterChanged(before, task)) {
    const delay = task.unlockAt - Date.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    const after = await inspect(tabId);
    if (after?.chapterMarker !== before.chapterMarker || after?.top.documentId !== before.top.documentId) return;
    if (!after.next || !canSkipQuiz(after, await settings(tabId))) return;
    await chrome.storage.session.remove(key);
    return follow(tabId, after, true, null);
  }
  if (task && Date.now() < task.deadlineAt) return;
  await follow(tabId, before, true, null);
}

async function startMedia(tabId, video, config, confirmProgress = false, automatic = 'continuous') {
  const operationId = automatic ? crypto.randomUUID() : undefined;
  if (operationId) automaticPlays.set(operationId, { tabId, feature: automatic, video });
  try {
  const live = await inspect(tabId);
  if (!live?.videos.some(item => videoKey(item) === videoKey(video) && (!automatic || !item.completed)) ||
    (automatic && (!(await settings(tabId))[automatic] || !automaticPlays.has(operationId)))) return { ok: false, reason: 'missing' };
  const play = video.paused || confirmProgress;
  const result = video.error ? { reason: 'playFailed' } :
    await exchange(tabId, video.frame, { type: play ? 'play' : 'rate', id: video.id, source: video.source,
      rate: config.rate, mute: config.mute, operationId });
  if (operationId && ['timeout', 'no-frame'].includes(result?.code)) {
    void send(tabId, video.frame, {type: 'cancelPlay', id: video.id, operationId});
  }
  if (operationId && !automaticPlays.has(operationId)) return { ok: false, reason: 'canceled' };
  if (video.error || (play && !result?.ok)) {
    const reason = result?.code || result?.reason || 'missing';
    recordError(tabId, 'play', reason);
    const message = frameMessage(reason) || playbackMessage(reason);
    automation.set(tabId, message);
    return { ok: false, message, reason };
  }
  if (!play && !result?.ok) {
    return { ok: false, reason: result?.code || 'rate', message: frameMessage(result?.code) || '媒体正在播放，但播放器未采用所选倍速。' };
  }
  await Promise.all(live.taskPoints.filter(item => item.progress?.running).map(item =>
    pdfCommand(tabId, item.reader, false, { suspendedByMedia: true })));
  automation.delete(tabId);
  for (let i = errors.length - 1; i >= 0; i--) if (errors[i].tabId === tabId && errors[i].type === 'play') errors.splice(i, 1);
  return { ok: true };
  } finally { if (operationId) automaticPlays.delete(operationId); }
}

function playbackMessage(reason) {
  return {
    gesture: 'Edge 要求先在课程网页点击播放器的播放键。',
    loading: '播放器尚未加载视频，请稍后重试。',
    buffering: '已请求播放，视频进度还未开始前进。',
    missing: '当前播放器已切换或断开，请重新打开扩展。',
    playFailed: '播放器未能启动，请检查课程网页。'
  }[reason];
}

async function advance(tabId, snapshot, guard) {
  if (guard) {
    const fresh = await inspect(tabId);
    const config = await settings(tabId);
    if (!fresh || fresh.top.documentId !== snapshot.top.documentId || fresh.top.url !== snapshot.top.url ||
      fresh.chapterMarker !== snapshot.chapterMarker || fresh.chapterContentId !== snapshot.chapterContentId ||
      !guard(fresh, config)) return 'canceled';
    snapshot = fresh;
  }
  const operationId = guard ? crypto.randomUUID() : undefined;
  if (operationId) automaticAdvances.set(operationId, { tabId, snapshot, guard, token: pendingChapter.get(tabId) });
  let result;
  try {
    result = await exchange(tabId, snapshot.top, { type: 'advance', url: snapshot.top.url,
      marker: snapshot.results[0]?.state?.chapterMarker || '', operationId });
  } finally { if (operationId) automaticAdvances.delete(operationId); }
  const { ok, code } = result || {};
  if (code === 'canceled') return code;
  if (!ok) {
    automation.set(tabId, frameMessage(code) || noNext);
    recordError(tabId, 'advance', code || 'noNext');
  }
  return ok ? 'advanced' : code || 'noNext';
}

async function follow(tabId, before, nextChapter, source, saved, pdfReader) {
  const token = { nextChapter };
  let waiting;
  pendingChapter.set(tabId, token);
  const canceled = config => pendingChapter.get(tabId) !== token || !config.continuous || (token.nextChapter && !config.autoNext);
  const key = taskKey(tabId);
  const task = saved || { phase: nextChapter ? 'confirm' : 'player', chapterUrl: before.top.url,
    documentId: before.top.documentId, nextChapter, source, pdfReader,
    previous: nextChapter ? before.videos.map(videoKey) : [], deadlineAt: Date.now() + (nextChapter ? 20000 : 15000) };
  const phase = async reason => {
    automation.set(tabId, waiting = reason);
    await chrome.storage.session.set({ [key]: { ...task, reason } });
  };
  const frameFailure = snapshot => snapshot?.missingFrames ? 'no-frame' :
    snapshot?.timeout ? 'timeout' : snapshot?.rejected ? 'error' : null;
  const fail = code => {
    recordError(tabId, 'inspect', code);
    automation.set(tabId, frameMessage(code));
  };
  try {
    let snapshot = before;
    const old = new Set(task.previous);
    if (task.phase === 'confirm') {
      await phase('等待学习通确认当前章节任务状态。');
      while (true) {
        const config = await settings(tabId);
        if (canceled(config)) return;
        if (frameFailure(snapshot)) return fail(frameFailure(snapshot));
        if (snapshot?.top.url !== task.chapterUrl || snapshot?.top.documentId !== task.documentId ||
          (source && !snapshot.videos.some(video => old.has(videoKey(video)))) ||
          (task.pdfReader && !snapshot.taskPoints.some(item => item.taskId === task.pdfReader || item.reader === task.pdfReader))) {
          return automation.set(tabId, playbackMessage('missing'));
        }
        const reason = stopReason(snapshot, source, config.skipQuiz);
        if (reason) return automation.set(tabId, reason);
        if (Date.now() >= task.deadlineAt) {
          automation.set(tabId, '课程仍显示未完成或有内容未加载，请核对当前章节。');
          return;
        }
        const readyVideo = nextMedia(snapshot.videos);
        if (readyVideo?.ready) {
          if (task.pdfReader && manualPauses.get(tabId) !== videoKey(readyVideo)) await startMedia(tabId, readyVideo, config);
          return;
        }
        if ((!source || snapshot.quizTasks.length) && canSkipQuiz(snapshot, config)) break;
        if ((source || task.pdfReader) && !snapshot.unsafeToAdvance && !snapshot.pendingTask && !snapshot.loading && !snapshot.waitingForPlayer &&
          !snapshot.taskPoints.some(item => !item.completed)) break;
        await new Promise(resolve => setTimeout(resolve, 500));
        snapshot = await inspect(tabId);
      }
      task.phase = 'player';
      task.chapterMarker = snapshot.chapterMarker;
      task.chapterContentId = snapshot.chapterContentId;
      task.quizDocuments = snapshot.quizTasks;
      task.pdfReaders = snapshot.taskPoints.map(item => item.reader).filter(Boolean);
      const skippingQuiz = canSkipQuiz(snapshot, await settings(tabId));
      if (!source && !task.pdfReader && !skippingQuiz) return;
      task.dispatchedAt = Date.now();
      task.deadlineAt = Date.now() + 15000;
      // Persist before dispatch. Recovery must never click Next a second time.
      await phase(skippingQuiz ? '正在跳过答题，等待下一节加载。' : '正在切章，等待下一节媒体。');
      const config = await settings(tabId);
      if (canceled(config) || (skippingQuiz && !config.skipQuiz)) return;
      const result = await advance(tabId, snapshot, (fresh, options) => !canceled(options) &&
        (skippingQuiz ? canSkipQuiz(fresh, options) : !fresh.unsafeToAdvance && !fresh.pendingTask &&
          !fresh.loading && !fresh.waitingForPlayer && !nextMedia(fresh.videos) &&
          !fresh.taskPoints.some(item => !item.completed) && !stopReason(fresh, source)));
      if (result !== 'advanced' && result !== 'timeout') return;
    } else {
      await phase(saved?.reason || '正在等待课程媒体加载。');
    }
    let lastFailure;
    let lastPlayback;
    let emptySince;
    let emptyIdentity;
    while (Date.now() < task.deadlineAt) {
      const config = await settings(tabId);
      if (canceled(config)) return;
      const after = await inspect(tabId);
      if (pendingChapter.get(tabId) !== token) return;
      const emptyEligible = after && !after.unsafeToAdvance && (after.emptyChapter || after.allTasksCompleted) && config.autoNext && (!task.dispatchedAt ||
        chapterChanged(after, task) || (task.chapterContentId && task.chapterContentId !== after.chapterContentId));
      const identity = emptyEligible ? JSON.stringify([after.chapterMarker, after.chapterContentId, after.top.url]) : null;
      if (identity !== emptyIdentity) {
        emptyIdentity = identity;
        emptySince = identity ? Date.now() : undefined;
      }
      if (after) {
        const failure = frameFailure(after);
        if (failure) {
          if (failure === 'error') return fail(failure);
          lastFailure = failure;
          await new Promise(resolve => setTimeout(resolve, 500));
          continue;
        }
        lastFailure = null;
        const newChapter = chapterChanged(after, task);
        const newQuiz = newChapter && canSkipQuiz(after, config) &&
          (after.top.documentId !== task.documentId || !task.quizDocuments?.length ||
            after.quizTasks.some(id => !task.quizDocuments.includes(id)));
        const noTasks = emptySince !== undefined && Date.now() - emptySince >= 2500;
        if ((newQuiz || noTasks) && !after.next) {
          return automation.set(tabId, newQuiz ? '检测到答题任务，但找不到可用的下一节。' : noNext);
        }
        if (newQuiz || noTasks) {
          const count = (task.skippedChapters || task.quizSkips || 0) + 1;
          if (count >= 20) return automation.set(tabId, '已连续跳过多节，请核对课程页面。');
          Object.assign(task, { chapterUrl: after.top.url, documentId: after.top.documentId, nextChapter: true,
            chapterMarker: after.chapterMarker, chapterContentId: after.chapterContentId,
            quizDocuments: after.quizTasks, skippedChapters: count,
            pdfReaders: after.taskPoints.map(item => item.reader).filter(Boolean),
            previous: after.videos.map(videoKey), dispatchedAt: Date.now(), deadlineAt: Date.now() + 15000 });
          old.clear();
          for (const key of task.previous) old.add(key);
          token.nextChapter = true;
          emptySince = undefined;
          await phase(newQuiz ? '正在跳过答题，等待下一节加载。' :
            after.allTasksCompleted ? '本节任务点已完成，正在打开下一节。' : '本节无任务点，正在打开下一节。');
          const updated = await settings(tabId);
          if (canceled(updated) || !updated.autoNext || (newQuiz && !updated.skipQuiz)) return;
          const result = await advance(tabId, after, (fresh, options) => !canceled(options) &&
            (newQuiz ? canSkipQuiz(fresh, options) : !fresh.unsafeToAdvance && (fresh.emptyChapter || fresh.allTasksCompleted)));
          if (result !== 'advanced' && result !== 'timeout') return;
          continue;
        }
        const video = nextMedia(after.videos.filter(item => !old.has(videoKey(item))));
        const reason = stopReason(after, video?.frame, config.skipQuiz && config.autoNext);
        if (reason && (newChapter || video?.ready)) return automation.set(tabId, reason);
        if (video?.ready) {
          if (canceled(await settings(tabId)) || manualPauses.get(tabId) === videoKey(video)) return;
          token.video = video;
          const result = await startMedia(tabId, video, config, true);
          token.video = undefined;
          if (canceled(await settings(tabId))) return;
          if (result.ok || !['loading', 'buffering', 'missing', 'no-frame', 'timeout'].includes(result.reason)) return;
          lastPlayback = result.message;
        }
        const newPdf = after.taskPoints.some(item => item.reader && !task.pdfReaders?.includes(item.reader));
        if ((!task.dispatchedAt || newChapter || newPdf) && !nextMedia(after.videos) && !after.waitingForPlayer &&
          !after.loading && !reason && await startPdf(tabId, after)) return;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (lastFailure) return fail(lastFailure);
    automation.set(tabId, lastPlayback || (nextChapter ? '切章后未检测到可继续的任务，请核对课程页面。' : '暂未检测到课程媒体。'));
  } finally {
    if (pendingChapter.get(tabId) === token) {
      if (automation.get(tabId) === waiting) automation.delete(tabId);
      await chrome.storage.session.remove(key);
      if (pendingChapter.get(tabId) === token) pendingChapter.delete(tabId);
    }
  }
}

function videoKey(video) {
  let hash = 0;
  for (const char of video.source || '') hash = (Math.imul(hash, 31) + char.charCodeAt(0)) | 0;
  return JSON.stringify([video.frame.documentId, video.id, hash]);
}

function enqueue(tabId, action) {
  const task = (tabQueue.get(tabId) || Promise.resolve()).catch(() => {}).then(action);
  tabQueue.set(tabId, task);
  const cleanup = () => {
    if (tabQueue.get(tabId) === task) tabQueue.delete(tabId);
  };
  task.then(cleanup, cleanup);
  return task;
}

async function onEnded(tabId, sender, id) {
  const config = await settings(tabId);
  if (!config.continuous) return;
  const snapshot = await inspect(tabId);
  if (!snapshot || !snapshot.videos.some(video =>
    video.frame.documentId === sender.documentId && video.id === id && video.ended
  )) return;
  const key = taskKey(tabId);
  const task = (await chrome.storage.session.get(key))[key];
  if (task?.phase === 'manual' && Date.now() < task.deadlineAt && !chapterChanged(snapshot, task)) return;
  const source = snapshot.videos.find(video => video.frame.documentId === sender.documentId && video.id === id).frame;
  const reason = stopReason(snapshot, source, config.skipQuiz && config.autoNext);
  if (reason) {
    automation.set(tabId, reason);
    return;
  }

  if (snapshot.videos.some(video => !video.paused && !video.ended)) return;
  const video = nextMedia(snapshot.videos);
  if (video) {
    await startMedia(tabId, video, config);
  } else if (await startPdf(tabId, snapshot)) {
    return;
  } else if (snapshot.taskPoints.some(item => !item.completed && item.progress?.state === 'paused')) {
    return;
  } else if (config.autoNext && snapshot.next) {
    await follow(tabId, snapshot, true, source);
  } else {
    automation.set(tabId, config.autoNext ? noNext : '当前章节播放结束，自动切章已关闭。');
  }
}

async function resumePlayback(tabId, sender, ids) {
  const config = await settings(tabId);
  if (!config.resume) return;
  const snapshot = await inspect(tabId);
  if (!snapshot || stopReason(snapshot, null, config.skipQuiz && config.continuous && config.autoNext) ||
    snapshot.videos.some(video => !video.paused && !video.ended)) return;
  const video = snapshot.videos.find(item =>
    item.frame.documentId === sender.documentId && ids.includes(item.id) && item.paused && !item.ended && !item.completed &&
    manualPauses.get(tabId) !== videoKey(item)
  );
  if (video) await startMedia(tabId, video, config, false, 'resume');
}

const advancing = '上一次切章还在进行，请稍候。';
const chapterChanged = (snapshot, task) => snapshot && (snapshot.top.documentId !== task.documentId ||
  snapshot.top.url !== task.chapterUrl || (task.chapterMarker && snapshot.chapterMarker !== task.chapterMarker) ||
  snapshot.videos.some(video => video.ready && !task.previous.includes(videoKey(video))));

async function currentTask(tabId, snapshot) {
  const key = taskKey(tabId);
  const task = (await chrome.storage.session.get(key))[key];
  if (!task || pendingChapter.has(tabId)) return task;
  if (task.phase === 'manual') {
    if (!tabQueue.has(tabId) && (Date.now() >= task.deadlineAt || (chapterChanged(snapshot, task) && Date.now() >= task.unlockAt))) {
      await chrome.storage.session.remove(key);
      return;
    }
  } else if (!snapshot && !tabQueue.has(tabId) && Date.now() >= task.deadlineAt) {
    const reason = playbackMessage('missing');
    await chrome.storage.session.remove(key);
    automation.set(tabId, reason);
    return { reason };
  }
  return task;
}

async function manualAdvance(tabId) {
  const snapshot = await inspect(tabId);
  if (!snapshot) return { ok: false, message: frameMessage('no-frame') };
  // This runs inside the tab queue, so no second dispatcher can pass this check.
  const key = taskKey(tabId);
  const saved = (await chrome.storage.session.get(key))[key];
  if (saved && Date.now() < saved.deadlineAt) return { ok: false, message: advancing };
  automation.delete(tabId);
  await chrome.storage.session.set({ [key]: {
    phase: 'manual', reason: advancing, chapterUrl: snapshot.top.url, documentId: snapshot.top.documentId,
    chapterMarker: snapshot.chapterMarker, chapterContentId: snapshot.chapterContentId,
    previous: snapshot.videos.map(videoKey), deadlineAt: Date.now() + 15000, unlockAt: Date.now() + 2000
  } });
  const result = await advance(tabId, snapshot);
  if (result === 'advanced') return { ok: true };
  if (result === 'noNext' || result === 'no-frame') await chrome.storage.session.remove(key);
  return { ok: false, message: automation.get(tabId) || noNext };
}

async function popupAction(tabId, message) {
  if (message.enabled === false && ['continuous', 'autoNext', 'skipQuiz'].includes(message.type)) {
    for (const [id, operation] of automaticAdvances) if (operation.tabId === tabId) automaticAdvances.delete(id);
  }
  if (['continuous', 'resume'].includes(message.type) && message.enabled === false) cancelAutomaticPlays(tabId, message.type);
  if (message.type === 'pause' || message.type === 'play' || (message.type === 'autoNext' && message.enabled === false)) {
    cancelAutomaticPlays(tabId);
  }
  if (['advance', 'play', 'continuous', 'resume', 'pdfRead'].includes(message.type) &&
    message.enabled !== false && await recoveryBlocks(tabId)) {
    return { ok: false, message: '请在学习通官网完成登录或验证，再从课程总览点击「继续」。' };
  }
  if (message.type === 'advance') {
    if (tabQueue.has(tabId) || pendingChapter.has(tabId)) return { ok: false, message: advancing };
    return enqueue(tabId, () => manualAdvance(tabId));
  }
  if (['studyRead', 'reviewExport', 'bookmarkSave', 'bookmarkRemove'].includes(message.type)) return studyAction(tabId, message.type, message);
  if (['bankImport', 'quizPreview'].includes(message.type)) return quizAction(tabId, message);
  const snapshot = await inspect(tabId);
  if (!snapshot) {
    const task = message.type === 'status' && await currentTask(tabId, snapshot);
    return { course: false, site: (await siteFrames(tabId)).length > 0, automation: task?.reason || '' };
  }
  const config = await settings(tabId);
  const active = snapshot.videos.find(item => mediaId(item) === message.target) || current(snapshot.videos);
  const video = active || snapshot.videos.at(-1);
  if (message.type === 'captionExport') {
    return await command(tabId, video, 'captionRead') || { reason: 'disconnected' };
  }
  if (message.type === 'pdfRead') {
    const selected = snapshot.taskPoints.find(task => task.reader && task.reader === message.reader);
    const frame = selected && snapshot.results.find(result => result.frame.documentId === selected.reader)?.frame;
    if (!frame) return { ok: false, message: 'PDF 阅读器已切换或不可操作。' };
    const result = await pdfCommand(tabId, frame.documentId, message.enabled === true);
    return result?.code ? { ok: false, message: frameMessage(result.code) } : result;
  }
  if (message.type === 'status') {
    const detection = snapshot.timeout ? 'timeout' : snapshot.missingFrames ? 'disconnected' :
      snapshot.rejected ? 'error' : snapshot.loading || snapshot.waitingForPlayer ? 'loading' : 'ready';
    if (['timeout', 'disconnected', 'error'].includes(detection)) recordError(tabId, 'inspect', detection);
    const task = await currentTask(tabId, snapshot);
    if (task && task.phase !== 'manual' && !pendingChapter.has(tabId) && !tabQueue.has(tabId)) {
      void enqueue(tabId, () => follow(tabId, snapshot, task.nextChapter, task.source, task)).catch(() => {});
    }
    return {
      course: true,
      next: snapshot.next,
      site: true,
      detection,
      frames: snapshot.results.map(({ frame, state }) => ({
        frameId: frame.frameId, ok: Boolean(state && !state.code), next: Boolean(state?.next),
        ready: Boolean(state?.videos?.some(item => item.ready)),
        url: siteUrl.test(frame.url) ? new URL(frame.url).origin : frame.url
      })),
      errors: errors.filter(error => error.tabId === tabId).map(({ time, type, reason }) => ({ time, type, reason })),
      config,
      taskPoints: snapshot.taskPoints,
      automation: automation.get(tabId) || task?.reason ||
        stopReason(snapshot, active?.frame, config.skipQuiz && config.continuous && config.autoNext) ||
        (snapshot.quizTasks.length ? '本节有答题任务。跳过后仍可返回作答。' : ''),
      count: snapshot.videos.length,
      media: snapshot.videos.map(item => ({ target: mediaId(item), kind: item.kind, ended: item.ended, completed: item.completed })),
      endedCount: snapshot.videos.filter(item => item.ended || item.completed).length,
      video: video && {
        target: mediaId(video), ready: video.ready,
        paused: video.paused, ended: video.ended, time: video.time, duration: video.duration, rate: video.rate,
        kind: video.kind, muted: video.muted, buffering: video.buffering, error: video.error,
        captions: video.captions, captionsOn: video.captionsOn
      }
    };
  }
  if (['continuous', 'resume', 'autoNext', 'mute', 'skipQuiz'].includes(message.type)) {
    const updated = await updateSettings(tabId, { [message.type]: message.enabled === true });
    if (message.type === 'mute') {
      await Promise.all(snapshot.videos.map(video => command(tabId, video, 'mute', updated)));
    }
    if (!message.enabled && (message.type === 'continuous' ||
      (message.type === 'autoNext' && pendingChapter.get(tabId)?.nextChapter))) {
      const inFlight = pendingChapter.get(tabId)?.video;
      pendingChapter.delete(tabId);
      automation.delete(tabId);
      await chrome.storage.session.remove(taskKey(tabId));
      if (inFlight) cancelAutomaticPlays(tabId, 'continuous');
      if (message.type === 'continuous') {
        await Promise.all(snapshot.taskPoints.filter(item => item.reader)
          .map(item => pdfCommand(tabId, item.reader, false, { continuous: true })));
      }
    }
    if (message.enabled && ['continuous', 'autoNext', 'skipQuiz'].includes(message.type) &&
      canSkipQuiz(snapshot, updated) && !tabQueue.has(tabId)) {
      void enqueue(tabId, () => checkForQuiz(tabId)).catch(() => {});
    } else if (message.type === 'autoNext' && updated.autoNext && updated.continuous &&
      (snapshot.emptyChapter || snapshot.allTasksCompleted) && !tabQueue.has(tabId)) {
      void enqueue(tabId, () => follow(tabId, snapshot, false)).catch(() => {});
    } else if (message.type === 'continuous' && message.enabled &&
      !stopReason(snapshot, nextMedia(snapshot.videos)?.frame, updated.skipQuiz && updated.autoNext)) {
      const playable = nextMedia(snapshot.videos);
      if (playable) {
        manualPauses.delete(tabId);
        const result = await startMedia(tabId, playable, updated);
        return result.ok ? result : { ...result, message: '连续播放偏好已保存。' + result.message };
      }
      if (!snapshot.waitingForPlayer && !snapshot.loading && await startPdf(tabId, snapshot, true)) return { ok: true };
      if (!tabQueue.has(tabId)) {
        void enqueue(tabId, () => follow(tabId, snapshot, false)).catch(() => {});
      }
    }
    return { ok: true };
  }
  if (message.type === 'rate' && [1, 1.25, 1.5, 1.75, 2].includes(message.rate)) {
    await updateSettings(tabId, { rate: message.rate });
    if (!active) return { ok: true };
    const result = await exchange(tabId, active.frame, { type: 'rate', id: active.id, rate: message.rate, mute: config.mute });
    return result?.ok ? result : { ok: false, message: '倍速偏好已保存。' +
      (frameMessage(result?.code) || '当前播放器未采用所选倍速。') };
  }
  if (['pause', 'play'].includes(message.type)) {
    const key = taskKey(tabId);
    const task = (await chrome.storage.session.get(key))[key];
    automation.delete(tabId);
    if (task?.phase !== 'manual') {
      pendingChapter.delete(tabId);
      await chrome.storage.session.remove(key);
    }
  }
  if (message.type === 'play' || message.type === 'pause') {
    const video = snapshot.videos.find(item => mediaId(item) === message.target);
    if (!video) {
      recordError(tabId, message.type, 'missing');
      return { ok: false, message: playbackMessage('missing') };
    }
    if (message.type === 'play') {
      const stop = stopReason(snapshot, video.frame, config.skipQuiz && config.continuous && config.autoNext);
      if (stop) return { ok: false, message: stop };
      manualPauses.delete(tabId);
      return startMedia(tabId, video, config, false, null);
    }
    manualPauses.set(tabId, videoKey(video));
    return await command(tabId, video, 'pause', config) || { ok: false, message: playbackMessage('missing') };
  }
  return await command(tabId, video, message.type, config) || { ok: false };
}

let bookmarkWrites = Promise.resolve();
function changeBookmark(bookmark, remove = false) {
  const write = bookmarkWrites.then(async () => {
    const { courseBookmarks = [] } = await chrome.storage.local.get('courseBookmarks');
    const remaining = courseBookmarks.filter(entry => entry.url !== bookmark.url);
    const saved = remove ? remaining : [bookmark, ...remaining].slice(0, 100);
    await chrome.storage.local.set({ courseBookmarks: saved });
    return { ok: true, bookmark };
  });
  bookmarkWrites = write.catch(() => {});
  return write;
}

async function studyAction(tabId, type, message) {
  if (type === 'bookmarkRemove') {
    if (typeof message.url !== 'string' || !siteUrl.test(message.url)) return { ok: false };
    return changeBookmark({ url: message.url }, true);
  }
  const frames = await siteFrames(tabId);
  const top = frames.find(frame => frame.frameId === 0);
  if (!top) return { ok: false };
  if (type === 'reviewExport') {
    const pages = await Promise.all(frames.map(frame => send(tabId, frame, { type: 'reviewRead' })));
    const unique = new Map();
    for (const item of pages.flatMap(items => items || [])) {
      const key = JSON.stringify([item.type, item.rawStem || item.stem, item.options, item.blanks, item.correct, item.analysis]);
      if (!unique.has(key)) unique.set(key, item);
    }
    return { ok: true, questions: [...unique.values()], missingFrames: pages.filter(items => !Array.isArray(items)).length };
  }
  const pages = await Promise.all(frames.map(frame => send(tabId, frame, { type: 'studyRead' })));
  const page = pages[frames.indexOf(top)];
  const resources = [...new Map(pages.flatMap(item => item?.resources || []).map(item => [item.url, item])).values()];
  if (type === 'studyRead') return { ok: true, resources, missingFrames: pages.filter(item => !item).length };
  if (!page) return { ok: false };
  const url = safeChapter(top.url, true);
  if (!url) return { ok: false };
  return changeBookmark({ title: (page.chapter || page.title || '学习通课程').slice(0, 180), url });
}

async function checkForQuiz(tabId) {
  const config = await settings(tabId);
  if (!config.skipQuiz || !config.autoNext || !config.continuous) return;
  const snapshot = await inspect(tabId);
  if (snapshot) await skipCurrentQuiz(tabId, snapshot, config);
}

async function onPdfEvent(tabId, documentId, type, positions = []) {
  let config = await settings(tabId);
  if (!config.continuous) return;
  let snapshot = await inspect(tabId);
  const confirmed = type === 'pdfTaskConfirmed';
  const item = snapshot?.taskPoints.find(task => confirmed ?
    task.completed && (task.taskId === documentId || (task.parentId === documentId && positions.includes(task.position))) :
    task.reader === documentId);
  if (!item || snapshot.videos.some(video => !video.paused && !video.ended)) return;
  const reason = stopReason(snapshot, null, config.skipQuiz && config.autoNext);
  if (reason) return automation.set(tabId, reason);
  const key = taskKey(tabId);
  const task = (await chrome.storage.session.get(key))[key];
  if (task?.phase === 'manual' && Date.now() < task.deadlineAt && !chapterChanged(snapshot, task)) return;
  if (type === 'pdfDetected') {
    if (!nextMedia(snapshot.videos) && !snapshot.waitingForPlayer && !snapshot.loading) await startPdf(tabId, snapshot);
    return;
  }
  if (!confirmed && !['ended', 'unknown-end'].includes(item.progress?.state)) return;
  const before = snapshot;
  const deadline = Date.now() + 20000;
  const waiting = 'PDF 已停止滚动，等待学习通确认任务完成。';
  try {
    while (Date.now() < deadline) {
      config = await settings(tabId);
      if (!config.continuous || !snapshot || snapshot.top.documentId !== before.top.documentId ||
        snapshot.top.url !== before.top.url || snapshot.chapterMarker !== before.chapterMarker) return;
      const stop = stopReason(snapshot, null, config.skipQuiz && config.autoNext);
      if (stop) return automation.set(tabId, stop);
      if (snapshot.videos.some(video => !video.paused && !video.ended)) return;
      const pdf = snapshot.taskPoints.find(task => task.taskId === item.taskId);
      if (pdf?.completed && !snapshot.disconnected && !snapshot.timeout && !snapshot.rejected) {
        if (pdf.progress?.running) await pdfCommand(tabId, pdf.reader, false);
        const video = nextMedia(snapshot.videos);
        if (video?.ready) {
          if (manualPauses.get(tabId) !== videoKey(video)) await startMedia(tabId, video, config);
          return;
        }
        if (!video && !snapshot.waitingForPlayer && !snapshot.loading) {
          if (await startPdf(tabId, snapshot)) return;
          if (snapshot.taskPoints.some(task => !task.completed)) {
            return automation.set(tabId, '本节还有未完成的 PDF，请查看阅读状态。');
          }
          if (!config.autoNext || !snapshot.next) {
            return automation.set(tabId, config.autoNext ? noNext : 'PDF 任务已完成，自动切章已关闭。');
          }
          await follow(tabId, snapshot, true, null, undefined, pdf.taskId);
          return;
        }
      }
      automation.set(tabId, pdf?.completed ? 'PDF 任务已完成，正在等待视频加载。' : waiting);
      await new Promise(resolve => setTimeout(resolve, 500));
      snapshot = await inspect(tabId);
    }
    automation.set(tabId, snapshot?.taskPoints.find(task => task.taskId === item.taskId)?.completed ?
      'PDF 已完成，但后续视频未就绪。' : '学习通还未确认 PDF 任务完成，请查看课程页面。');
  } finally {
    if ([waiting, 'PDF 任务已完成，正在等待视频加载。'].includes(automation.get(tabId))) automation.delete(tabId);
  }
}

async function onMediaDetected(tabId, sender, ids) {
  const config = await settings(tabId);
  if (!config.continuous) return;
  const snapshot = await inspect(tabId);
  if (!snapshot || snapshot.videos.some(video => !video.paused && !video.ended) ||
    snapshot.taskPoints.some(item => item.progress?.running)) return;
  const video = nextMedia(snapshot.videos);
  if (!video?.ready || video.frame.documentId !== sender.documentId || !ids.includes(video.id) ||
    manualPauses.get(tabId) === videoKey(video) ||
    stopReason(snapshot, video.frame, config.skipQuiz && config.autoNext)) return;
  const key = taskKey(tabId);
  const task = (await chrome.storage.session.get(key))[key];
  if (task?.phase === 'manual' && Date.now() < task.deadlineAt && !chapterChanged(snapshot, task)) return;
  if ((await settings(tabId)).continuous) await startMedia(tabId, video, config);
}

function practiceSender(sender) {
  try {
    const url = new URL(sender.url);
    const expected = new URL(chrome.runtime.getURL('practice.html'));
    return url.protocol === expected.protocol && url.host === expected.host && url.pathname === expected.pathname &&
      !url.username && !url.password && (!url.search || url.search === '?settings=model') &&
      (!url.hash || /^#[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(url.hash));
  } catch { return false; }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message.type === 'practice' && practiceSender(sender)) {
    const action = message.action === 'bankImport' ? quizAction(undefined, { ...message, type: 'bankImport' }) :
      practiceAction(message);
    action.then(respond, () => respond({ error: '练习存储暂不可用。' }));
    return true;
  }
  if (sender.url === chrome.runtime.getURL('overview.html') && message.type === 'overview') {
    overviewAction(message).then(respond, () => respond({ error: '暂时无法读取课程总览。' }));
    return true;
  }
  const id = sender.tab?.id;
  if (id != null && message.type === 'automaticAdvanceAllowed') {
    const operation = automaticAdvances.get(message.operationId);
    const allow = async () => {
      if (operation?.tabId !== id || operation.snapshot.top.documentId !== sender.documentId) return false;
      const fresh = await inspect(id);
      const config = await settings(id);
      const before = operation.snapshot;
      return Boolean(automaticAdvances.get(message.operationId) === operation &&
        pendingChapter.get(id) === operation.token && fresh && fresh.top.documentId === before.top.documentId &&
        fresh.top.url === before.top.url && fresh.chapterMarker === before.chapterMarker &&
        fresh.chapterContentId === before.chapterContentId && operation.guard(fresh, config));
    };
    allow().then(ok => respond({ok}), () => respond({ok: false}));
    return true;
  }
  if (id != null && message.type === 'automaticPlayAllowed') {
    const operation = automaticPlays.get(message.operationId);
    if (operation?.tabId !== id || operation.video.frame.documentId !== sender.documentId) {
      respond({ ok: false });
      return;
    }
    settings(id).then(config => respond({ ok: config[operation.feature] &&
      automaticPlays.get(message.operationId) === operation }), () => respond({ ok: false }));
    return true;
  }
  if (id != null && message.type === 'chapterReady' && sender.documentId) {
    checkChapterReady(id, sender.documentId);
    return;
  }
  if (id != null && message.type === 'courseSession') {
    void serializeRecovery(() => captureCourse(id, sender.frameId === 0 ? sender.documentId : undefined)).catch(() => {});
    return;
  }
  if (id != null && message.type === 'mediaDetected' && Array.isArray(message.ids)) {
    const marker = pendingChapter.get(id);
    if (marker?.video?.frame.documentId === sender.documentId &&
      message.ids.includes(marker.video.id)) return;
    void enqueue(id, () => onMediaDetected(id, sender, message.ids)).catch(() => {});
    return;
  }
  if (id != null && ['pdfDetected', 'pdfEnded', 'pdfTaskConfirmed'].includes(message.type)) {
    const positions = Array.isArray(message.positions) ? message.positions : [];
    void enqueue(id, () => onPdfEvent(id, sender.documentId, message.type, positions)).catch(() => {});
    return;
  }
  if (id != null && message.type === 'quizDetected' && !tabQueue.has(id)) {
    void enqueue(id, () => checkForQuiz(id)).catch(() => {});
    return;
  }
  if (id != null && ['ended', 'resumePlayback'].includes(message.type)) {
    const task = message.type === 'ended' ? enqueue(id, () => onEnded(id, sender, message.id)) :
      resumePlayback(id, sender, message.ids);
    task.then(() => respond({ ok: true }), () => respond({ ok: false }));
    return true;
  }

  if (sender.url !== chrome.runtime.getURL('popup.html') || !Number.isInteger(message.tabId)) return;
  popupAction(message.tabId, message).then(respond, () => respond({ ok: false }));
  return true;
});

chrome.tabs.onRemoved.addListener(tabId => {
  cancelAutomaticPlays(tabId);
  manualPauses.delete(tabId);
  accountByTab.delete(tabId);
  recoveryBlockedTabs.delete(tabId);
  pendingChapter.delete(tabId);
  automation.delete(tabId);
  chrome.storage.session.remove([settingsKey(tabId), taskKey(tabId), recoveryVisitKey(tabId)]).catch(() => {});
});

chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId === 0 && siteUrl.test(details.url)) {
    void serializeRecovery(() => captureCourse(details.tabId, details.documentId)).catch(() => {});
  }
});

chrome.webNavigation.onDOMContentLoaded.addListener(details => {
  if (passportFrame(details)) {
    void serializeRecovery(() => captureCourse(details.tabId)).catch(() => {});
  }
});

function checkChapterReady(tabId, documentId) {
  if (tabQueue.has(tabId) || pendingChapter.has(tabId)) return;
  void enqueue(tabId, async () => {
    const config = await settings(tabId);
    if (!config.continuous || !config.autoNext || await recoveryBlocks(tabId)) return;
    const snapshot = await inspect(tabId);
    if (!(snapshot?.emptyChapter || snapshot?.allTasksCompleted) ||
      !snapshot.results.some(({ frame }) => frame.documentId === documentId)) return;
    const key = taskKey(tabId);
    const task = (await chrome.storage.session.get(key))[key];
    if (task?.phase === 'manual') {
      if (!chapterChanged(snapshot, task) && task.chapterContentId === snapshot.chapterContentId) return;
      await chrome.storage.session.remove(key);
    } else if (task) return;
    await follow(tabId, snapshot, false);
  }).catch(() => {});
}
chrome.webNavigation.onCompleted.addListener(details => {
  if (siteUrl.test(details.url) && coursePath.test(new URL(details.url).pathname)) {
    checkChapterReady(details.tabId, details.documentId);
  }
});
