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
// 解析一个 SPS NAL（不含 start code），返回清晰度档位
function parseSpsNal(sps) {
  if (!sps || sps.length < 4) return '';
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
    /* 解析失败，当作没识别出来 */
  }
  return '';
}

function parseTsResolution(data) {
  for (let i = 0; i + 9 < data.length; i++) {
    let nal = -1;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) nal = i + 3;
    else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) nal = i + 4;
    if (nal < 0 || nal >= data.length) continue;
    if ((data[nal] & 0x1f) !== 7) continue;

    const sps = unescape(data, nal + 1, Math.min(96, data.length - nal - 1));
    const q = parseSpsNal(sps);
    if (q) return q;
  }
  return '';
}

// FLV 里的 AVC sequence header 解析
function parseFlvResolution(buf) {
  if (buf.length < 13) return '';
  if (buf[0] !== 0x46 || buf[1] !== 0x4c || buf[2] !== 0x56) return '';
  let off = buf.readUInt32BE(5) + 4;
  let guard = 0;
  while (off + 11 <= buf.length && guard++ < 300) {
    const tagType = buf[off];
    const dataSize = buf.readUIntBE(off + 1, 3);
    const dataStart = off + 11;
    if (dataStart + dataSize > buf.length) break;
    if (tagType === 9 && dataSize > 6) {
      const codecId = buf[dataStart] & 0x0f;
      const pktType = buf[dataStart + 1];
      if (codecId === 7 && pktType === 0) {
        const recStart = dataStart + 5;
        const numSps = buf[recStart + 5] & 0x1f;
        if (numSps > 0 && recStart + 8 <= buf.length) {
          const spsLen = buf.readUInt16BE(recStart + 6);
          if (spsLen > 0 && recStart + 8 + spsLen <= buf.length) {
            const q = parseSpsNal(buf.slice(recStart + 8, recStart + 8 + spsLen));
            if (q) return q;
          }
        }
      }
    }
    off = dataStart + dataSize + 4;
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

// 真实探测不出分辨率时，从频道名/地址里找线索
function guessQuality(s) {
  const t = String(s || '').toLowerCase();
  if (t.includes('2160') || t.includes('4k')) return '4K';
  if (t.includes('1080')) return '1080P';
  if (t.includes('720')) return '720P';
  if (t.includes('576')) return '576P';
  if (t.includes('480')) return '480P';
  return '';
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
      return { ...ch, ok: true, quality: q || guessQuality(ch.name + ' ' + ch.url), ms: Date.now() - t0 };
    }

    // 直接给 TS 的情况
    if (buf.length > 0 && buf[0] === 0x47) {
      return {
        ...ch,
        ok: true,
        quality: parseTsResolution(buf) || guessQuality(ch.name + ' ' + ch.url),
        ms: Date.now() - t0,
      };
    }

    // 斗鱼/虎牙这类 FLV 直播流
    if (buf.length > 3 && buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56) {
      return {
        ...ch,
        ok: true,
        quality: parseFlvResolution(buf) || guessQuality(ch.name + ' ' + ch.url),
        ms: Date.now() - t0,
      };
    }

    return { ...ch, ok: false, reason: '内容无效' };
  } catch (e) {
    return { ...ch, ok: false, reason: e.name === 'AbortError' ? '超时' : '连接失败' };
  }
}

// ---------------- 测速（只用于排先后，不删源） ----------------
// 从 m3u8 里找第一个真实分片，限时读一段字节算 KB/s。
// 追不到分片、加密流、超时 → 返回 -1（未知），这种源不删，只排在同档末尾。
const SPEED_TEST = (process.env.SPEED_TEST ?? '1') !== '0';
const SPEED_SECONDS = Number(process.env.SPEED_SECONDS || 4);

