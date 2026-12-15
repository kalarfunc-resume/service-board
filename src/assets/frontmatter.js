'use strict';

/* ===== SKILL.md front matter 的极简解析（零依赖） =====
 * 只认 name / description / version / tools 四种写法：
 *   key: value、key: [a, b]、key: 换行 + `- item`。
 * 抽成独立模块是为了打断 scanner → catalog → contract → capabilities → discover 的环：
 * 扫描器与发现器都从这里取解析函数，谁也不必 require 谁。
 */
function parseValue(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return '';
  if (value.startsWith('[') && value.endsWith(']')) {
    return value.slice(1, -1)
      .split(',')
      .map((item) => item.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean);
  }
  return value.replace(/^["']|["']$/g, '');
}

function parseFrontMatter(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const lines = src.split(/\r?\n/);
  if ((lines[0] || '').trim() !== '---') return { meta: {} };
  const meta = {};
  let key = null;
  let end = lines.length;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '---') { end = i; break; }
    const match = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (match) {
      key = match[1];
      meta[key] = parseValue(match[2]);
    } else if (key && /^\s+-\s+/.test(line)) {
      const item = line.replace(/^\s+-\s+/, '').trim().replace(/^["']|["']$/g, '');
      if (item) {
        if (!Array.isArray(meta[key])) meta[key] = [];
        meta[key].push(item);
      }
    }
  }
  return { meta, body: lines.slice(end + 1).join('\n') };
}

module.exports = { parseFrontMatter, parseValue };
