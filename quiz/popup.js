(() => {
  const input = document.getElementById('bank');
  const preview = document.getElementById('preview');
  const status = document.getElementById('quiz-status');
  const list = document.getElementById('quiz-results');
  const badge = document.querySelector('.bank-count');
  const bankCount = count => setText(badge, `已装 ${count} 条`);
  chrome.storage.local.get('quizBank').then(data => bankCount(data.quizBank?.length || 0)).catch(() => {});

  async function run(action) {
    if (preview.disabled) return;
    input.disabled = preview.disabled = true;
    try {
      await action();
    } catch {
      setText(status, status.dataset.error);
    } finally {
      input.disabled = preview.disabled = false;
    }
  }

  function clearResults() {
    list.replaceChildren();
    list.hidden = true;
  }

  input.addEventListener('change', () => run(async () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return;
    clearResults();
    let result;
    try { result = await importBankFile(file, args => send('bankImport', args), text => setText(status, text)); }
    catch (error) { setText(status, error.message); return; }
    if (result?.ok) bankCount(result.count);
  }));

  preview.addEventListener('click', () => run(async () => {
    clearResults();
    setText(status, status.dataset.matching);
    const result = await send('quizPreview');
    if (!result?.ok) {
      setText(status, result?.reason === 'bank' ? '请先导入本地题库。' : '读取失败，请刷新题目页面后重试。');
      return;
    }
    const matchCount = result.matches.length;
    setText(status, result.total ?
      `识别 ${result.total} 题，精确匹配 ${matchCount} 题。可查看参考结果。` :
      !result.responded && result.missingFrames ? '题目框架未响应，请刷新后重试。' : '当前页面未识别到可见题目。');
    if (result.missingFrames) status.append(` 有 ${result.missingFrames} 个框架未响应。`);
    if (result.lossyEntries) status.append(` 有 ${result.lossyEntries} 条旧记录缺少原始题干，请重新导入或手动核对。`);
    for (const conflict of result.conflicts || []) {
      const item = document.createElement('li');
      item.textContent = `参考答案冲突 · ${conflict.stem} · ${conflict.sources.join('、')}`;
      list.append(item);
    }
    if (list.children.length) list.hidden = false;
    if (!matchCount) return;
    for (const match of result.matches) {
      const item = document.createElement('li');
      const answer = document.createElement('strong');
      const label = document.createElement('span');
      label.className = 'badge';
      label.textContent = ({ single:'单选', multiple:'多选', judge:'判断', fill:'填空', short:'简答' })[match.type] || '题目';
      const source = label.cloneNode();
      source.textContent = '精确';
      answer.textContent = match.answer || '';
      item.append(label, source, match.stem, answer);
      list.append(item);
    }
    list.hidden = false;
  }));

})();
