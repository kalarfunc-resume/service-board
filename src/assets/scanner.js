'use strict';

/* ===== 研发资产扫描器（只读） =====
 * 三类编译期 / 能力资产，各自真源不同，统一在此聚合，ServiceBoard 不维护第二份清单：
 *   · 开发资产：扫 assetsRoot 下每个独立 git 仓库（UIKit / MetaProject 等），不靠服务卡反推；
 *   · Skills：projectsRoot 与 assetsRoot 两类根下的 skills/<id>/SKILL.md（含历史单数 skill/）
 *     与 .codebuddy/skills/<id>/SKILL.md 的 front matter；MetaProject 这类规约资产迁到
 *     {{ASSETS_ROOT}} 后仍能被收口，靠的就是同时扫 assetsRoot；
 *   · MCP：服务卡 mcp 声明的 tools 清单（只认声明，不靠扫目录猜）。
 *
 * 只遍历两个根的直接子目录下的固定位置：node_modules / .venv / venv / 镜像工作区里的副本
 * 一概不收，否则依赖包自带的 SKILL.md 会被误计为本公司资产。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = require('../core/root');
const catalog = require('../services/catalog');
// front matter 解析抽到独立模块，避免与发现器互相 require（见 frontmatter.js 顶部说明）
const { parseFrontMatter } = require('./frontmatter');

const EXCLUDE_DIRS = new Set([
  'node_modules', '.venv', 'venv', '.git', '.next', 'dist', 'build',
]);

/**
 * Skills：认 <project>/skills/<id>/SKILL.md（兼容历史单数 skill/）与
 * <project>/.codebuddy/skills/<id>/SKILL.md。前者是项目内建技能，后者是 CodeBuddy
 * 项目级技能；插件市场（.codebuddy/plugins）不算项目资产。
 */
/** 工程的技能根候选：config/app.json 的 board.capabilities.skills 声明优先，其后才是约定位。 */
function skillRelsOf(projectDir) {
  let caps = '';
  try {
    const app = JSON.parse(fs.readFileSync(path.join(projectDir, 'config', 'app.json'), 'utf8').replace(/^\uFEFF/, ''));
    const value = app && app.board && app.board.capabilities && app.board.capabilities.skills;
    caps = typeof value === 'string' && value.trim() ? value.trim().replace(/\\/g, '/') : '';
  } catch {
    // 没有 app.json / 坏 JSON：走约定扫描（维持旧行为），一个坏自述不该打断全局资产页
  }
  return caps ? [caps, 'skill', '.codebuddy/skills'] : ['skills', 'skill', '.codebuddy/skills'];
}

function scanSkills(root) {
  const items = [];
  const seen = new Set();
  let projects = [];
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return items;
  }
  for (const project of projects) {
    if (!project.isDirectory() || EXCLUDE_DIRS.has(project.name) || project.name.startsWith('.')) continue;
    // 清单声明的根优先；skill/ 单数是 MetaProject 这类规约仓库的历史写法，一并收口；同 id 只留第一处
    for (const [rel, source] of skillRelsOf(path.join(root, project.name)).map((item) => [
      item, item === '.codebuddy/skills' ? 'codebuddy' : 'project',
    ])) {
      const dir = path.join(root, project.name, rel);
      if (!fs.existsSync(dir)) continue;
      let children = [];
      try {
        children = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isDirectory() || EXCLUDE_DIRS.has(child.name)) continue;
        const file = path.join(dir, child.name, 'SKILL.md');
        if (!fs.existsSync(file)) continue;
        const id = `${project.name}/${child.name}`;
        if (seen.has(id)) continue;
        seen.add(id);
        let meta = {};
        try {
          meta = parseFrontMatter(fs.readFileSync(file, 'utf8')).meta;
        } catch {
          // 读不了就只留目录名，不让一个坏文件打断整次扫描
        }
        items.push({
          id,
          project: project.name,
          name: typeof meta.name === 'string' && meta.name ? meta.name : child.name,
          description: typeof meta.description === 'string' ? meta.description : '',
          version: typeof meta.version === 'string' ? meta.version : '',
          tools: Array.isArray(meta.tools) ? meta.tools : [],
          source,
          path: path.relative(root, file).split(path.sep).join('/'),
        });
      }
    }
  }
  items.sort((a, b) => a.project.localeCompare(b.project, 'zh') || a.name.localeCompare(b.name, 'zh'));
  return items;
}

