'use strict';
const node = id => document.getElementById(id);
const tabs = node('tabs');
const status = node('status');
const labels = { pending: '待完成', done: '已完成', unknown: '未知' };
let generation = 0;
let busy = false;
let loading = true;

async function overview(action, extra = {}) {
  const result = await chrome.runtime.sendMessage({ type: 'overview', action, tabId: Number(tabs.value), ...extra });
  if (result?.error || !result) throw new Error(result?.error || '课程总览暂不可用。');
  return result;
}

async function run(action, extra) {
  if (busy || loading) return;
  busy = true;
  try {
    await overview(action, extra);
    status.textContent = action === 'restore' ? '已打开保存的章节。' : '已请求打开章节。';
  } catch (error) {
    status.textContent = error.message;
  } finally { busy = false; }
}

function openItem(item) {
  return run('open', { id: item.id, url: item.url || '' });
}

async function refresh() {
  const request = ++generation;
  loading = true;
  node('items').replaceChildren();
  node('next').disabled = node('restore').disabled = true;
  node('discard').hidden = true;
  status.textContent = '正在读取课程目录…';
  try {
    const selection = tabs.value;
    const result = await overview('status');
    if (request !== generation) return;
    tabs.replaceChildren(new Option('选择页面', ''), ...result.tabs.map(tab => new Option(tab.title, tab.id)));
    tabs.value = result.tabs.some(tab => String(tab.id) === selection) ? selection : '';
    if (!tabs.value && result.tabs.length === 1) {
      tabs.value = String(result.tabs[0].id);
      if (!selection) return refresh();
    }
    node('items').replaceChildren(...result.items.map(item => {
      const row = document.createElement('li');
      const action = document.createElement('button');
      action.textContent = item.title;
      action.disabled = Boolean(result.login);
      action.onclick = () => openItem(item);
      row.append(action, ' · ' + labels[item.state]);
      return row;
    }));
    const next = result.items.find(item => item.state === 'pending');
    node('next').disabled = !next || Boolean(result.login);
    node('next').onclick = next ? () => openItem(next) : null;
    node('bookmark').textContent = result.bookmark?.title || '暂无保存记录';
    node('restore').disabled = !result.bookmark;
    node('restore').textContent = result.bookmark?.waiting ? '继续' : '恢复上次阅读';
    node('discard').hidden = !result.bookmark?.waiting;
    node('bookmarks').replaceChildren(...result.bookmarks.map(bookmark => {
      const row = document.createElement('li');
      const link = document.createElement('a');
      link.href = bookmark.url;
      link.textContent = bookmark.title;
      link.target = '_blank';
      link.rel = 'noopener';
      row.append(link);
      return row;
    }));
    node('login').hidden = !result.login;
    const counts = Object.keys(labels).map(key => labels[key] + ' ' + result.items.filter(item => item.state === key).length).join(' · ');
    status.textContent = result.accountChanged ? '已清除原账号的待恢复状态。' : result.login ?
      '等待登录或验证。请在官网完成后，选择已登录的标签页并点击「继续」。' :
      result.items.length ? counts : selection ? '所选页面没有可见目录，可刷新重试。' : '请选择已打开的学习通课程目录。';
  } catch (error) {
    if (request === generation) status.textContent = error.message + ' 请点击「刷新总览」重试。';
  } finally { if (request === generation) loading = false; }
}
node('restore').onclick = () => run('restore');
node('discard').onclick = async () => {
  if (busy || loading || !confirm('丢弃该待恢复记录？')) return;
  try { await overview('discard', { confirmed: true }); await refresh(); }
  catch (error) { status.textContent = error.message; }
};
node('refresh').onclick = refresh;
tabs.onchange = refresh;
void refresh();
