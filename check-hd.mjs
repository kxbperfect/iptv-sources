#!/usr/bin/env node
/**
 * check-hd.mjs — IPTV 源硬检测
 *
 * 读播放列表（本地 m3u 目录，或 --url 指定的地址），逐条测试：
 *   1. 能不能真的打开（HTTP 200/206，不是 HTML 错误页）
 *   2. 清晰度：m3u8 里的 RESOLUTION，或直接下第一个分片解析 H.264 SPS
 *
 * 只保留 4K / 1080P / 720P，输出成 APTV 能直接读的 TXT。
 *
 * 用法：
 *   node check-hd.mjs                       # 读 ./m3u/*.m3u，写 public/hd.txt
 *   node check-hd.mjs m3u public/hd.txt     # 指定输入目录和输出文件
 *   node check-hd.mjs --url <播放列表地址> <输出文件>
 *
 * 环境变量：
 *   CHECK_TIMEOUT   单条超时毫秒，默认 8000
 *   CHECK_PARALLEL  并发数，默认 60
 */
import fs from 'node:fs';
import path from 'node:path';

const TIMEOUT = Number(process.env.CHECK_TIMEOUT || 8000);
const PARALLEL = Number(process.env.CHECK_PARALLEL || 60);
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const KEEP = new Set(['4K', '1080P', '720P']);

// ---------------- H.264 SPS 解析 ----------------
class BitReader {
  constructor(buf, start) {
    this.buf = buf;
    this.pos = start;
    this.bit = 0;
  }
  readBit() {
    if (this.pos >= this.buf.length) return 0;
    const v = (this.buf[this.pos] >> (7 - this.bit)) & 1;
    if (++this.bit === 8) {
      this.bit = 0;
      this.pos++;
    }
    return v;
  }
  skipBits(n) {
    for (let i = 0; i < n; i++) this.readBit();
  }
  readUE() {
    let zeros = 0;
    while (zeros < 32 && this.readBit() === 0) zeros++;
    if (zeros >= 32) return 0;
    let v = 1;
    for (let i = 0; i < zeros; i++) v = (v << 1) | this.readBit();
    return v - 1;
  }
  readSE() {
    const ue = this.readUE();
    return (ue & 1) === 1 ? (ue + 1) / 2 : -(ue / 2);
  }
}

// 去掉 H.264 的 00 00 03 防竞争字节
function unescape(src, start, len) {
  const out = [];
  let zeros = 0;
  for (let i = start; i < start + len && i < src.length; i++) {
    const b = src[i];
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    out.push(b);
    if (b === 0) zeros++;
    else zeros = 0;
  }
  return Buffer.from(out);
}

function mapByHeight(h) {
  if (h >= 2000) return '4K';
  if (h >= 1000) return '1080P';
  if (h >= 700) return '720P';
  if (h >= 550) return '576P';
  if (h >= 400) return '480P';
  if (h >= 300) return '360P';
  if (h > 0) return '低清';
  return '';
}

const HIGH_PROFILES = new Set([100, 110, 122, 144, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);

// 从 TS 分片里找 SPS(0x67)，解出真实宽高
function parseTsResolution(data) {
  for (let i = 0; i + 9 < data.length; i++) {
    let nal = -1;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) nal = i + 3;
    else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) nal = i + 4;
    if (nal < 0 || nal >= data.length) continue;
    if ((data[nal] & 0x1f) !== 7) continue;

    const sps = unescape(data, nal + 1, Math.min(96, data.length - nal - 1));
    if (sps.length < 4) continue;
    const profile = sps[0];
    const r = new BitReader(sps, 3);
    try {
      r.readUE(); // seq_parameter_set_id
      if (HIGH_PROFILES.has(profile)) {
        const chroma = r.readUE();
        if (chroma === 3) r.readBit();
        r.readUE();
        r.readUE();
        r.readBit();
        if (r.readBit() === 1) {
          const cnt = chroma !== 3 ? 8 : 12;
          for (let k = 0; k < cnt; k++) {
            if (r.readBit() === 1) {
              const size = k < 6 ? 16 : 64;
              let last = 8,
                next = 8;
              for (let j = 0; j < size; j++) {
                if (next !== 0) next = (last + r.readSE() + 256) % 256;
                if (next !== 0) last = next;
              }
            }
          }
        }
      }
      r.readUE(); // log2_max_frame_num_minus4
      const pocType = r.readUE();
      if (pocType === 0) r.readUE();
      else if (pocType === 1) {
        r.readBit();
        r.readSE();
        r.readSE();
        const n = r.readUE();
        for (let k = 0; k < n; k++) r.readSE();
      }
      r.readUE(); // max_num_ref_frames
      r.readBit(); // gaps_in_frame_num
      const wMbs = r.readUE() + 1;
      const hMap = r.readUE() + 1;
      const frameOnly = r.readBit();
      const width = wMbs * 16;
      const height = hMap * 16 * (2 - frameOnly);
      if (width > 0 && height > 0 && width < 8000 && height < 5000) return mapByHeight(height);
    } catch {
      /* 继续找下一个 SPS */
    }
  }
  return '';
}

