function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let line = 1, rowLine = 1;
  let row = [];
  let cell = '';
  let quoted = false;
  let closed = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (char === '"') {
        quoted = false;
        closed = true;
      } else {
        cell += char;
        if (char === '\n' || (char === '\r' && text[i + 1] !== '\n')) line++;
      }
    } else if (char === ',' || char === '\r' || char === '\n') {
      row.push(cell);
      cell = '';
      closed = false;
      if (char !== ',') {
        if (char === '\r' && text[i + 1] === '\n') i++;
        if (row.some(value => value.trim())) rows.push({ fields: row, line: rowLine });
        row = [];
        rowLine = ++line;
      }
    } else if (char === '"' && !cell && !closed) {
      quoted = true;
    } else {
      if (closed || char === '"') throw new Error(`CSV 第 ${line} 行引号格式错误。`);
      cell += char;
    }
  }
  if (quoted) throw new Error(`CSV 第 ${rowLine} 行的引号未关闭。`);
  if ([...row, cell].some(value => value.trim())) rows.push({ fields: [...row, cell], line: rowLine });
  const header = rows.shift();
  const headers = (header?.fields || []).map(name => name.trim().toLowerCase());
  const names = headers.filter(Boolean);
  if (!headers.includes('stem') || !headers.includes('type') || new Set(names).size !== names.length) {
    throw new Error(`CSV 第 ${header?.line || 1} 行须有唯一的 stem 和 type 表头，且不能有重复表头。`);
  }
  return rows.map(({ fields, line: number }) => {
    if (fields.some((value, index) => !headers[index] && value.trim())) throw new Error(`CSV 第 ${number} 行有无表头的非空字段。`);
    if (fields.length <= Math.max(headers.indexOf('stem'), headers.indexOf('type'))) throw new Error(`CSV 第 ${number} 行缺少必填字段。`);
    const entry = Object.fromEntries(headers.flatMap((name, index) => name ? [[name, fields[index] || '']] : []));
    for (const key of ['choice', 'blanks']) {
      if (entry[key]) entry[key] = entry[key].split('|').map(value => value.trim());
    }
    if (entry.options) entry.options = entry.options.split('|').map(value => value.trim());
    entry.importLine = number;
    if (entry.casesensitive) entry.caseSensitive = entry.casesensitive;
    return entry;
  });
}

async function readBankFile(file) {
  if (file.size > 8 * 1024 * 1024) throw new Error('请选择不超过 8 MB 的题库。');
  const text = await file.text();
  if (/\.csv$/i.test(file.name)) return parseCsv(text);
  try { return JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error('无法读取题库，请检查文件格式或 CSV 表头。'); }
}

async function importBankFile(file, request, feedback) {
  feedback('正在读取和预检题库…');
  const bank = await readBankFile(file);
  const preview = await request({ bank });
  const issues = preview?.issues?.length ? '。请核对 ' + preview.issues.join('、') : '';
  if (!preview?.ok) throw new Error(preview?.reason === 'previewQuota' ? '预检空间不足，请缩小文件' : preview?.reason === 'previewStorage' ? '无法保存导入预检，请重试' : '题库没有可导入的有效条目' + issues);
  const summary = `有效 ${preview.count} 条，跳过 ${preview.skipped} 条，冲突 ${preview.conflicts} 组`;
  if (!confirm(summary + issues + '。确认替换现有题库？已开始的练习保留快照。')) {
    feedback('已取消导入，原题库仍可使用。');
    return;
  }
  const result = await request({ importId: preview.importId });
  if (!result?.ok) throw new Error(result?.reason === 'quota' ? '题库超过存储配额，请缩小文件后重试。' :
    result?.reason === 'stale' ? '预检已过期，请重新选择文件。' : '题库写入失败，原题库仍可使用。');
  feedback('已替换题库。' + summary + '。');
  return result;
}
