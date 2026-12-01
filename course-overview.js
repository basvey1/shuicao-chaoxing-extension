const recoveryKey = 'courseRecoveryV1';
const recoveryRecordsKey = 'courseRecoveryRecordsV2';
const accountByTab = new Map();
const recoveryVisitKey = tabId => 'courseRecoveryVisit:' + tabId;
const recoveryBlockedTabs = new Set();
let recoveryQueue = Promise.resolve();

async function recoveryBlocks(tabId) {
  if (recoveryBlockedTabs.has(tabId)) return true;
  const saved = await recoverRecord(tabId);
  return Boolean(saved?.waiting && saved.tabId === tabId);
}

async function recoveryRecords() {
  const stored = await chrome.storage.local.get([recoveryKey, recoveryRecordsKey]);
  if (stored[recoveryRecordsKey]) return stored[recoveryRecordsKey];
  const old = stored[recoveryKey];
  return old?.tabId != null ? { [old.tabId]: old } : {};
}

async function recoverRecord(tabId, allowRecent = false) {
  const records = await recoveryRecords();
  return records[tabId] || (allowRecent ? Object.values(records).sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined);
}

async function writeRecovery(tabId, record) {
  const records = await recoveryRecords();
  if (record) records[tabId] = record;
  else delete records[tabId];
  await chrome.storage.local.set({ [recoveryRecordsKey]: records });
}

function safeChapter(value, allowCourseEntry = false) {
  try {
    const url = new URL(value);
    if (!siteUrl.test(url.href) || url.username || url.password || !(coursePath.test(url.pathname) || (allowCourseEntry && /\/(?:course\/|knowledge\/|visitnodedetail)/i.test(url.pathname)))) return '';
    url.hash = '';
    for (const name of [...url.searchParams.keys()]) {
      if (!/^(?:courseid|clazzid|classid|chapterid|knowledgeid|cpi|ut|id)$/i.test(name)) url.searchParams.delete(name);
    }
    return url.href;
  } catch { return ''; }
}

function serializeRecovery(action) {
  const pending = recoveryQueue.then(action);
  recoveryQueue = pending.catch(() => {});
  return pending;
}

function passportFrame(frame) {
  if (!siteUrl.test(frame.url)) return false;
  const url = new URL(frame.url);
  return /^passport\d*\.chaoxing\.com$/i.test(url.hostname) &&
    /\/(?:login|verify)(?:\/|$)/i.test(url.pathname);
}

async function pauseForRecovery(tabId, snapshot, reason) {
  recoveryBlockedTabs.add(tabId);
  const config = await settings(tabId);
  if (config.continuous || config.resume) {
    await updateSettings(tabId, { continuous: false, resume: false });
    pendingChapter.delete(tabId);
    await chrome.storage.session.remove(taskKey(tabId));
  }
  if (snapshot) await Promise.all([
    ...snapshot.videos.filter(video => !video.paused && !video.ended).map(video => command(tabId, video, 'pause')),
    ...snapshot.taskPoints.filter(item => item.progress?.running).map(item => pdfCommand(tabId, item.reader, false))
  ]);
  const saved = await recoverRecord(tabId);
  if (saved?.tabId === tabId) {
    await writeRecovery(tabId, { ...saved, waiting: true, automatic: saved.waiting ?
      saved.automatic : { continuous: config.continuous, resume: config.resume } });
  }
  automation.set(tabId, reason);
}

async function captureCourse(tabId, expect, saveBookmark = true, readOnly = false) {
  const frames = await siteFrames(tabId);
  const top = frames.find(frame => frame.frameId === 0);
  if (!top || (expect && expect !== top.documentId)) return null;
  const address = new URL(top.url);
  const login = /^passport\d*\.chaoxing\.com$/i.test(address.hostname) ||
    /\/(?:login|loginPage|verifyCode)(?:\/|$)/i.test(address.pathname) ||
    frames.some(frame => frame.frameId !== 0 && passportFrame(frame));
  if (login) {
    if (readOnly) return { top, login };
    const url = safeChapter(top.url);
    const current = await recoverRecord(tabId);
    if (url && !current?.waiting && current?.tabId !== tabId) {
      await writeRecovery(tabId, {
        url, title: '学习通章节', tabId, account: accountByTab.get(tabId) || '', updatedAt: Date.now()
      });
    }
    await pauseForRecovery(tabId, url ? await inspect(tabId) : null,
      '请在学习通官网完成登录，然后在课程总览点「继续」。');
    return { top, login };
  }
  const recovery = await recoverRecord(tabId);
  if (!readOnly && recovery?.waiting && recovery.tabId === tabId) recoveryBlockedTabs.add(tabId);
  const page = await send(tabId, top, { type: 'courseOverview' });
  if (!page) return { top };
  if (readOnly) {
    const snapshot = safeChapter(top.url) && await inspect(tabId);
    return { top, page, blocked: Boolean(snapshot?.blocked) };
  }
  const url = safeChapter(top.url);
  const visitKey = recoveryVisitKey(tabId);
  const visit = (await chrome.storage.session.get(visitKey))[visitKey];
  if (visit) {
    if (safeChapter(visit) === url) return { top, page };
    await chrome.storage.session.remove(visitKey);
  }
  const previous = accountByTab.get(tabId);
  if (page.account) accountByTab.set(tabId, page.account);
  const saved = recovery;
  if (page.account && ((previous && previous !== page.account) ||
    (saved?.account && saved.account !== page.account && (saveBookmark || saved.tabId === tabId)))) {
    await pauseForRecovery(tabId, await inspect(tabId), '检测到学习通账号切换。');
    await writeRecovery(tabId);
    recoveryBlockedTabs.delete(tabId);
    automation.delete(tabId);
    return { top, page, accountChanged: true };
  }
  const snapshot = url && await inspect(tabId);
  const activeChapter = page.items.find(item => item.id && item.id === page.active);
  const bookmark = safeChapter(activeChapter?.url) || url;
  if (snapshot?.blocked) {
    if (!saved?.waiting && bookmark) {
      await writeRecovery(tabId, { url: bookmark, section: activeChapter?.id,
        title: activeChapter?.title || page.title, tabId,
        account: page.account || previous || '', updatedAt: Date.now() });
    }
    await pauseForRecovery(tabId, snapshot, '请在学习通官网完成验证，然后在课程总览点「继续」。');
    return { top, page, blocked: true };
  }
  if (saveBookmark && page.chapter && bookmark && !saved?.waiting &&
    (saved?.url !== bookmark || saved?.section !== activeChapter?.id || saved?.tabId !== tabId ||
      (page.account && saved?.account !== page.account))) {
    await writeRecovery(tabId, { url: bookmark, section: activeChapter?.id,
      title: activeChapter?.title || page.title, tabId,
      account: page.account || previous || '', updatedAt: Date.now() });
  }
  return { top, page };
}

