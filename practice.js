'use strict';
const byId = id => document.getElementById(id);
const status = byId('status');
const holder = byId('question');
const titles = { single: '单选', multiple: '多选', judge: '判断', fill: '填空', short: '简答' };
const grades = { correct: '正确', incorrect: '未答对', unanswered: '未答', self: '待自评', missing: '缺参考答案', conflict: '参考答案冲突' };
let attempt, index = 0, ticking = false;
const draftConflicts = new Map();
const localRevisions = new Map();
let writes = Promise.resolve();
let inputVersion = 0;

async function practice(action, extra = {}) {
  const response = await chrome.runtime.sendMessage({ type: 'practice', action,
    attemptId: attempt?.attemptId || location.hash.slice(1), ...extra });
  if (response?.error || !response) throw new Error(response?.error || '练习暂不可用。');
  return response;
}

function adopt(value) {
  attempt = value;
  if (value && location.hash !== '#' + value.attemptId) history.replaceState(null, '', '#' + value.attemptId);
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}

function queue(action) {
  writes = writes.then(action).catch(error => { status.textContent = error.message; });
  return writes;
}

function save(values, source = '', expected, reference, signal, condition) {
  const target = index;
  const attemptId = attempt.attemptId;
  const seen = attempt.drafts[target].revision;
  const key = attemptId + ':' + target;
  let saved = false;
  return queue(async () => {
    if (signal?.aborted || attempt?.attemptId !== attemptId || (expected != null && expected !== inputVersion)) return;
    if (draftConflicts.has(key) && !condition?.replace) {
      if (expected != null) {
        status.textContent = '此题有未保存的手动输入，请先处理草稿冲突。';
        return;
      }
      draftConflicts.set(key, values);
      if (index === target) render();
      return;
    }
    const own = localRevisions.get(key);
    const revision = condition?.revision ?? (own && own.from <= seen && seen <= own.to ? own.to : seen);
    try {
      const { attempt: updated, stale } = await practice('draft', { index: target, values, source, reference, revision });
      if (!updated) throw new Error('练习记录已不可用。');
      adopt(updated);
      if (stale || updated.result) {
        localRevisions.delete(key);
        if (expected == null) draftConflicts.set(key, values);
        else status.textContent = '草稿已变化，未应用本次操作。';
        if (index === target) render();
        return;
      }
      localRevisions.set(key, { from: condition ? revision : own?.from ?? seen, to: updated.drafts[target].revision });
      draftConflicts.delete(key);
      saved = true;
    } catch (error) {
      if (expected == null) draftConflicts.set(key, values);
      if (index === target) render();
      status.textContent = '保存失败：' + error.message;
    }
  }).then(() => saved);
}

