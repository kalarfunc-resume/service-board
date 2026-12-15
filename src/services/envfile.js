'use strict';

/** .env 读写：保留注释与顺序，只改目标 key；写入前备份，写临时文件再替换。 */
const fs = require('node:fs');
const path = require('node:path');

const ENCODING = 'utf8';

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function linePattern(key) {
  return new RegExp(`^(\\s*)${escapeRegExp(key)}\\s*=\\s*(.*)$`);
}

function unquote(value) {
  const trimmed = String(value ?? '').trim();
  if (trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0]) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** 读取 key 的原始值，文件或 key 不存在返回 null。 */
function readValue(file, key) {
  let text;
  try {
    text = fs.readFileSync(file, ENCODING);
  } catch {
    return null;
  }
  const pattern = linePattern(key);
  for (const line of text.split(/\r?\n/)) {
    const match = pattern.exec(line);
    if (match) return unquote(match[2]);
  }
  return null;
}

function readNumber(file, key, fallback) {
  const raw = readValue(file, key);
  if (raw === null || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * 写入 key=value。文件不存在则创建；key 不存在则追加到末尾。
 * 返回 { changed, backup }。
 */
function writeValue(file, key, value) {
  let original = '';
  let exists = true;
  try {
    original = fs.readFileSync(file, ENCODING);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    exists = false;
  }

  const normalized = String(value).replace(/[\r\n]/g, '').trim();
  const pattern = linePattern(key);
  const lines = exists ? original.split(/\r?\n/) : [];
  let changed = false;

  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index]);
    if (!match) continue;
    if (unquote(match[2]) === normalized) return { changed: false, backup: null };
    lines[index] = `${match[1]}${key}=${normalized}`;
    changed = true;
    break;
  }

  if (!changed) {
    if (lines.length && lines.at(-1) === '') lines.pop();
    lines.push(`${key}=${normalized}`);
    lines.push('');
    changed = true;
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup = null;
  if (exists) {
    backup = `${file}.bak`;
    fs.writeFileSync(backup, original, ENCODING);
  }
  const temp = `${file}.tmp`;
  fs.writeFileSync(temp, lines.join('\n'), ENCODING);
  fs.renameSync(temp, file);
  return { changed: true, backup };
}

module.exports = { readValue, readNumber, writeValue };
