// 从 kxb 仓库拉最新 2.txt，把自己 kxb.ccwu.cc 的代理源按原分组接在 hd.txt 末尾
// 用法: node merge-proxy.mjs [hd文件] [输出文件]
//
// 【2026-12-27 修复】
// 1) 原来只用 api.github.com 匿名拉 2.txt，Actions 跑在共享 IP 上，匿名额度 60 次/小时
//    很容易被别的用户用完，返回 403，脚本直接 exit 1，后面的“发布”步骤就被跳过，
//    站点于是停在旧内容。现在改成先走 raw.githubusercontent.com（不占 API 额度），
//    再退到 jsDelivr，最后才用 API（有 GITHUB_TOKEN 就带上，5000 次/小时）。
// 2) 三条远程来源全挂时，退回仓库里的 own-sources.txt（只含自己域名的代理源，
//    由 2.txt 生成），保证末尾那批代理源不会凭空消失。
// 3) 连兜底文件都没有时，只打警告、保持 hd.txt 原样、照常发布，不再拖垮整次更新。
//    只有“hd.txt 不存在”“写文件失败”这种真问题才反过来报错退出。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DOMAIN = /kxb\.ccwu\.cc/i;

// 这两个分组整组保留（里面是点播视频，不只 kxb 域名）
const KEEP_GROUPS = new Set(['🌃春晚现场👉全网', '韩国女团']);

const inFile = process.argv[2] || 'public/hd.txt';
const outFile = process.argv[3] || inFile;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FALLBACK = path.join(HERE, 'own-sources.txt');

// 依次尝试的来源（前两个是纯文本 CDN，不消耗 GitHub API 额度）
const SOURCES = [
  { name: 'raw.githubusercontent.com', url: 'https://raw.githubusercontent.com/kxbperfect/kxb/main/2.txt', kind: 'text' },
  { name: 'cdn.jsdelivr.net', url: 'https://cdn.jsdelivr.net/gh/kxbperfect/kxb@main/2.txt', kind: 'text' },
  { name: 'api.github.com', url: 'https://api.github.com/repos/kxbperfect/kxb/contents/2.txt', kind: 'api' },
];

const log = (m) => process.stderr.write(m + '\n');

async function load2txt() {
  const errors = [];
  for (const src of SOURCES) {
    const headers = { 'User-Agent': 'iptv-hd-merge' };
    if (src.kind === 'api') {
      headers.Accept = 'application/vnd.github+json';
      if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    }
    try {
      const res = await fetch(src.url, { headers, signal: AbortSignal.timeout(30000), redirect: 'follow' });
      if (!res.ok) {
        errors.push(`${src.name}: HTTP ${res.status}`);
        continue;
      }
      let text = '';
      if (src.kind === 'api') {
        const j = await res.json();
        if (!j || !j.content) {
          errors.push(`${src.name}: 返回内容为空`);
          continue;
        }
        text = Buffer.from(String(j.content).replace(/\s/g, ''), 'base64').toString('utf8');
      } else {
        text = await res.text();
      }
      if (!text.trim()) {
        errors.push(`${src.name}: 内容为空`);
        continue;
      }
      log(`2.txt 来源：${src.name}（${text.length} 字符）`);
      return text;
    } catch (e) {
      errors.push(`${src.name}: ${e.message}`);
    }
  }
  throw new Error(`所有来源都失败 → ${errors.join(' | ')}`);
}

async function main() {
  if (!fs.existsSync(inFile)) throw new Error(`找不到 ${inFile}，先跑 check-hd.mjs`);

  let text;
  try {
    text = await load2txt();
  } catch (e) {
    if (fs.existsSync(FALLBACK)) {
      text = fs.readFileSync(FALLBACK, 'utf8');
      log(`⚠️ 远程取 2.txt 全部失败，改用仓库内置 own-sources.txt 兜底`);
      log(`   原因：${e.message}`);
      if (!text.trim()) text = '';
    } else {
      // 只影响末尾追加的代理源，不该拖垮整次更新
      log(`⚠️ 跳过代理源合并：${e.message}`);
      log('仓库里也没有 own-sources.txt 兜底文件，hd.txt 保持原样，继续发布');
      return;
    }
    if (!text) {
      log('⚠️ own-sources.txt 是空的，跳过代理源合并，继续发布');
      return;
    }
  }

  // 按 #genre# 分组，只留自己域名的条目，保留原始分组名
  const groups = [];
  let cur = null;
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const l = raw.trim();
    if (!l) continue;
    if (l.endsWith('#genre#')) {
      const name = l.slice(0, -7).replace(/[,\s]+$/, '').trim() || '未分类';
      cur = { name, lines: [] };
      groups.push(cur);
      continue;
    }
    if (/^[^,]+,[a-z]+:\/\//i.test(l) && (DOMAIN.test(l) || (cur && KEEP_GROUPS.has(cur.name)))) {
      if (!cur) {
        cur = { name: '我的代理', lines: [] };
        groups.push(cur);
      }
      cur.lines.push(l);
    }
  }
  const kept = groups.filter((g) => g.lines.length > 0);
  const total = kept.reduce((n, g) => n + g.lines.length, 0);
  if (total === 0) {
    log('2.txt 里没找到 kxb.ccwu.cc 的条目，保持原样');
    return;
  }

  // 读现有结果，按 URL 去重后按分组追加
  const base = fs.readFileSync(inFile, 'utf8').replace(/\r\n/g, '\n').split('\n').filter(Boolean);
  const seen = new Set();
  for (const l of base) {
    if (l.includes(',')) seen.add(l.split(',').slice(1).join(','));
  }

  const out = base.slice();
  let added = 0;
  const report = [];
  for (const g of kept) {
    const fresh = g.lines.filter((l) => !seen.has(l.split(',').slice(1).join(',')));
    if (fresh.length === 0) continue;
    out.push('', `${g.name},#genre#`);
    for (const l of fresh) {
      seen.add(l.split(',').slice(1).join(','));
      out.push(l);
      added++;
    }
    report.push(`${g.name}:${fresh.length}`);
  }

  fs.writeFileSync(outFile, out.join('\n') + '\n', 'utf8');
  log(`合并完成：原有 ${base.length} 条，追加 ${added} 条（${report.join(' / ')}）`);

  // 同步 m3u 版本，保留 group-title
  if (outFile.endsWith('hd.txt')) {
    const m3u = ['#EXTM3U'];
    let group = '';
    for (const l of out) {
      if (!l) continue;
      if (l.endsWith('#genre#')) {
        group = l.slice(0, -7).replace(/[,\s]+$/, '').trim();
        continue;
      }
      const i = l.indexOf(',');
      if (i <= 0) continue;
      const attrs = group ? ` group-title="${group}"` : '';
      m3u.push(`#EXTINF:-1${attrs},${l.slice(0, i)}`, l.slice(i + 1));
    }
    fs.writeFileSync(path.join(path.dirname(outFile), 'hd.m3u'), m3u.join('\n') + '\n', 'utf8');
  }
}

main().catch((e) => {
  log(`合并失败: ${e.message}`);
  process.exit(1);
});