// ---------------- 播放列表处理 ----------------
function parseResolution(text) {
  let best = 0;
  const re = /RESOLUTION\s*=\s*(\d+)\s*[xX]\s*(\d+)/g;
  let m;
  while ((m = re.exec(text))) {
    const h = parseInt(m[2], 10);
    if (h > best) best = h;
  }
  return mapByHeight(best);
}

function isSegmentList(text) {
  return /\.ts\b/i.test(text) || /\.m4s\b/i.test(text) || /\.aac\b/i.test(text);
}

function pickFirstSegment(playlist, baseUrl) {
  const lines = playlist.replace(/\r\n/g, '\n').split('\n');
  for (const raw of lines) {
    const l = raw.trim();
    if (!l || l[0] === '#') continue;
    if (/^https?:\/\//i.test(l)) return l;
    // 相对路径按目录字符串拼接，避免 URL 解析把多级 ? 弄坏
    const qm = baseUrl.indexOf('?');
    const noQuery = qm > 0 ? baseUrl.slice(0, qm) : baseUrl;
    const slash = noQuery.lastIndexOf('/');
    const dir = slash > 0 ? noQuery.slice(0, slash + 1) : noQuery;
    return dir + l;
  }
  return null;
}

function parseM3u(text) {
  const out = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const comma = line.lastIndexOf(',');
      const name = comma >= 0 && comma < line.length - 1 ? line.slice(comma + 1).trim() : '';
      let group = '';
      const gi = line.indexOf('group-title="');
      if (gi >= 0) {
        const s = gi + 13;
        const e = line.indexOf('"', s);
        if (e > s) group = line.slice(s, e).trim();
      }
      pending = { name, group };
      continue;
    }
    if (line[0] === '#') continue;
    if (pending && /^(https?|rtmp|rtsp):\/\//i.test(line)) {
      out.push({ name: pending.name, group: pending.group, url: line });
    }
    pending = null;
  }
  return out;
}

function parseTxt(text) {
  const out = [];
  let group = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^\uFEFF/, '');
    if (!line || line.startsWith('#')) continue;
    if (line.endsWith('#genre#')) {
      const g = line.lastIndexOf(',');
      group = g > 0 ? line.slice(0, g).trim() : '';
      continue;
    }
    const comma = line.indexOf(',');
    if (comma <= 0) continue;
    const name = line.slice(0, comma).trim();
    let rest = line.slice(comma + 1).trim();
    let extra = '';
    const p = rest.indexOf('|');
    if (p > 0) {
      extra = rest.slice(p + 1);
      rest = rest.slice(0, p);
    }
    if (!/^(https?|rtmp|rtsp):\/\//i.test(rest)) continue;
    out.push({ name, group, url: rest, extra });
  }
  return out;
}

function parsePlaylistFile(file) {
  const text = fs.readFileSync(file, 'utf8');
  return file.toLowerCase().endsWith('.m3u') ? parseM3u(text) : parseTxt(text);
}

// ---------------- 网络请求 ----------------
// 双层超时：AbortController + 独立计时器兜底，避免 DNS/连接卡死把整批拖住
async function withHardTimeout(fn, timeout) {
  const ctl = new AbortController();
  let hardTimer;
  const guard = new Promise((_, rej) => {
    hardTimer = setTimeout(() => {
      try {
        ctl.abort();
      } catch {
        /* ignore */
      }
      rej(new Error('HARD_TIMEOUT'));
    }, timeout + 2000);
  });
  const softTimer = setTimeout(() => {
    try {
      ctl.abort();
    } catch {
      /* ignore */
    }
  }, timeout);
  try {
    return await Promise.race([fn(ctl.signal), guard]);
  } finally {
    clearTimeout(softTimer);
    clearTimeout(hardTimer);
  }
}