/** 读取单个开发资产仓库的展示元信息：优先 package.json，没有就从 README 标题与首段引述取。 */
function readDevAssetMeta(dir) {
  const pkgFile = path.join(dir, 'package.json');
  const readmeFile = path.join(dir, 'README.md');
  let pkg = {};
  if (fs.existsSync(pkgFile)) {
    try {
      pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      // 坏 package.json 不打断扫描，退回 README
    }
  }
  let readme = '';
  if (fs.existsSync(readmeFile)) {
    try {
      readme = fs.readFileSync(readmeFile, 'utf8');
    } catch {
      // 同上
    }
  }
  const title = readme.match(/^#\s+(.+)$/m);
  const quote = [];
  for (const line of readme.split(/\r?\n/)) {
    if (/^>\s?/.test(line)) quote.push(line.replace(/^>\s?/, '').trim());
    else if (quote.length) break;
  }
  let type = '开发资产';
  if (fs.existsSync(path.join(dir, 'components'))) type = '组件库';
  else if (fs.existsSync(path.join(dir, 'docs', '01-structure')) || fs.existsSync(path.join(dir, 'skill'))) {
    type = '规约资产';
  }
  return {
    name: typeof pkg.name === 'string' && pkg.name ? pkg.name : (title ? title[1] : path.basename(dir)),
    version: typeof pkg.version === 'string' ? pkg.version : '',
    desc: typeof pkg.description === 'string' && pkg.description
      ? pkg.description : quote.join(' ').slice(0, 240),
    type,
  };
}

/**
 * 开发资产：扫 assetsRoot 下每个独立 git 仓库（UIKit / MetaProject 等），
 * 不再从服务卡反推——MetaProject 没有服务卡，从服务卡扫会永远漏掉它。
 * 服务卡 asset=true 的仓库额外带 serviceId / webUrl，供页面标注看板托管的静态站。
 */
function scanDevAssets(assetsRoot, list) {
  if (!assetsRoot || !fs.existsSync(assetsRoot)) return [];
  const items = [];
  for (const entry of fs.readdirSync(assetsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || EXCLUDE_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const dir = path.join(assetsRoot, entry.name);
    if (!fs.existsSync(path.join(dir, '.git'))) continue;
    const meta = readDevAssetMeta(dir);
    const card = list.find((service) => service.asset === true
      && service.workDir && path.resolve(service.workDir) === dir);
    items.push({
      id: entry.name,
      name: meta.name,
      type: meta.type,
      version: meta.version,
      desc: meta.desc,
      path: dir,
      serviceId: card ? card.id : '',
      webUrl: card ? card.webUrl : '',
    });
  }
  return items.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

/** MCP：消费归一化后的 service.mcp（真源在 data/assets/mcp.json），与覆盖表同口径。 */
function scanMcp(list) {
  return list
    .filter((service) => service.mcp && typeof service.mcp === 'object')
    .map((service) => {
      const mcp = service.mcp;
      const tools = Array.isArray(mcp.tools) ? mcp.tools : [];
      return {
        id: service.id,
        name: service.name,
        layer: service.layer || '',
        domain: service.domain || '',
        server: mcp.server || service.id,
        transport: mcp.transport || 'stdio',
        tools: tools.length,
        toolNames: tools,
        command: mcp.command || '',
        url: mcp.url || '',
        note: mcp.note || mcp.hint || '',
        workDir: service.workDir || '',
      };
    })
    .sort((a, b) => b.tools - a.tools || String(a.id).localeCompare(String(b.id)));
}

/** 聚合快照：页面与 API 共用同一份数据，避免两处各扫一遍口径漂移。 */
function snapshot() {
  const { config, list, issues } = catalog.services();
  const projectsRoot = config.projectsRoot || path.resolve(ROOT, '..');
  const assetsRoot = config.assetsRoot || '';
  const devAssets = scanDevAssets(assetsRoot, list);
  // 双根合并后按 id 去重：同一工程在两个根都有同名 skill 时只算一次
  const seen = new Set();
  const skills = [...scanSkills(projectsRoot), ...(assetsRoot ? scanSkills(assetsRoot) : [])]
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    });
  const mcp = scanMcp(list);
  return {
    generatedAt: new Date().toISOString(),
    projectsRoot,
    assetsRoot,
    devAssets,
    skills,
    mcp,
    totals: {
      devAssets: devAssets.length,
      skills: skills.length,
      skillProjects: new Set(skills.map((item) => item.project)).size,
      mcp: mcp.length,
      mcpTools: mcp.reduce((sum, item) => sum + item.tools, 0),
    },
    issues: issues || [],
  };
}

module.exports = { snapshot, scanSkills, scanDevAssets, scanMcp, parseFrontMatter };
