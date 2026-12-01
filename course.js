(() => {
  // Chapter paths and navigation selectors adapted from the MIT projects in NOTICE.md.
  const chapterPath = /^\/(?:(?:mooc-ans|mooc2-ans)\/)?(?:mycourse\/studentstudy|knowledge\/cards)\/?$/i;
  const isChapter = () => window === window.top && chapterPath.test(location.pathname);
  const playerPath = /^\/ananas\/modules\/(video|audio)\/index\.html$/i;
  const playerKind = location.pathname.match(playerPath)?.[1]?.toLowerCase();
  const pdfPage = /^\/ananas\/modules\/pdf\/index\.html$/i.test(location.pathname);
  const quizPath = /\/(?:ananas\/modules\/work\/index\.html|work\/(?:doHomeWorkNew|dowork))\/?$/i;
  const quizSelector = '.TiMu, .questionLi, #answertype';
  let noNext;
  let pdfTimer, pdfTurn, pdfEnd, pdfMessage = '';
  let pdfMode = '', pdfState = '';
  const mainSelector = '#video_html5_api, #audio_html5_api';
  const primarySelector = `${mainSelector}, video.vjs-tech, audio.vjs-tech`;
  const ids = new WeakMap();
  let playingBeforeHide = [];
  let retriedInBackground = false;
  let nextId = 0;
  const extensionMuted = new WeakSet();
  const playAttempts = new WeakMap();
  const lastCaption = new WeakMap();

  const observers = new Set();
  const extensionId = chrome.runtime.id;
  let contextDisposed = false;

  function disposeContext() {
    if (contextDisposed) return;
    contextDisposed = true;
    for (const observer of observers) observer.disconnect();
    observers.clear();
    stopPdf();
  }

  function contextIsActive() {
    if (!contextDisposed) {
      try {
        if (chrome.runtime?.id === extensionId) return true;
      } catch { /* The extension may have been reloaded. */ }
      disposeContext();
    }
    return false;
  }

  async function sendRuntimeMessage(message) {
    if (!contextIsActive()) return;
    try {
      return await chrome.runtime.sendMessage(message);
    } catch (error) {
      if (/extension context invalidated/i.test(error?.message)) disposeContext();
      else contextIsActive();
    }
  }

  function observePage(callback) {
    const observer = new MutationObserver(records => {
      if (contextIsActive()) callback(records);
    });
    observers.add(observer);
    return observer;
  }


  function videos() {
    const media = [...document.querySelectorAll('video, audio')];
    const primary = media.filter(item => item.matches(primarySelector) && visible(item.closest('.video-js') || item));
    if (primary.length && playerKind) {
      const main = primary.find(item => item.localName === playerKind && item.matches(mainSelector));
      return main ? [main] : primary;
    }
    return media.filter(item => primary.includes(item) ||
      (visible(item) && (hasSource(item) || item.controls || item.localName === playerKind)));
  }

  const visible = node => node.getClientRects().length && getComputedStyle(node).visibility === 'visible';
  const hasSource = media => Boolean(media.currentSrc || media.hasAttribute('src') ||
    media.srcObject || media.querySelector('source[src]') || media.readyState > HTMLMediaElement.HAVE_NOTHING);
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function playMedia(media, operationId) {
    const attempt = { operationId, started: false };
    playAttempts.set(media, attempt);
    const canceled = () => playAttempts.get(media) !== attempt;
    const allowed = async () => !operationId || Boolean((await sendRuntimeMessage({
      type: 'automaticPlayAllowed', operationId
    }).catch(() => null))?.ok);
    if (!await allowed() || canceled()) return { ok: false, reason: 'canceled' };
    if (media.ended || !media.isConnected) return { ok: false, reason: 'missing' };
    const initialTime = media.currentTime;
    const deadline = performance.now() + 6500;
    if (!hasSource(media)) {
      const button = media.closest('.video-js')?.querySelector('.vjs-big-play-button');
      if (button && visible(button) && !button.matches(':disabled, [aria-disabled="true"]') &&
        await allowed() && !canceled() && media.isConnected) {
        attempt.started = media.paused;
        button.click();
      }
      while (!hasSource(media) && media.isConnected && !canceled() && performance.now() < deadline) await delay(100);
      if (!hasSource(media)) return { ok: false, reason: 'loading' };
    }
    if (!media.isConnected || canceled() || !await allowed() || canceled()) return { ok: false, reason: 'missing' };
    let failure;
    if (media.paused) {
      attempt.started = true;
      media.play().catch(error => { failure = error.name === 'NotAllowedError' ? 'gesture' :
        error.name === 'AbortError' ? 'buffering' : 'playFailed'; });
    }
    while (media.isConnected && !canceled() && performance.now() < deadline && !failure && !media.error) {
      if (!media.seeking && (!media.paused || media.ended) && media.currentTime > initialTime + 0.08) return { ok: true };
      await delay(100);
    }
    return { ok: false, reason: failure || (media.error ? 'playFailed' : media.isConnected ? 'buffering' : 'missing') };
  }

  function hasVisible(selector) {
    return [...document.querySelectorAll(selector)].some(visible);
  }

  if ((window === window.top && (isChapter() || /\/(?:login|loginPage|verifyCode)(?:\/|$)/i.test(location.pathname) ||
    document.querySelector('[data-user-id], #userId, #uid'))) || playerKind || pdfPage ||
    /\/ananas\/modules\/work\/index\.html$/i.test(location.pathname)) {
    let timer, lastSession;
    const reportSession = () => {
      timer = undefined;
      const identity = document.querySelector('[data-user-id], [data-uid], #userId[type=hidden], #uid[type=hidden]');
      const chapter = document.querySelector('li[id^="dct"].active, .ncells .currents')?.id;
      const signature = JSON.stringify([location.href, chapter, identity?.dataset.userId || identity?.dataset.uid ||
        identity?.value, hasVisible('#verifyCodeWin, #workpop')]);
      if (signature === lastSession) return;
      lastSession = signature;
      if (window !== window.top && !hasVisible('#verifyCodeWin, #workpop')) return;
      sendRuntimeMessage({ type: 'courseSession' }).catch(() => {});
    };
    observePage(records => {
      if (records.some(record => record.type === 'childList' || record.target.matches(
        'li[id^="dct"], .ncells *, #verifyCodeWin, #workpop, [data-user-id], [data-uid]'
      ))) timer ??= setTimeout(reportSession, 400);
    })
      .observe(document.documentElement, { subtree: true, childList: true, attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'data-user-id', 'data-uid'] });
    reportSession();
  }

  function courseOverview() {
    const identity = document.querySelector('a[href*="/space/index?t="][data-uid], #userId[type=hidden], #uid[type=hidden]') ||
      document.querySelector('[data-user-id]');
    const account = identity?.dataset.userId || identity?.dataset.uid || identity?.value || '';
    const items = [...document.querySelectorAll('li[id^="dct"], .ncells .posCatalog_select, .mb15.course_section')]
      .filter(visible).slice(0, 500)
      .flatMap(row => {
        const link = [...row.querySelectorAll('a[href]')].find(node => {
          try {
            const url = new URL(node.href);
            return url.protocol === 'https:' && /(^|\.)chaoxing\.com$/i.test(url.hostname) && chapterPath.test(url.pathname);
          } catch { return false; }
        });
        const control = link || row.querySelector('a, button, [role="button"], [onclick]') || (row.hasAttribute('onclick') ? row : null);
        const id = row.id;
        if (!link && (!control || !/^dct[\w-]{1,100}$/.test(id))) return [];
        const title = (link?.innerText || control?.innerText || row.innerText || '').trim().slice(0, 180);
        if (!title) return [];
        const markers = [...row.querySelectorAll('[aria-label], [title], .ans-job-icon')].filter(visible);
        const labels = [row, ...markers].flatMap(node => [node.getAttribute('aria-label'), node.getAttribute('title'), node.innerText?.trim()]);
        const pending = labels.some(label => /^(?:任务点|章节)?未完成$/.test(label || ''));
        const done = labels.some(label => /^(?:任务点|章节)?已完成$/.test(label || '')) ||
          row.matches('.ans-job-finished');
        return [{ id, title, url: link?.href, state: pending ? 'pending' : done ? 'done' : 'unknown' }];
      });
    const active = document.querySelector('li[id^="dct"].active, .ncells .currents')?.id || '';
    return { title: document.title, items, active, account: /^\d{1,24}$/.test(account) ? account : '', chapter: isChapter() };
  }

  function resourceLinks() {
    return [...document.querySelectorAll('a[href]')].filter(visible).flatMap(link => {
      const href = link.getAttribute('href');
      let url;
      try { url = new URL(href, document.baseURI); } catch { return []; }
      if (url.protocol !== 'https:' || url.username || url.password) return [];
      const name = (link.innerText || link.getAttribute('aria-label') || '').trim();
      const linkedFile = /\.(?:pdf|docx?|xlsx?|pptx?|zip|mp4|mp3|vtt|srt)$/i.test(url.pathname);
      if (!link.hasAttribute('download') && !linkedFile) return [];
      return [{ name: name || url.pathname.split('/').at(-1) || '课程资料', url: url.href }];
    });
  }

  function pdfLinks() {
    const links = resourceLinks().filter(link => /\.pdf$/i.test(new URL(link.url).pathname));
    for (const embed of document.querySelectorAll('iframe[src], embed[src], object[data]')) {
      const address = embed.getAttribute('src') || embed.getAttribute('data');
      if (!URL.canParse(address, document.baseURI)) continue;
      const url = new URL(address, document.baseURI);
      if (url.protocol === 'https:' && !url.username && !url.password && /\.pdf$/i.test(url.pathname)) {
        links.push({ name: '打开 PDF', url: url.href });
      }
    }
    return links;
  }

  function taskEmbeds() {
    return [...document.querySelectorAll('iframe[src]')].flatMap(frame => {
      if (!URL.canParse(frame.src)) return [];
      const url = new URL(frame.src);
      if (url.protocol !== 'https:' || !/(^|\.)chaoxing\.com$/i.test(url.hostname)) return [];
      const kind = playerPath.test(url.pathname) ? 'media' :
        /\/ananas\/modules\/pdf\/index\.html$/i.test(url.pathname) ? 'pdf' : null;
      if (!kind) return [];
      const task = frame.closest('.ans-attach-ct') || frame.parentElement;
      const marker = '.ans-job-finished, .ans-job-icon[aria-label="任务点已完成"], .ans-job-icon[title="任务点已完成"]';
      const marks = task?.querySelectorAll('.ans-job-icon') || [];
      const position = Array.from(window.frames).indexOf(frame.contentWindow);
      const ownTask = task?.querySelectorAll('iframe').length === 1;
      return [{ kind, position, url: url.href, completed: Boolean(frame.closest('.ans-job-finished') ||
        (ownTask && (task.matches(marker) || task.querySelector(marker) ||
          [...marks].some(icon => icon.textContent.trim() === '任务点已完成')))) }];
    });
  }

  function unaccountedTask(embeds, quizEmbeds) {
    const known = new Set(embeds.filter(task => task.completed).map(task => window.frames[task.position]));
    return [...document.querySelectorAll('.ans-attach-ct, iframe[jobid], iframe[data-jobid]')].some(node => {
      if (!visible(node) || node.closest('.ans-job-finished')) return false;
      if (quizEmbeds.has(node.closest('.ans-attach-ct') || node.parentElement) &&
        node.querySelectorAll('iframe').length <= 1) return false;
      const frames = node.matches('iframe') ? [node] : [...node.querySelectorAll('iframe')];
      return !frames.length || frames.some(frame => !known.has(frame.contentWindow));
    });
  }

  if (pdfPage || chapterPath.test(location.pathname)) {
    let timer;
    const completedFrames = new WeakSet();
    let ownCompleted = pdfPage && hasVisible('.ans-job-finished');
    const reportCompletion = () => {
      timer = undefined;
      const positions = [];
      if (pdfPage) {
        const completed = hasVisible('.ans-job-finished');
        if (completed && !ownCompleted) positions.push(-1);
        ownCompleted = completed;
      } else {
        const tasks = new Map(taskEmbeds().filter(task => task.kind === 'pdf').map(task => [task.position, task]));
        for (const frame of document.querySelectorAll('iframe[src]')) {
          const position = Array.from(window.frames).indexOf(frame.contentWindow);
          if (!tasks.get(position)?.completed) { completedFrames.delete(frame); continue; }
          if (!completedFrames.has(frame)) positions.push(position);
          completedFrames.add(frame);
        }
      }
      if (positions.length) sendRuntimeMessage({ type: 'pdfTaskConfirmed', positions }).catch(() => {});
    };
    reportCompletion();
    observePage(records => {
      if (records.some(record => record.type === 'childList' ||
        record.target.matches('.ans-attach-ct, .ans-attach-ct *, .ans-job-finished, iframe'))) {
        timer ??= setTimeout(reportCompletion, 300);
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['class', 'aria-label', 'src'] });
  }

  function pdfViewer(scoped) {
    if (!scoped) return;
    const viewer = document.querySelector('#viewerContainer, #pageContainer, .pdf-viewer-container');
    const rendered = document.querySelector('#viewer .page, .pdf-page, [data-page-number] canvas');
    const embedded = pdfPage || window.frameElement?.id === 'panView' ||
      /\/web\/viewer\.html$/i.test(location.pathname);
    if (!viewer && !rendered && !embedded) return;
    const root = document.scrollingElement;
    if (!root) return;
    const scroller = viewer && viewer.scrollHeight > viewer.clientHeight + 2 ? viewer : root;
    const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const page = Number(document.querySelector('#pageNumber, input.current-page')?.value) || 0;
    const total = Number(document.querySelector('#numPages, .page-count')?.textContent.match(/\d+/)?.[0]) || 0;
    if (!viewer && !rendered && !page && document.querySelector('iframe, embed, object')) return;
    const button = document.querySelector('#next, #nextPage, [data-action="next-page"]');
    const next = button && visible(button) && !button.closest(':disabled, [aria-disabled="true"], [hidden], [inert], .disabled') &&
      (!total || page < total);
    if (max <= 2 && !rendered && !page && !(viewer && next)) return;
    return { scroller, max, page, total, next: next ? button : null, rendered };
  }

  function pdfProgress(scoped) {
    const view = pdfViewer(scoped);
    if (!view) return null;
    const { scroller, max, page, total } = view;
    const percent = max > 2 ? Math.round(100 * Math.min(1, scroller.scrollTop / max)) : null;
    return { page, total, percent, running: Boolean(pdfTimer), mode: pdfMode, state: pdfState,
      message: pdfMessage };
  }

  function stopPdf(message = '', state = '') {
    clearInterval(pdfTimer);
    pdfTimer = pdfTurn = pdfEnd = undefined;
    pdfMessage = message;
    pdfState = state;
    pdfMode = '';
  }

  function advancePdf() {
    if (!contextIsActive()) return;
    const view = pdfViewer(true);
    if (!view) return stopPdf('阅读器已关闭或尚未加载。', 'error');
    const { scroller, max, page, total, next, rendered } = view;
    if (pdfTurn) {
      if ((page && page !== pdfTurn.page) || rendered !== pdfTurn.rendered || scroller.scrollTop + 2 < max) {
        pdfTurn = pdfEnd = undefined;
      } else if (performance.now() >= pdfTurn.deadline) {
        stopPdf('翻页未响应，请手动翻页后重试。', 'error');
      }
      return;
    }
    if (scroller.scrollTop + 2 < max) {
      pdfEnd = undefined;
      scroller.scrollBy({ top: 80, behavior: 'instant' });
      return;
    }
    pdfEnd ??= performance.now();
    if (performance.now() - pdfEnd < 1200) return;
    if (!next) {
      if (total && page && page < total) return stopPdf('无法自动翻到下一页，请手动翻页后重试。', 'error');
      if (!total || !page) stopPdf('已到滚动区域底部，等待学习通确认任务。', 'unknown-end');
      else stopPdf('已到文档末尾。', 'ended');
      sendRuntimeMessage({ type: 'pdfEnded' }).catch(() => {});
      return;
    }
    pdfTurn = { page, rendered, deadline: performance.now() + 5000 };
    next.click();
  }

  let restorePdfMode;
  window.addEventListener('pagehide', event => {
    restorePdfMode = event.persisted && pdfTimer ? pdfMode : '';
    stopPdf();
  });
  window.addEventListener('pageshow', event => {
    if (!event.persisted || !restorePdfMode || !contextIsActive()) return;
    if (restorePdfMode === 'continuous') sendRuntimeMessage({ type: 'pdfDetected' }).catch(() => {});
    else if (pdfViewer(true)) { pdfMode = 'manual'; pdfTimer = setInterval(advancePdf, 250); }
    restorePdfMode = '';
  });

  function pendingTasks() {
    const icons = [...document.querySelectorAll('.ans-job-icon')].filter(icon =>
      visible(icon) && !icon.closest('.ans-job-finished') &&
      (icon.getAttribute('aria-label') || icon.textContent).trim() === '任务点未完成');
    const work = [...document.querySelectorAll('iframe[src]')].filter(frame => {
      if (!visible(frame) || !URL.canParse(frame.src)) return false;
      const url = new URL(frame.src);
      return url.protocol === 'https:' && /(^|\.)chaoxing\.com$/i.test(url.hostname) && quizPath.test(url.pathname);
    });
    const quizTasks = new Set(work.map(frame => frame.closest('.ans-attach-ct') || frame.parentElement));
    return {
      pendingTask: icons.length > 0,
      pendingNonQuizTask: icons.some(icon => !quizTasks.has(icon.closest('.ans-attach-ct') || icon.parentElement)),
      quizEmbeds: quizTasks,
      quizFrames: work.map(frame => ({ position: Array.from(window.frames).indexOf(frame.contentWindow), url: frame.src })),
      quizTask: quizPath.test(location.pathname) || work.length > 0 || (!playerKind && hasVisible(quizSelector))
    };
  }

  function chapterContent() {
    if (!chapterPath.test(location.pathname) || document.readyState !== 'complete') return null;
    if (hasVisible('#loading, #loadingDiv, .loading, .ans-loading, [aria-busy="true"], [role="progressbar"]')) return null;
    let cards = 0;
    // A chapter shell can appear before its cards or task embeds have loaded.
    const hasTasks = [...document.querySelectorAll(
      'iframe, embed, object, video, audio, .ans-attach-ct, .ans-job-icon, [jobid], [data-jobid]'
    )].some(node => {
      if (!visible(node)) return false;
      if (node.matches('.ans-job-finished, .ans-job-finished *')) return false;
      if (node.matches('iframe[src]') && URL.canParse(node.src)) {
        const url = new URL(node.src);
        if (url.protocol === 'https:' && /(^|\.)chaoxing\.com$/i.test(url.hostname) &&
          /\/knowledge\/cards\/?$/i.test(url.pathname)) { cards++; return false; }
      }
      return true;
    });
    return hasTasks ? null : { cards };
  }

  if (chapterPath.test(location.pathname)) {
    let lastReady;
    let timer;
    const report = () => {
      timer = undefined;
      const ready = chapterContent();
      const marker = document.querySelector('li[id^="dct"].active, .ncells .currents')?.id || '';
      const key = ready && JSON.stringify([location.href, marker, ready.cards]);
      if (key && key !== lastReady) sendRuntimeMessage({ type: 'chapterReady' }).catch(() => {});
      lastReady = key;
    };
    observePage(() => { timer ??= setTimeout(report, 350); })
      .observe(document.body, { subtree: true, childList: true, attributes: true,
        attributeFilter: ['class', 'src', 'hidden', 'aria-busy'] });
    window.addEventListener('load', report, { once: true });
    report();
  }

  function captions(video) {
    return [...video.textTracks].filter(track => ['captions', 'subtitles'].includes(track.kind));
  }

  function applyMute(video, enabled) {
    if (enabled && !video.muted) {
      extensionMuted.add(video);
      video.muted = true;
    } else if (!enabled && extensionMuted.delete(video)) {
      video.muted = false;
    }
  }

  function id(video) {
    if (!ids.has(video)) ids.set(video, ++nextId);
    return ids.get(video);
  }

  function nextChapter(documentId, fresh = false) {
    if (!fresh && documentId && noNext?.documentId === documentId && performance.now() < noNext.until) return;
    const labels = new Set(['下一节', '下一章节', '下一章']);
    const preferred = document.querySelectorAll('#prevNextFocusNext, .nextChapter, .prev_next.next');
    const usable = node =>
      visible(node) &&
      !node.closest(':disabled, [aria-disabled="true"], [hidden], [inert], .disabled, .lock') &&
      !node.matches('a[download], a[target]:not([target="_self"])');
    const direct = [...preferred].find(usable);
    if (direct) return direct;
    const nav = document.querySelector('nav, [role="navigation"], #prevNextFocus, .prev_next, .ncells, #cardFocus');
    const next = nav && [...document.querySelectorAll('button, a, [role="button"]')]
      .find(node => labels.has((node.getAttribute('aria-label') || node.textContent).trim()) && usable(node));
    if (!next && documentId) noNext = { documentId, until: performance.now() + 400 };
    return next;
  }

  function applyRate(video, rate) {
    if (![1, 1.25, 1.5, 1.75, 2].includes(rate) || Math.abs(video.playbackRate - rate) < 0.01) return;
    const menu = video.closest('.video-js')?.querySelector('.vjs-playback-rate');
    if (!menu) {
      video.playbackRate = rate;
      return;
    }
    if (menu.matches('.vjs-hidden, [hidden]')) return;
    const option = [...menu.querySelectorAll('.vjs-menu-item')].find(item =>
      Number(item.textContent.trim().match(/^([\d.]+)\s*[x×倍]/i)?.[1]) === rate);
    if (option && !option.closest(':disabled, [aria-disabled="true"], .vjs-disabled, .disabled')) option.click();
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (!contextIsActive() || sender.id !== extensionId) return;

    if (message.type === 'pdfRead') {
      if (!message.enabled) {
        if (message.suspendedByMedia) {
          if (pdfTimer) stopPdf('视频已接管播放，PDF 阅读已挂起。', 'media-paused');
        } else if (!message.continuous || pdfMode === 'continuous') {
          stopPdf(message.continuous ? '' : '已暂停自动阅读。', message.continuous ? '' : 'paused');
        }
      } else if (!pdfViewer(message.pdfScope)) {
        respond({ ok: false, message: '无法操作此 PDF 阅读器，请打开 PDF 后查看。' });
        return;
      } else if (!pdfTimer && (!message.continuous || !pdfState || pdfState === 'media-paused' || (message.resumePaused && pdfState === 'paused'))) {
        pdfMessage = '';
        pdfState = '';
        pdfMode = message.continuous ? 'continuous' : 'manual';
        pdfTimer = setInterval(advancePdf, 250);
      }
      const running = Boolean(pdfTimer);
      respond({ ok: message.enabled ? running : !running, running, state: pdfState,
        message: message.enabled && !running ? pdfMessage || 'PDF 自动阅读未启动。' : undefined });
    } else if (message.type === 'captionRead') {
      const video = videos().find(item => id(item) === message.id);
      if (!video) { respond({ reason: 'disconnected' }); return; }
      const tracks = video ? captions(video) : [];
      if (!tracks.length) { respond({ reason: 'none' }); return; }
      const track = tracks.find(item => item.mode === 'showing') || (tracks.length === 1 ? tracks[0] : null);
      if (!track) { respond({ reason: 'select' }); return; }
      const cues = [...(track.cues || [])].filter(cue => typeof cue.text === 'string' && cue.text.trim() &&
        Number.isFinite(cue.startTime) && Number.isFinite(cue.endTime) && cue.startTime >= 0 && cue.endTime > cue.startTime).map(cue => ({
        start: cue.startTime, end: cue.endTime, text: cue.text
      }));
      respond({ cues, language: track.language, label: track.label, reason: cues.length ? '' : 'unloaded' });
    } else if (message.type === 'courseOverview') {
      respond(courseOverview());
    } else if (message.type === 'openOverviewItem') {
      const item = courseOverview().items.find(row => row.id === message.id && !row.url);
      const row = item && document.getElementById(item.id);
      const control = row?.querySelector('a, button, [role="button"], [onclick]') || row;
      if (isChapter() && control && visible(control) &&
        !control.closest(':disabled, [aria-disabled="true"], [inert], .lock, .disabled')) {
        control.click();
        respond({ ok: true });
      } else respond({ ok: false });
    } else if (message.type === 'studyRead') {
      respond({
        title: document.title,
        chapter: [...document.querySelectorAll('li[id^="dct"].active, .ncells .currents')]
          .find(visible)?.textContent.trim() || '',
        resources: resourceLinks()
      });
    } else if (message.type === 'inspect') {
      const embeds = pdfPage ? [] : taskEmbeds();
      const { quizEmbeds, ...tasks } = pendingTasks();
      respond({
        course: isChapter(),
        player: Boolean(playerKind),
        next: isChapter() && Boolean(nextChapter(message.documentId)),
        pdf: pdfPage ? { links: pdfLinks(), completed: hasVisible('.ans-job-finished'),
          position: window === window.top ? -1 : Array.from(window.parent.frames).indexOf(window) } : null,
        pdfProgress: pdfProgress(message.pdfScope),
        framePosition: window === window.top ? -1 : Array.from(window.parent.frames).indexOf(window),
        taskEmbeds: embeds,
        quizReady: quizPath.test(location.pathname) && document.readyState === "complete" &&
          hasVisible(quizSelector) && !hasVisible(".loading, .ans-loading, #loading, [aria-busy=true]"),
        chapterLoaded: document.readyState === 'complete' &&
          !hasVisible('#loading, #loadingDiv, .loading, .ans-loading, [aria-busy="true"]'),
        unaccountedTask: unaccountedTask(embeds, quizEmbeds),
        taskCompleted: Boolean(playerKind && hasVisible('.ans-job-finished, .ans-job-icon[aria-label="任务点已完成"]')),
        quiz: hasVisible('.ans-videoquiz') || (Boolean(playerKind) && hasVisible(quizSelector)),
        blocked: hasVisible('#verifyCodeWin, #workpop'),
        ...tasks,
        chapterContent: chapterContent(),
        chapterMarker: isChapter() ? document.querySelector('li[id^="dct"].active, .ncells .currents')?.id || '' : '',
        videos: videos().map(video => ({
          id: id(video),
          source: video.currentSrc || video.src,
          primary: video.matches(primarySelector),
          ready: hasSource(video),
          kind: video.localName,
          muted: video.muted || video.volume === 0,
          captions: captions(video).length > 0,
          captionsOn: captions(video).some(track => track.mode === 'showing'),
          error: video.error?.code || 0,
          buffering: !video.paused && !video.ended && video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA,
          paused: video.paused,
          ended: video.ended,
          rate: video.playbackRate,
          time: video.currentTime,
          duration: Number.isFinite(video.duration) ? video.duration : null
        }))
      });
    } else if (message.type === 'advance') {
      const clickNext = () => {
        const marker = document.querySelector('li[id^="dct"].active, .ncells .currents')?.id || '';
        const blocked = message.operationId && hasVisible('#verifyCodeWin, #workpop, .ans-loading, [aria-busy=true]');
        const next = !blocked && isChapter() && message.expiresAt >= Date.now() && message.url === location.href &&
          marker === message.marker && nextChapter(message.documentId, true);
        if (next) next.click();
        respond({ ok: Boolean(next) });
      };
      if (message.operationId) {
        sendRuntimeMessage({ type: 'automaticAdvanceAllowed', operationId: message.operationId })
          .then(result => result?.ok ? clickNext() : respond({ ok: false, code: 'canceled' }),
            () => respond({ ok: false, code: 'canceled' }));
        return true;
      }
      clickNext();
    } else if (['play', 'pause', 'cancelPlay', 'rate', 'mute', 'muteNow', 'captions'].includes(message.type)) {
      const video = videos().find(video => id(video) === message.id && (message.type !== 'play' ||
        (message.expiresAt >= Date.now() && message.source === (video.currentSrc || video.src))));
      if (!video) {
        respond({ ok: false });
      } else if (message.type === 'mute') {
        applyMute(video, message.mute);
        respond({ ok: true });
      } else if (message.type === 'muteNow') {
        extensionMuted.delete(video);
        const muted = video.muted || video.volume === 0;
        if (muted && video.volume === 0) video.volume = 0.5;
        video.muted = !muted;
        respond({ ok: true });
      } else if (message.type === 'captions') {
        const tracks = captions(video);
        const active = tracks.some(track => track.mode === 'showing');
        if (active) lastCaption.set(video, tracks.find(track => track.mode === 'showing'));
        const previous = lastCaption.get(video);
        const chosen = tracks.includes(previous) ? previous : tracks.find(track => track.mode === 'hidden') || tracks[0];
        for (const track of tracks) track.mode = !active && track === chosen ? 'showing' : 'disabled';
        respond({ ok: tracks.length > 0 });
      } else if (message.type === 'cancelPlay') {
        const active = playAttempts.get(video);
        if (message.operationId && active?.operationId === message.operationId) {
          playAttempts.delete(video);
          if (active.started) video.pause();
        }
        respond({ ok: true });
      } else if (message.type === 'pause') {
        playAttempts.delete(video);
        if (message.type === 'pause') {
          playingBeforeHide = playingBeforeHide.filter(item => item.video !== video);
          video.pause();
        }
        respond({ ok: true });
      } else {
        applyMute(video, message.mute);
        try {
          applyRate(video, message.rate);
        } catch {
          if (message.type === 'rate') {
            respond({ ok: false });
            return;
          }
        }
        if (message.type === 'rate') {
          respond({ ok: Math.abs(video.playbackRate - message.rate) < 0.01 });
          return;
        }
        playMedia(video, message.operationId).then(respond, () => respond({ ok: false, reason: 'playFailed' }));
        return true;
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      retriedInBackground = false;
      playingBeforeHide = videos().filter(video => !video.paused && !video.ended)
        .map(video => ({ video, source: video.currentSrc }));
      return;
    }
    const paused = playingBeforeHide.filter(({ video, source }) =>
      video.isConnected && video.paused && !video.ended && video.currentSrc === source
    ).map(({ video }) => id(video));
    playingBeforeHide = [];
    if (paused.length) sendRuntimeMessage({ type: 'resumePlayback', ids: paused }).catch(() => {});
  }, true);

  document.addEventListener('pause', event => {
    const video = event.target;
    if (!event.isTrusted || !document.hidden || retriedInBackground || video.ended ||
      !playingBeforeHide.some(item => item.video === video && item.source === video.currentSrc)) return;
    retriedInBackground = true;
    sendRuntimeMessage({ type: 'resumePlayback', ids: [id(video)] }).catch(() => {});
  }, true);

  for (const eventType of ['pointerdown', 'keydown', 'click']) document.addEventListener(eventType, event => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const player = event.target.closest('video, audio, .video-js');
    if (!player) return;
    const media = player.matches('video, audio') ? [player] : player.querySelectorAll('video, audio');
    for (const item of media) if (playAttempts.get(item)?.operationId) playAttempts.delete(item);
  }, true);

  document.addEventListener('ended', event => {
    if (event.isTrusted && event.target instanceof HTMLMediaElement) {
      sendRuntimeMessage({ type: 'ended', id: id(event.target) }).catch(() => {});
    }
  }, true);

  const reportedMedia = new WeakMap();
  function reportMedia() {
    const ready = videos().filter(video => {
      if (!hasSource(video)) return false;
      const source = video.currentSrc || video.src;
      if (reportedMedia.get(video) === source) return false;
      reportedMedia.set(video, source);
      return true;
    });
    if (ready.length) sendRuntimeMessage({ type: 'mediaDetected', ids: ready.map(id) }).catch(() => {});
  }
  if (playerKind || isChapter()) {
    document.addEventListener('loadedmetadata', reportMedia, true);
    reportMedia();
  }

  if (pdfPage || /\/web\/viewer\.html$/i.test(location.pathname) || window.frameElement?.id === 'panView' ||
    document.querySelector('#viewerContainer, #pageContainer, .pdf-viewer-container')) {
    let timer;
    let reported = false;
    const reportPdf = () => {
      timer = undefined;
      const ready = Boolean(pdfViewer(true));
      if (ready && !reported) sendRuntimeMessage({ type: 'pdfDetected' }).catch(() => {});
      reported = ready;
    };
    observePage(() => { timer ??= setTimeout(reportPdf, 300); })
      .observe(document.documentElement, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['class', 'hidden', 'style'] });
    window.addEventListener('load', reportPdf, { once: true });
    reportPdf();
  }

  if (!playerKind && !pdfPage && (chapterPath.test(location.pathname) || quizPath.test(location.pathname))) {
    let reported = '';
    let timer;
    const reportQuiz = () => {
      timer = undefined;
      const detected = pendingTasks().quizTask;
      const state = detected ? String(document.readyState === 'complete' && hasVisible(quizSelector)) : '';
      if (state && state !== reported) sendRuntimeMessage({ type: 'quizDetected' }).catch(() => {});
      reported = state;
    };
    observePage(() => { timer ??= setTimeout(reportQuiz, 300); })
      .observe(document.documentElement, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['src', 'class', 'hidden', 'style', 'aria-busy'] });
    window.addEventListener('load', reportQuiz, { once: true });
    reportQuiz();
  }
})();
