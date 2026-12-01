(() => {
  const panel = document.getElementById('study');
  const status = document.getElementById('study-feedback');
  const resources = document.getElementById('resource-list');
  const bookmarks = document.getElementById('bookmark-list');
  const bookmarkKey = 'courseBookmarks';
  const badge = panel.querySelector('.study-count');
  let busy = false;

  function attach(id, operation) {
    document.getElementById(id).addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      try {
        await operation();
      } catch {
        setText(status, status.dataset.error);
      } finally {
        busy = false;
      }
    });
  }

  function linkItem(label, url) {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.textContent = label;
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    item.append(link);
    return item;
  }

  async function savedBookmarks() {
    return (await chrome.storage.local.get(bookmarkKey))[bookmarkKey] || [];
  }

  async function showBookmarks() {
    const saved = await savedBookmarks();
    setText(badge, `已收藏 ${saved.length} 个`);
    bookmarks.replaceChildren(...saved.map(({ title, url }) => {
      const item = linkItem(title, url);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '移除';
      remove.setAttribute('aria-label', `移除收藏 ${title}`);
      remove.addEventListener('click', async () => {
        try {
          if (!(await send('bookmarkRemove', { url }))?.ok) throw new Error();
          await showBookmarks();
        } catch { setText(status, '无法移除收藏，请重试。'); }
      });
      item.append(remove);
      return item;
    }));
  }

  function download(name, type, content) {
    const href = URL.createObjectURL(new Blob([content], { type }));
    const anchor = document.createElement('a');
    anchor.href = href;
    anchor.download = name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(href), 30000);
  }

  function csvCell(value) {
    const text = String(value || '');
    const safe = /^[\s\uFEFF]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text) ? "'" + text : text;
    return '"' + safe.replaceAll('"', '""') + '"';
  }

  const htmlText = value => String(value).replace(/[&<>]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]);
  const markdownText = value => htmlText(value).replace(/[\\`*_{}\[\]()!|#]/g, '\\$&');

  function exportText(questions, format) {
    const rows = questions.map((question, index) => ({
      number: index + 1,
      stem: question.rawStem || question.stem,
      choices: question.options.map(option => `${option.key}. ${option.text}`),
      fields: [question.correct && `正确答案：${question.correct}`, question.analysis && `解析：${question.analysis}`].filter(Boolean),
      correct: question.correct,
      analysis: question.analysis
    }));
    if (format === 'csv') {
      return '\uFEFF' + [['序号', '题干', '选项', '正确答案', '解析'], ...rows.map(row =>
        [row.number, row.stem, row.choices.join('\n'), row.correct, row.analysis]
      )].map(row => row.map(csvCell).join(',')).join('\r\n');
    }
    if (format === 'doc') {
      return '<!doctype html><html><head><meta charset="utf-8"><title>学习通复习题目</title></head><body>' +
        rows.map(row => `<h2>${row.number}. ${htmlText(row.stem)}</h2>` +
          [...row.choices, ...row.fields].map(value => `<p>${htmlText(value).replaceAll('\n', '<br>')}</p>`).join('')
        ).join('') + '</body></html>';
    }
    const markdown = format === 'md';
    const escape = markdown ? markdownText : value => value;
    return rows.map(row => [
      `${markdown ? '## ' : ''}${row.number}. ${escape(row.stem)}`,
      ...row.choices.map(value => `${markdown ? '- ' : ''}${escape(value)}`),
      ...row.fields.map(escape)
    ].join('\n')).join('\n\n');
  }

  attach('find-resources', async () => {
    const result = await send('studyRead');
    if (!result?.ok) throw new Error();
    resources.replaceChildren(...result.resources.map(item => linkItem(item.name, item.url)));
    setText(status, (result.resources.length ? `找到 ${result.resources.length} 个可见文件链接。` : '未找到可见文件链接。') +
      (result.missingFrames ? `${result.missingFrames} 个框架未响应，结果可能不完整。` : ''));
  });
  attach('save-bookmark', async () => {
    const result = await send('bookmarkSave');
    if (!result?.ok) {
      setText(status, '请先打开课程或章节页面。');
      return;
    }
    await showBookmarks();
    setText(status, '已收藏当前章节。');
  });
  attach('export-review', async () => {
    const result = await send('reviewExport');
    if (!result?.ok) throw new Error();
    if (!result.questions.length) {
      setText(status, result.missingFrames ? `${result.missingFrames} 个框架未响应，请刷新后重试。` : status.dataset.empty);
      return;
    }
    const format = document.getElementById('export-format').value;
    setText(badge, `可导出 ${result.questions.length} 题`);
    const types = { md: 'text/markdown', csv: 'text/csv', txt: 'text/plain', doc: 'application/msword' };
    download(`学习通复习题目.${format}`, types[format] + ';charset=utf-8', exportText(result.questions, format));
    setText(status, `已导出 ${result.questions.length} 题，${result.questions.filter(question => !question.correct).length} 题无公开参考答案。` +
      (result.missingFrames ? `${result.missingFrames} 个框架未响应。` : ''));
  });
  attach('export-diagnostics', async () => {
    const result = await send('status');
    if (!result?.course) {
      setText(status, status.dataset.chapter);
      return;
    }
    const report = { version: chrome.runtime.getManifest().version, time: new Date().toISOString(),
      detection: result.detection,
      settings: result.config && { rate: result.config.rate, continuous: result.config.continuous,
        autoNext: result.config.autoNext, resume: result.config.resume, mute: result.config.mute },
      media: result.video && { kind: result.video.kind, time: result.video.time, duration: result.video.duration,
        rate: result.video.rate, paused: result.video.paused, buffering: result.video.buffering,
        ended: result.video.ended, error: result.video.error },
      count: result.count, endedCount: result.endedCount,
      frames: result.frames?.map(({ frameId, ok, ready, next }) => ({ frameId, ok, ready, next })),
      errors: result.errors?.map(({ time, type, reason }) => ({ time, type, reason })),
      pdf: result.taskPoints?.map(({ completed, reader, progress }) => ({
        completed, controllable: Boolean(reader), state: progress?.state, page: progress?.page
      })) };
    download('学习通播放诊断.json', 'application/json', JSON.stringify(report, null, 2));
    setText(status, status.dataset.diagnostics);
  });
  attach('export-bank', async () => {
    const result = await send('reviewExport');
    if (!result?.ok) throw new Error();
    const entries = result.questions.flatMap(question => {
      const text = question.correct?.trim();
      if (!text) return [];
      const base = { stem: question.rawStem || question.stem, type: question.type, source: '学习通页面公开参考答案' };
      if (question.type === 'short') return [{ ...base, text }];
      if (question.type === 'fill') {
        const blanks = question.blanks === 1 ? [text] : text.split(/\s*(?:[|｜；;]|\r?\n)\s*/).filter(Boolean);
        return blanks.length === question.blanks ? [{ ...base, blanks }] : [];
      }
      if (question.type === 'judge') {
        const choice = /^(?:a|对|正确|true|√)$/i.test(text) ? ['正确'] :
          /^(?:b|错|错误|false|×)$/i.test(text) ? ['错误'] : null;
        return choice ? [{ ...base, choice }] : [];
      }
      if (!['single', 'multiple'].includes(question.type) || !question.options.length) return [];
      const exact = question.options.find(option => option.text.trim() === text);
      const compact = text.replace(/[\s,，、;；]/g, '').toUpperCase();
      const choice = exact ? [exact.key] : /^[A-Z]+$/.test(compact) ? [...compact] : [];
      if (!choice.length || (question.type === 'single' && choice.length !== 1) || new Set(choice).size !== choice.length ||
        !choice.every(key => question.options.some(option => option.key === key))) return [];
      return [{ ...base, options: question.options, choice }];
    });
    if (!entries.length) { setText(status, '没有能转换为题库的公开参考答案。'); return; }
    download('学习通复习题库.json', 'application/json', JSON.stringify({ version: 1, entries }, null, 2));
    setText(status, `已导出 ${entries.length} 条，跳过 ${result.questions.length - entries.length} 条无公开或无法转换答案的题目。`);
  });
  attach('export-captions', async () => {
    const result = await send('captionExport');
    if (!result?.cues?.length) {
      const hint = { disconnected: '播放器未连接，请刷新章节。', none: '当前媒体没有字幕轨。',
        select: '请先在播放器选择要导出的字幕轨。', unloaded: '当前字幕未加载或没有有效条目。' };
      setText(status, hint[result?.reason] || status.dataset.captions);
      return;
    }
    const timestamp = seconds => {
      const milliseconds = Math.round(seconds * 1000);
      const parts = [Math.floor(milliseconds / 3600000), Math.floor(milliseconds / 60000) % 60,
        Math.floor(milliseconds / 1000) % 60];
      return parts.map(part => String(part).padStart(2, '0')).join(':') +
        '.' + String(milliseconds % 1000).padStart(3, '0');
    };
    const content = result.cues.map(({ start, end, text }) =>
      `${timestamp(start)} --> ${timestamp(end)}\n${text.trim().replaceAll('\r', '').replace(/\n\s*\n/g, '\n').replaceAll('-->', '→')}`
    ).join('\n\n');
    download('学习通字幕.vtt', 'text/vtt;charset=utf-8', 'WEBVTT\n\n' + content + '\n');
    setText(status, `已导出 ${result.label || '字幕轨'}（${result.language || '语言未知'}）共 ${result.cues.length} 条。`);
  });
  showBookmarks().catch(() => {});
})();