function render() {
  byId('attempt').hidden = !attempt;
  byId('resume-note').hidden = !attempt || Boolean(attempt.result);
  if (!attempt) return;
  const question = attempt.questions[index];
  const draft = attempt.drafts[index];
  const result = attempt.result;
  byId('previous').disabled = index === 0;
  byId('next').disabled = index === attempt.questions.length - 1;
  byId('submit').disabled = Boolean(result);
  if (result && (assistSettings || modelRequest)) assistNode('assist-stop').click();
  const focused = document.activeElement;
  const savedField = [...holder.querySelectorAll("input, textarea")].indexOf(focused);
  const selection = savedField >= 0 && focused.selectionStart != null ? [focused.selectionStart, focused.selectionEnd] : null;
  holder.replaceChildren(element('p', `第 ${index + 1} / ${attempt.questions.length} 题 · ${titles[question.type]}`));
  const stem = element('h2', question.stem || question.recognizedStem);
  stem.id = 'stem';
  stem.tabIndex = -1;
  const region = element('div');
  region.id = 'prompt-region';
  region.append(stem);
  holder.append(region);
  if (question.image) {
    const image = element('img');
    image.src = question.image;
    image.alt = '用户导入的练习题图片';
    region.append(image);
  }
  const fields = [];
  const choices = question.options.length > 0;
  function readFields() {
    if (choices) return fields.filter(field => field.checked).map(field => field.value);
    if (question.type === 'multiple') return fields[0].value.split(/[|｜]/).map(value => value.trim());
    return fields.map(field => field.value);
  }
  const count = choices ? question.options.length : question.blanks || 1;
  for (let i = 0; i < count; i++) {
    const label = element('label');
    const field = element(question.type === 'short' ? 'textarea' : 'input');
    field.disabled = Boolean(result);
    if (choices) {
      field.type = question.type === 'multiple' ? 'checkbox' : 'radio';
      field.name = 'choice';
      field.value = question.options[i];
      field.checked = draft.values.includes(field.value);
      label.append(field, document.createTextNode(' ' + field.value));
    } else {
      field.value = question.type === 'multiple' ? draft.values.join(' | ') : draft.values[i] || '';
      const fieldLabel = question.type === 'multiple' ? '作答（多个选项用 | 分隔）' :
        question.blanks > 1 ? `第 ${i + 1} 空` : '作答';
      label.append(document.createTextNode(fieldLabel), field);
    }
    field.addEventListener('input', () => { inputVersion++; assistJob?.abort(); invalidateModelQuestion(); void save(readFields()); });
    fields.push(field);
    holder.append(label);
  }
  if (draft.source) holder.append(element('p', `填答来源：${draft.source}`));
  if (question.lossyStem) holder.append(element('p', '旧题库缺少原始题干，请重新导入或手动核对。'));
  const conflictKey = attempt.attemptId + ':' + index;
  const unsaved = draftConflicts.get(conflictKey);
  if (unsaved) {
    const warning = element('p', '上面显示已保存答案，下面保留此窗口未保存的输入。');
    warning.setAttribute('role', 'status');
    const yours = element('pre', unsaved.join('\n'));
    const reuse = element('button', '用我的输入替换');
    reuse.disabled = Boolean(result);
    reuse.onclick = async () => {
      await save(unsaved, '', undefined, undefined, undefined, { revision: draft.revision, replace: true });
      render();
    };
    holder.append(warning, yours, reuse);
  }
  if (!result && question.matches.length > 1) holder.append(element('p', '题库对本题有不同参考答案。'));
  if (result) {
    byId('clock').textContent = '';
    const score = result.rows.filter(row => row === 'correct').length;
    const marked = result.rows.filter(row => ['correct', 'incorrect', 'unanswered'].includes(row)).length;
    const reason = result.recovered ? '恢复时发现已过截止时间，已结算' : result.reason === 'deadline' ? '到期交卷' : '手动交卷';
    status.textContent = `${reason} · 客观题 ${score} / ${marked}`;
    holder.append(element('p', grades[result.rows[index]]));
    for (const match of question.matches) holder.append(element('p', `${match.source}：${match.values.join(' / ')}`));
    if (draft.reference) holder.append(element('p', `辅助建议 · ${draft.reference.source}：${draft.reference.values.join(' / ')}`));
    if (result.rows[index] === 'self') {
      const label = element('label', '自评 ');
      const select = element('select');
      select.append(new Option('待自评', ''), new Option('正确', 'correct'), new Option('部分正确', 'partial'),
        new Option('未答对', 'incorrect'));
      select.value = attempt.selfReview?.[index] || '';
      const reviewedIndex = index;
      select.onchange = () => queue(async () => {
        adopt((await practice('selfReview', { index: reviewedIndex, value: select.value })).attempt);
      });
      label.append(select);
      holder.append(label);
    }
  }
  if (!result && fields[savedField]) {
    fields[savedField].focus({preventScroll: true});
    if (selection) fields[savedField].setSelectionRange(...selection);
  }
  refreshModelQuestion();
  byId('wrong').hidden = !result?.rows.some(row => ['incorrect', 'unanswered'].includes(row));
}

