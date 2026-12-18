// 从 GitHub 拉最新 2.txt，把自己 kxb.ccwu.cc 的代理源按原分组接在 hd.txt 末尾
// 用法: node merge-proxy.mjs [hd文件] [输出文件]
import fs from 'node:fs';
import path from 'node:path';

const SRC_API = 'https://api.github.com/repos/kxbperfect/kxb/contents/2.txt';
const DOMAIN = /kxb\.ccwu\.cc/i;

// 这两个分组整组保留（里面是点播视频，不只 kxb 域名）
const KEEP_GROUPS = new Set(['🌃春晚现场👉全网', '韩国女团']);

const inFile = process.argv[2] || 'public/hd.txt';
const outFile = process.argv[3] || inFile;

async function main() {
  if (!fs.existsSync(inFile)) throw new Error(`找不到 ${inFile}，先跑 check-hd.mjs`);

  // 1. 通过 API 拉 2.txt（raw.githubusercontent.com 在部分网络下不可用）
  const res = await fetch(SRC_API, {
    headers: { 'User-Agent': 'iptv-hd-merge', Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`拉取 2.txt 失败: HTTP ${res.status}`);
  const j = await res.json();
  if (!j.content) throw new Error('2.txt 返回内容为空');
  const text = Buffer.from(j.content.replace(/\s/g, ''), 'base64').toString('utf8');

  // 2. 按 #genre# 分组，只留自己域名的条目，保留原始分组名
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
    process.stderr.write('2.txt 里没找到 kxb.ccwu.cc 的条目，保持原样\n');
    return;
  }

  // 3. 读现有结果，按 URL 去重后按分组追加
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
  process.stderr.write(`合并完成：原有 ${base.length} 条，追加 ${added} 条（${report.join(' / ')}）\n`);

  // 4. 同步 m3u 版本，保留 group-title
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
  process.stderr.write(`合并失败: ${e.message}\n`);
  process.exit(1);
});