function overviewAction(message) {
  return serializeRecovery(() => readOverview(message));
}

async function readOverview(message) {
  const tabs = await chrome.tabs.query({ url: ['https://chaoxing.com/*', 'https://*.chaoxing.com/*'] });
  const tabId = message.tabId;
  const tab = tabs.find(item => item.id === tabId);
  const captured = tab && await captureCourse(tabId, undefined, false, message.action === 'restore');
  const tabRecord = await recoverRecord(tabId);
  const selectedRecord = Number.isInteger(message.recordId) ? await recoverRecord(message.recordId) : undefined;
  const saved = selectedRecord || tabRecord;
  if (message.action === 'discard') {
    if (!selectedRecord?.waiting || message.confirmed !== true) return { error: '没有可丢弃的恢复记录。' };
    await writeRecovery(saved.tabId);
    recoveryBlockedTabs.delete(saved.tabId);
    automation.delete(saved.tabId);
    return { ok: true };
  }
  if (message.action === 'open') {
    if (!captured?.page || captured.blocked) return { error: '请打开课程目录或完成官网验证。' };
    if (tabRecord?.waiting) return { error: '请先恢复暂停的学习通会话。' };
    const item = captured.page.items.find(item => item.id === message.id && (item.url || '') === message.url);
    if (!item) return { error: '课程目录已更新，请刷新总览。' };
    const url = safeChapter(item.url);
    if (url) await chrome.tabs.update(tabId, { url, active: true });
    else {
      await chrome.tabs.update(tabId, { active: true });
      if (!(await send(tabId, captured.top, { type: 'openOverviewItem', id: item.id }))?.ok) {
        return { error: '请在官网目录打开该章节。' };
      }
    }
    return { ok: true };
  }
  if (message.action === 'restore') {
    const url = safeChapter(selectedRecord?.url);
    if (!url) return { error: '还没有可恢复的章节。' };
    if (captured?.login || captured?.blocked) return { error: '请先在官网完成登录或验证。' };
    if ((saved.account || saved.waiting) && !captured?.page?.account) {
      return { error: '目标标签页的学习通账号未知，请选择已登录且可识别账号的页面。' };
    }
    if (saved.account && saved.account !== captured.page.account) {
      return { error: '目标标签页与书签账号不一致。' };
    }
    const destination = tab || tabs.find(item => item.id === saved.tabId);
    if (!tab && destination && destination.id === saved.tabId && (saved.account || saved.waiting)) {
      return { error: '请明确选择已登录的目标标签页。' };
    }
    const address = new URL(url);
    if (saved.section && /^dct\d+$/.test(saved.section) && !address.searchParams.has('chapterId') &&
      !address.searchParams.has('knowledgeId')) address.searchParams.set('chapterId', saved.section.slice(3));
    const target = destination || await chrome.tabs.create({ url: 'about:blank' });
    const sameTab = target.id === saved.tabId;
    await chrome.tabs.update(target.id, { url: address.href, active: true });
    if (!sameTab) {
      // Capture callbacks from this navigation must not replace the target tab's own record.
      await chrome.storage.session.set({ [recoveryVisitKey(target.id)]: address.href });
    } else {
      recoveryBlockedTabs.delete(target.id);
      automation.delete(target.id);
      if (saved.waiting) await updateSettings(target.id, saved.automatic || {});
    }
    await writeRecovery(saved.tabId, { ...saved, waiting: false, automatic: undefined, updatedAt: Date.now() });
    recoveryBlockedTabs.delete(saved.tabId);
    automation.delete(saved.tabId);
    return { ok: true };
  }
  return {
    tabs: tabs.map(item => ({ id: item.id, title: item.title || '学习通' })),
    items: captured?.page?.items || [],
    login: captured?.login || captured?.blocked || tabRecord?.waiting,
    accountChanged: captured?.accountChanged,
    bookmark: safeChapter(saved?.url) ? { id: saved.tabId, title: saved.title, waiting: Boolean(saved.waiting) } : null,
    records: Object.values(await recoveryRecords()).filter(item => safeChapter(item.url)).map(item => ({id: item.tabId, title: item.title, waiting: Boolean(item.waiting)})),
    bookmarks: ((await chrome.storage.local.get('courseBookmarks')).courseBookmarks || [])
      .flatMap(item => {
        const url = safeChapter(item.url, true);
        return url ? [{ title: item.title || '已收藏章节', url }] : [];
      })
  };
}