async function tick() {
  if (document.hidden) return;
  if (!attempt || attempt.result || attempt.deadline === null) {
    byId('clock').textContent = '';
    return;
  }
  const seconds = Math.max(0, Math.ceil((attempt.deadline - Date.now()) / 1000));
  const label = `剩余 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  if (byId('clock').textContent !== label) byId('clock').textContent = label;
  if (!seconds && !ticking) {
    ticking = true;
    await queue(async () => {
      assistNode('assist-stop').click();
      adopt((await practice('deadline')).attempt);
      render();
    });
    ticking = false;
  }
}

function move(step) {
  inputVersion++;
  assistJob?.abort();
  invalidateModelQuestion();
  assistStatus('');
  void queue(async () => {
    const next = index + step;
    if (!attempt?.questions[next]) return;
    index = next;
    sessionStorage.setItem('practice-index:' + attempt.attemptId, String(index));
    render();
    byId("stem")?.focus();
    if (assistSettings) void assistQuestion();
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !attempt || attempt.result) return;
  void queue(async () => {
    const { attempt: updated } = await practice('open');
    if (!updated) return;
    const changed = updated.result || updated.drafts.some((draft, i) => draft.revision !== attempt.drafts[i].revision);
    adopt(updated);
    if (changed) { inputVersion++; assistJob?.abort(); invalidateModelQuestion(); render(); }
  });
});
byId('previous').onclick = () => move(-1);
byId('next').onclick = () => move(1);
byId('wrong').onclick = () => {
  const rows = attempt.result?.rows || [];
  for (let step = 1; step <= rows.length; step++) {
    const target = (index + step) % rows.length;
    if (['incorrect', 'unanswered'].includes(rows[target])) { move(target - index); break; }
  }
};
byId('resume-current').onclick = () => holder.querySelector('input, textarea, button')?.focus();
let historyPage = 0;
async function refreshHistory() {
  const { history, hasMore } = await practice('history', {page: historyPage});
  byId("history-prev").disabled = !historyPage;
  byId("history-next").disabled = !hasMore;
  byId('history').replaceChildren(...history.map(item => {
    const row = element('li');
    const link = element('a', `${item.count} 题 · ${item.ended ? '已交卷' : '进行中'} · ${item.created ? new Date(item.created).toLocaleString() : item.id.slice(0, 8)}`);
    link.href = 'practice.html#' + item.id;
    link.target = '_blank';
    link.rel = 'noopener';
    row.append(link);
    {
      const remove = element('button', item.ended ? '删除' : '放弃练习');
      remove.onclick = () => queue(async () => {
        if (!confirm(item.ended ? '删除这次已交卷练习？' : '放弃这次练习并删除草稿？')) return;
        await practice('delete', { attemptId: item.id, confirmed: true });
        if (item.id === attempt?.attemptId) { invalidateModelQuestion(); assistJob?.abort(); adopt(null); window.history.replaceState(null, '', location.pathname + location.search); render(); }
        await refreshHistory();
      });
      row.append(' ', remove);
    }
    return row;
  }));
  if (!history.length) byId('history').append(element('li', '暂无练习记录。'));
}
byId('history-prev').onclick = () => queue(async () => { historyPage = Math.max(0, historyPage - 1); await refreshHistory(); });
byId('history-next').onclick = () => queue(async () => { historyPage++; await refreshHistory(); });
byId('history-refresh').onclick = () => queue(refreshHistory);
byId('bank-import').onchange = event => {
  const input = event.currentTarget;
  const file = input.files[0];
  input.value = '';
  if (!file) return;
  void queue(async () => {
    await importBankFile(file, args => practice('bankImport', args), text => { status.textContent = text; });
  });
};
byId('submit').onclick = () => queue(async () => {
  assistNode('assist-stop').click();
  adopt((await practice('submit')).attempt);
  render();
  await refreshHistory();
});
byId('setup').onsubmit = event => {
  event.preventDefault();
  const options = Object.fromEntries(new FormData(event.currentTarget));
  if (attempt && !attempt.result && !confirm('开始新练习？当前练习可在最近练习中恢复。')) return;
  inputVersion++;
  assistJob?.abort();
  invalidateModelQuestion();
  void queue(async () => {
    assistNode('assist-stop').click();
    assistNode('authorize').checked = false;
    if (options.image?.size) {
      const file = options.image;
      if (file.size > 2200000 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
        throw new Error('图片需为 PNG、JPEG 或 WebP，且不超过 2.2 MB。');
      }
      const image = await createImageBitmap(file).catch(() => null);
      if (!image) throw new Error('无法解码该图片，请换用有效的 PNG、JPEG 或 WebP。');
      const pixels = image.width * image.height;
      image.close();
      if (!pixels || pixels > 16000000) throw new Error('图片尺寸过大，请裁剪到题目区域后重试。');
      options.image = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
    } else delete options.image;
    adopt((await practice('create', options)).attempt);
    index = 0;
    status.textContent = '练习已开始，草稿会自动保存。';
    render();
    await refreshHistory();
    void tick();
  });
};
void queue(async () => {
  adopt((await practice('open')).attempt);
  if (attempt) index = Math.min(attempt.questions.length - 1, Math.max(0, Number(sessionStorage.getItem('practice-index:' + attempt.attemptId)) || 0));
  status.textContent = attempt ? '已恢复练习。' : '导入本地题库后开始，或附加一张练习题图片。';
  render();
  await refreshHistory();
  void tick();
});
setInterval(tick, 500);