async function measureSpeed(ch) {
  if (!/^https?:/i.test(ch.url || '')) return -1;
  try {
    const full = await fetchText(ch.url, Math.min(TIMEOUT, 6000));
    if (!full || !full.includes('#EXT')) return -1;
    if (full.includes('#EXT-X-KEY')) return -1;
    const seg = pickFirstSegment(full, ch.url);
    if (!seg) return -1;

    const ctl = new AbortController();
    let bytes = 0;
    const t0 = Date.now();
    const timer = setTimeout(() => {
      try {
        ctl.abort();
      } catch {
        /* ignore */
      }
    }, SPEED_SECONDS * 1000);
    try {
      const r = await fetch(seg, {
        headers: { 'User-Agent': UA, Range: 'bytes=0-8388608' },
        redirect: 'follow',
        signal: ctl.signal,
      });
      if (!r.ok && r.status !== 206) return -1;
      const reader = r.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
      }
    } catch {
      /* 读满时限被中断，用已读字节算 */
    } finally {
      clearTimeout(timer);
    }
    if (bytes < 65536) return -1; // 拿到的数据太少，判不准
    const sec = Math.max(0.4, (Date.now() - t0) / 1000);
    return Math.round(bytes / 1024 / sec);
  } catch {
    return -1;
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

  // 额外源目录（自己收集的源），存在就一起纳入检测
  const extraDir = process.env.EXTRA_DIR || 'extra';
  const dirs = [dir].concat(fs.existsSync(extraDir) ? [extraDir] : []);

  const files = dirs.flatMap((d) =>
    fs
      .readdirSync(d)
      .filter((f) => /\.(m3u|txt)$/i.test(f))
      .map((f) => path.join(d, f))
  );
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

  // CCTV/卫视 排最前，其次中文频道，避免被海量外语源挤掉
  const isCn = (c) => /[\u4e00-\u9fa5]/.test((c.name || '') + (c.group || ''));
  const isKey = (c) => /cctv|卫视|cgtn|频道|cetv/i.test((c.name || '') + ' ' + (c.group || ''));
  const rank = (c) => (isKey(c) ? 2 : isCn(c) ? 1 : 0);
  channels.sort((a, b) => rank(b) - rank(a));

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

  // 只从第一个 💓 开头的分组（专享频道）开始，前面上游那些杂项分组全丢掉
  const startIdx = hd.findIndex((c) => /^\u{1F493}/u.test(c.group || ''));
  const out = startIdx > 0 ? hd.slice(startIdx) : hd.slice();

  // 给留下的源测速，仅仅用于排先后（慢的挪到同档最后，不删）
  if (SPEED_TEST && out.length) {
    process.stderr.write(`测速 ${out.length} 条（每条最多 ${SPEED_SECONDS}s）...\n`);
    const tSpeed = Date.now();
    let sd = 0;
    await pool(out, Math.min(PARALLEL, 80), async (c) => {
      c.speed = await measureSpeed(c);
      sd++;
      if (sd % 50 === 0) {
        process.stderr.write(`  测速 ${sd}/${out.length}\n`);
      }
    });
    process.stderr.write(`测速完成，耗时 ${((Date.now() - tSpeed) / 1000).toFixed(0)}s\n`);
  }

  // 分组顺序按源里第一次出现的先后，组内：央视按台号 → 清晰度 1080P→720P→4K → 速度快的在前
  const qRank = { '1080P': 0, '720P': 1, '4K': 2 };
  const cctvNo = (n) => {
    const m = /cctv[\s-]*(\d+)/i.exec(String(n || ''));
    return m ? Number(m[1]) : 999;
  };
  const groupOrder = new Map();
  out.forEach((c, i) => {
    if (!groupOrder.has(c.group)) groupOrder.set(c.group, i);
  });
  out.sort((a, b) => {
    const ga = groupOrder.get(a.group) ?? 0;
    const gb = groupOrder.get(b.group) ?? 0;
    if (ga !== gb) return ga - gb;
    const d = cctvNo(a.name) - cctvNo(b.name);
    if (d !== 0) return d;
    const q = (qRank[a.quality] ?? 9) - (qRank[b.quality] ?? 9);
    if (q !== 0) return q;
    return (b.speed ?? -1) - (a.speed ?? -1);
  });

  // 输出 TXT：分组行 + 名称 [清晰度],地址
  const lines = [];
  let lastGroup = null;
  for (const c of out) {
    if (c.group && c.group !== lastGroup) {
      lines.push(c.group + ',#genre#');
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
// 解析一个 SPS NAL（不含 start code），返回清晰度档位
function parseSpsNal(sps) {
  if (!sps || sps.length < 4) return '';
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
    /* 解析失败，当作没识别出来 */
  }
  return '';
}

function parseTsResolution(data) {
  for (let i = 0; i + 9 < data.length; i++) {
    let nal = -1;
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) nal = i + 3;
    else if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 0 && data[i + 3] === 1) nal = i + 4;
    if (nal < 0 || nal >= data.length) continue;
    if ((data[nal] & 0x1f) !== 7) continue;

    const sps = unescape(data, nal + 1, Math.min(96, data.length - nal - 1));
    const q = parseSpsNal(sps);
    if (q) return q;
  }
  return '';
}