// 取响应头和最多 maxBytes 的正文
async function fetchBuffer(url, opts = {}, timeout = TIMEOUT, maxBytes = 262144) {
  return withHardTimeout(async (signal) => {
    const r = await fetch(url, { ...opts, redirect: 'follow', signal });
    let buf = Buffer.alloc(0);
    try {
      const ab = await r.arrayBuffer();
      buf = Buffer.from(ab).subarray(0, maxBytes);
    } catch {
      /* 读体失败按空处理 */
    }
    return { ok: r.ok, status: r.status, ct: (r.headers.get('content-type') || '').toLowerCase(), buf };
  }, timeout);
}

async function fetchText(url, timeout = TIMEOUT) {
  try {
    const r = await fetchBuffer(url, { headers: { 'User-Agent': UA } }, timeout, 4 * 1024 * 1024);
    if (!r.ok && r.status !== 206) return null;
    return r.buf.toString('utf8');
  } catch {
    return null;
  }
}

async function probeSegment(segUrl) {
  try {
    const r = await fetchBuffer(
      segUrl,
      { headers: { 'User-Agent': UA, Range: 'bytes=0-262143' } },
      Math.max(4000, TIMEOUT),
      262144,
    );
    if (!r.ok && r.status !== 206) return '';
    return parseTsResolution(r.buf);
  } catch {
    return '';
  }
}

async function checkOne(ch) {
  const t0 = Date.now();
  try {
    const r = await fetchBuffer(
      ch.url,
      { headers: { 'User-Agent': UA, Range: 'bytes=0-4095', Accept: '*/*' } },
      TIMEOUT,
      65536,
    );

    if (!r.ok && r.status !== 206) {
      return { ...ch, ok: false, reason: 'HTTP ' + r.status };
    }

    const buf = r.buf;
    const ct = r.ct;
    const head = buf.subarray(0, 4096).toString('latin1');
    const looksHls =
      head.includes('#EXTM3U') || head.includes('#EXT-X') || ct.includes('mpegurl');

    if (looksHls) {
      let q = parseResolution(head);
      if (!q) {
        // 前 4KB 可能被截断，完整拉一次列表
        const full = await fetchText(ch.url);
        if (full) {
          q = parseResolution(full);
          if (!q && !full.includes('#EXT-X-KEY')) {
            const first = pickFirstSegment(full, ch.url);
            if (first) {
              if (isSegmentList(full)) {
                q = await probeSegment(first);
              } else {
                const sub = await fetchText(first);
                if (sub) {
                  q = parseResolution(sub);
                  if (!q && isSegmentList(sub) && !sub.includes('#EXT-X-KEY')) {
                    const seg2 = pickFirstSegment(sub, first);
                    if (seg2) q = await probeSegment(seg2);
                  }
                }
              }
            }
          }
        }
      }
      return { ...ch, ok: true, quality: q, ms: Date.now() - t0 };
    }

    // 直接给 TS 的情况
    if (buf.length > 0 && buf[0] === 0x47) {
      return { ...ch, ok: true, quality: '', ms: Date.now() - t0 };
    }

    return { ...ch, ok: false, reason: '内容无效' };
  } catch (e) {
    return { ...ch, ok: false, reason: e.name === 'AbortError' ? '超时' : '连接失败' };
  }
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------- 主流程 ----------------
async function loadChannels(argv) {
  const urlIdx = argv.indexOf('--url');
  if (urlIdx >= 0) {
    const url = argv[urlIdx + 1];
    if (!url) throw new Error('--url 后面要跟播放列表地址');
    process.stderr.write(`下载播放列表: ${url}\n`);
    const text = await fetchText(url, 30000);
    if (!text) throw new Error('播放列表下载失败');
    return { channels: parseM3u(text), outFile: argv[urlIdx + 2] || 'public/hd.txt' };
  }

  const dir = argv[2] || 'm3u';
  const outFile = argv[3] || 'public/hd.txt';
  if (!fs.existsSync(dir)) throw new Error(`找不到输入目录: ${dir}`);

  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.(m3u|txt)$/i.test(f))
    .map((f) => path.join(dir, f));
  if (files.length === 0) throw new Error(`${dir} 里没有 .m3u / .txt 文件`);

  const all = [];
  for (const f of files) {
    try {
      all.push(...parsePlaylistFile(f));
    } catch (e) {
      process.stderr.write(`跳过 ${f}: ${e.message}\n`);
    }
  }
  return { channels: all, outFile };
}

