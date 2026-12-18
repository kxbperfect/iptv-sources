// 从 GitHub 拉最新 2.txt，把自己 kxb.ccwu.cc 的代理源接在 hd.txt 末尾
// 用法: node merge-proxy.mjs [hd文件] [输出文件]
import fs from 'node:fs';
import path from 'node:path';

const SRC_API = 'https://api.github.com/repos/kxbperfect/kxb/contents/2.txt';
const DOMAIN = /kxb\.ccwu\.cc/i;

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

  // 2. 只留自己域名的条目
  const picked = text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && /^[^,]+,[a-z]+:\/\//i.test(l) && DOMAIN.test(l));

  if (picked.length === 0) {
    process.stderr.write('2.txt 里没找到 kxb.ccwu.cc 的条目，保持原样\n');
    return;
  }

  // 3. 读现有结果，按 URL 去重后追加
  const lines = fs.readFileSync(inFile, 'utf8').replace(/\r\n/g, '\n').split('\n').filter(Boolean);
  const seen = new Set(lines.map((l) => l.split(',').slice(1).join(',')));
  const added = [];
  for (const l of picked) {
    const u = l.split(',').slice(1).join(',');
    if (seen.has(u)) continue;
    seen.add(u);
    added.push(l);
  }

  const out = lines.concat(added);
  fs.writeFileSync(outFile, out.join('\n') + '\n', 'utf8');
  process.stderr.write(`合并完成：原有 ${lines.length} 条，追加代理源 ${added.length} 条，共 ${out.length} 条\n`);

  // 4. 顺带同步 m3u 版本
  if (outFile.endsWith('hd.txt')) {
    const m3u = ['#EXTM3U'];
    for (const l of out) {
      const i = l.indexOf(',');
      if (i <= 0) continue;
      m3u.push(`#EXTINF:-1,${l.slice(0, i)}`, l.slice(i + 1));
    }
    fs.writeFileSync(path.join(path.dirname(outFile), 'hd.m3u'), m3u.join('\n') + '\n', 'utf8');
  }
}

main().catch((e) => {
  process.stderr.write(`合并失败: ${e.message}\n`);
  process.exit(1);
});