// FLV 里的 AVC sequence header 解析
function parseFlvResolution(buf) {
  if (buf.length < 13) return '';
  if (buf[0] !== 0x46 || buf[1] !== 0x4c || buf[2] !== 0x56) return '';
  let off = buf.readUInt32BE(5) + 4;
  let guard = 0;
  while (off + 11 <= buf.length && guard++ < 300) {
    const tagType = buf[off];
    const dataSize = buf.readUIntBE(off + 1, 3);
    const dataStart = off + 11;
    if (dataStart + dataSize > buf.length) break;
    if (tagType === 9 && dataSize > 6) {
      const codecId = buf[dataStart] & 0x0f;
      const pktType = buf[dataStart + 1];
      if (codecId === 7 && pktType === 0) {
        const recStart = dataStart + 5;
        const numSps = buf[recStart + 5] & 0x1f;
        if (numSps > 0 && recStart + 8 <= buf.length) {
          const spsLen = buf.readUInt16BE(recStart + 6);
          if (spsLen > 0 && recStart + 8 + spsLen <= buf.length) {
            const q = parseSpsNal(buf.slice(recStart + 8, recStart + 8 + spsLen));
            if (q) return q;
          }
        }
      }
    }
    off = dataStart + dataSize + 4;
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

// 真实探测不出分辨率时，从频道名/地址里找线索
function guessQuality(s) {
  const t = String(s || '').toLowerCase();
  if (t.includes('2160') || t.includes('4k')) return '4K';
  if (t.includes('1080')) return '1080P';
  if (t.includes('720')) return '720P';
  if (t.includes('576')) return '576P';
  if (t.includes('480')) return '480P';
  return '';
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
      return { ...ch, ok: true, quality: q || guessQuality(ch.name + ' ' + ch.url), ms: Date.now() - t0 };
    }

    // 直接给 TS 的情况
    if (buf.length > 0 && buf[0] === 0x47) {
      return {
        ...ch,
        ok: true,
        quality: parseTsResolution(buf) || guessQuality(ch.name + ' ' + ch.url),
        ms: Date.now() - t0,
      };
    }

    // 斗鱼/虎牙这类 FLV 直播流
    if (buf.length > 3 && buf[0] === 0x46 && buf[1] === 0x4c && buf[2] === 0x56) {
      return {
        ...ch,
        ok: true,
        quality: parseFlvResolution(buf) || guessQuality(ch.name + ' ' + ch.url),
        ms: Date.now() - t0,
      };
    }

    return { ...ch, ok: false, reason: '内容无效' };
  } catch (e) {
    return { ...ch, ok: false, reason: e.name === 'AbortError' ? '超时' : '连接失败' };
  }
}

// ---------------- 测速（只用于排先后，不删源） ----------------
// 从 m3u8 里找第一个真实分片，限时读一段字节算 KB/s。
// 追不到分片、加密流、超时 → 返回 -1（未知），这种源不删，只排在同档末尾。
const SPEED_TEST = (process.env.SPEED_TEST ?? '1') !== '0';
const SPEED_SECONDS = Number(process.env.SPEED_SECONDS || 4);