async function main() {
  const { channels: raw, outFile } = await loadChannels(process.argv);

  // 按 URL 去重
  const seen = new Set();
  let channels = [];
  for (const c of raw) {
    if (!c.url || seen.has(c.url)) continue;
    seen.add(c.url);
    channels.push(c);
  }
  const deduped = channels.length;

  // 中文频道优先保留，避免被海量外语源挤掉
  const isCn = (c) => /[\u4e00-\u9fa5]/.test((c.name || '') + (c.group || ''));
  channels.sort((a, b) => (isCn(b) ? 1 : 0) - (isCn(a) ? 1 : 0));

  const MAX_ITEMS = Number(process.env.CHECK_MAX || 2500);
  if (channels.length > MAX_ITEMS) {
    process.stderr.write(`超过上限，只测前 ${MAX_ITEMS} 条（中文频道优先）\n`);
    channels = channels.slice(0, MAX_ITEMS);
  }

  process.stderr.write(`待检测 ${channels.length} 条（原始 ${raw.length} 条，去重后 ${deduped} 条）\n`);
  const t0 = Date.now();
  let done = 0;

  const results = await pool(channels, PARALLEL, async (c) => {
    const r = await checkOne(c);
    done++;
    if (done % 50 === 0) {
      process.stderr.write(`  进度 ${done}/${channels.length}，已过 ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);
    }
    return r;
  });

  const alive = results.filter((r) => r.ok);
  const hd = alive.filter((r) => KEEP.has(r.quality));

  // 保护：一条高清都没筛出来时，不覆盖上次的结果，避免站点变空
  if (hd.length === 0 && fs.existsSync(outFile)) {
    process.stderr.write(`本次没有筛出高清源，保留旧文件 ${outFile} 不覆盖\n`);
    return;
  }

  // 输出 TXT：分组行 + 名称 [清晰度],地址
  const lines = [];
  let lastGroup = null;
  for (const c of hd) {
    if (c.group && c.group !== lastGroup) {
      lines.push(c.group + ',#genre#');
      lastGroup = c.group;
    }
    const name = c.name || '未命名';
    const suffix = c.quality && !name.includes(c.quality) ? ` [${c.quality}]` : '';
    lines.push(`${name}${suffix},${c.url}`);
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');

  // 顺便输出一份 m3u，方便别处用
  const m3uLines = ['#EXTM3U'];
  for (const c of hd) {
    const attrs = c.group ? ` group-title="${c.group.replace(/"/g, '')}"` : '';
    m3uLines.push(`#EXTINF:-1${attrs},${c.name || '未命名'}`);
    m3uLines.push(c.url);
  }
  const m3uFile = outFile.replace(/\.txt$/i, '.m3u');
  fs.writeFileSync(m3uFile, m3uLines.join('\n') + '\n', 'utf8');

  // 统计
  const stat = {
    total: channels.length,
    alive: alive.length,
    hd: hd.length,
    byQuality: hd.reduce((acc, c) => {
      acc[c.quality] = (acc[c.quality] || 0) + 1;
      return acc;
    }, {}),
    seconds: ((Date.now() - t0) / 1000).toFixed(1),
  };
  fs.writeFileSync(
    outFile.replace(/\.txt$/i, '-stats.json'),
    JSON.stringify(stat, null, 2),
    'utf8',
  );
  process.stderr.write(
    `完成：${stat.total} 条 → 存活 ${stat.alive}，高清 ${stat.hd}（${JSON.stringify(stat.byQuality)}），耗时 ${stat.seconds}s\n`,
  );
  process.stderr.write(`已写入 ${outFile} 和 ${m3uFile}\n`);
}

main().catch((e) => {
  process.stderr.write('失败: ' + (e && e.stack ? e.stack : e) + '\n');
  process.exit(1);
});