async function measureSpeed(ch) {
  if (!/^https?:/i.test(ch.url || '')) return -1;
  try {
    const full = await fetchText(ch.url, Math.min(TIMEOUT, 6000));
    if (!full || !full.includes('#EXT')) return -1;
    if (full.includes('#EXT-X-KEY')) return -1;
    const seg = pickFirstSegment(full, ch.url);
    if (!seg) return -1;

    const ctl = new AbortController();
    let bytes = 0;
    const t0 = Date.now();
    const timer = setTimeout(() => {
      try {
        ctl.abort();
      } catch {
        /* ignore */
      }
    }, SPEED_SECONDS * 1000);
    try {
      const r = await fetch(seg, {
        headers: { 'User-Agent': UA, Range: 'bytes=0-8388608' },
        redirect: 'follow',
        signal: ctl.signal,
      });
      if (!r.ok && r.status !== 206) return -1;
      const reader = r.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.length;
      }
    } catch {
      /* 读满时限被中断，用已读字节算 */
    } finally {
      clearTimeout(timer);
    }
    if (bytes < 65536) return -1; // 拿到的数据太少，判不准
    const sec = Math.max(0.4, (Date.now() - t0) / 1000);
    return Math.round(bytes / 1024 / sec);
  } catch {
    return -1;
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

  // 额外源目录（自己收集的源），存在就一起纳入检测
  const extraDir = process.env.EXTRA_DIR || 'extra';
  const dirs = [dir].concat(fs.existsSync(extraDir) ? [extraDir] : []);

  const files = dirs.flatMap((d) =>
    fs
      .readdirSync(d)
      .filter((f) => /\.(m3u|txt)$/i.test(f))
      .map((f) => path.join(d, f))
  );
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

  // CCTV/卫视 排最前，其次中文频道，避免被海量外语源挤掉
  const isCn = (c) => /[\u4e00-\u9fa5]/.test((c.name || '') + (c.group || ''));
  const isKey = (c) => /cctv|卫视|cgtn|频道|cetv/i.test((c.name || '') + ' ' + (c.group || ''));
  const rank = (c) => (isKey(c) ? 2 : isCn(c) ? 1 : 0);
  channels.sort((a, b) => rank(b) - rank(a));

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

  // 只从第一个 💓 开头的分组（专享频道）开始，前面上游那些杂项分组全丢掉
  const startIdx = hd.findIndex((c) => /^\u{1F493}/u.test(c.group || ''));
  const out = startIdx > 0 ? hd.slice(startIdx) : hd.slice();

  // 给留下的源测速，仅仅用于排先后（慢的挪到同档最后，不删）
  if (SPEED_TEST && out.length) {
    process.stderr.write(`测速 ${out.length} 条（每条最多 ${SPEED_SECONDS}s）...\n`);
    const tSpeed = Date.now();
    let sd = 0;
    await pool(out, Math.min(PARALLEL, 80), async (c) => {
      c.speed = await measureSpeed(c);
      sd++;
      if (sd % 50 === 0) {
        process.stderr.write(`  测速 ${sd}/${out.length}\n`);
      }
    });
    process.stderr.write(`测速完成，耗时 ${((Date.now() - tSpeed) / 1000).toFixed(0)}s\n`);
  }

  // 分组顺序按源里第一次出现的先后，组内：央视按台号 → 清晰度 1080P→720P→4K → 速度快的在前
  const qRank = { '1080P': 0, '720P': 1, '4K': 2 };
  const cctvNo = (n) => {
    const m = /cctv[\s-]*(\d+)/i.exec(String(n || ''));
    return m ? Number(m[1]) : 999;
  };
  const groupOrder = new Map();
  out.forEach((c, i) => {
    if (!groupOrder.has(c.group)) groupOrder.set(c.group, i);
  });
  out.sort((a, b) => {
    const ga = groupOrder.get(a.group) ?? 0;
    const gb = groupOrder.get(b.group) ?? 0;
    if (ga !== gb) return ga - gb;
    const d = cctvNo(a.name) - cctvNo(b.name);
    if (d !== 0) return d;
    const q = (qRank[a.quality] ?? 9) - (qRank[b.quality] ?? 9);
    if (q !== 0) return q;
    return (b.speed ?? -1) - (a.speed ?? -1);
  });

  // 输出 TXT：分组行 + 名称 [清晰度],地址
  const lines = [];
  let lastGroup = null;
  for (const c of out) {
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
  for (const c of out) {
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
    hd: out.length,
    byQuality: hd.reduce((acc, c) => {
      acc[c.quality] = (acc[c.quality] || 0) + 1;
      return acc;
    }, {}),
    speed: (() => {
      const v = out.map((c) => c.speed).filter((x) => typeof x === 'number' && x > 0).sort((a, b) => a - b);
      if (!v.length) return null;
      return {
        measured: v.length,
        slow: v.filter((x) => x < 200).length,
        mid: v.filter((x) => x >= 200 && x < 500).length,
        fast: v.filter((x) => x >= 500).length,
        p10: v[Math.floor(v.length * 0.1)],
        median: v[Math.floor(v.length * 0.5)],
        max: v[v.length - 1],
      };
    })(),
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
