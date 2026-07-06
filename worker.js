// 小宇宙 RSS 完整 shownotes 修复代理 —— 单文件 Cloudflare Worker
//
// 作用：实时拉取小宇宙托管播客的对外 RSS，把每集被截断的简介（约 500 字，
// 结尾带"去小宇宙查看完整单集简介"导流链接）替换为完整版 shownotes，
// 其余内容一字节不动地透传。播客主把各平台登记的 feed 换成本代理地址即可。
//
// 部署：在 Cloudflare 网页后台新建 Worker，把整个文件粘贴进去，改下面配置区一行即可。

// ============ 配置区（只需要改这里）============
const CONFIG = {
  FEED_URL: "",        // 必填：你的小宇宙 RSS 地址（形如 https://feed.xyzfm.space/xxxxxxxx）
  CACHE_HOURS: 12,     // 可选：完整简介的缓存时长（小时）
  REFRESH_SECRET: "",  // 可选：留空则关闭 /refresh 手动刷新功能
  // 可选：给【含图片的】单集简介顶部插一行提示（HTML 片段）。Apple Podcasts /
  // Spotify 等平台不渲染简介里的 <img>，这行链接给听众一个看完整图文版的出口
  // （顺带给你的小宇宙节目页引流）。{url} 会被替换成该集小宇宙单集页地址。
  // 留空 "" 则关闭。示例：
  // TOP_NOTE: '<p>🖼️ 当前平台不显示配图？<a href="{url}">去小宇宙查看完整图文版 →</a></p>',
  TOP_NOTE: "",
};
// ============ 配置区结束 ============

// 截断标记：上游把简介截断后会插入这两句导流链接。用标记判断而非长度，最可靠。
const TRUNCATION_MARK = "去小宇宙查看完整单集简介";
const TRANSCRIPT_MARK = "在小宇宙查看该单集文稿";

// 桌面浏览器 UA，抓取小宇宙单集页时使用。
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const UPSTREAM_TIMEOUT_MS = 15000; // 拉上游 feed 超时
const EPISODE_TIMEOUT_MS = 10000;  // 抓单集页超时
const CONCURRENCY = 5;             // 单次请求内并发抓单集上限
const LAST_GOOD_KEY = "https://cache.internal/last-good-feed";
const LAST_GOOD_TTL = 48 * 3600;   // 上游挂了时回退副本的存活时长
const VERSION_KEY = "https://cache.internal/cache-version";

// ---------------------------------------------------------------------------
// 纯函数区（便于测试与社区维护）
// ---------------------------------------------------------------------------

// 从单集页 HTML 提取完整 shownotes。
//
// >>> 小宇宙改版时，这是【唯一】需要修改的函数。<<<
// 数据路径：<script id="__NEXT_DATA__"> 内 JSON 的 props.pageProps.episode.shownotes
// （HTML 字符串）。返回 string；提取不到返回 null（上层据此优雅降级，保留截断版）。
export function extractShownotes(html) {
  if (typeof html !== "string" || html.length === 0) return null;
  const marker = 'id="__NEXT_DATA__"';
  const markerIdx = html.indexOf(marker);
  if (markerIdx === -1) return null;
  const open = html.indexOf(">", markerIdx);
  if (open === -1) return null;
  const close = html.indexOf("</script>", open);
  if (close === -1) return null;
  const json = html.slice(open + 1, close).trim();
  let data;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  const shownotes = data?.props?.pageProps?.episode?.shownotes;
  if (typeof shownotes === "string" && shownotes.length > 0) return shownotes;
  return null;
}

// 判断一段简介是否是被截断版。
export function isTruncated(desc) {
  return typeof desc === "string" && desc.includes(TRUNCATION_MARK);
}

// CDATA 安全：完整 shownotes 里若含 "]]>" 会提前关闭 CDATA 段，导致 XML 损坏。
// 标准做法是把 "]]>" 拆成 "]]" + "]]><![CDATA[" + ">"，即 "]]]]><![CDATA[>"。
export function cdataSafe(s) {
  return String(s).split("]]>").join("]]]]><![CDATA[>");
}

// 24 位 hex 的 episodeId。
function extractEpisodeId(itemXml) {
  // 优先从 <guid> 取，退回从 <link>/<enclosure> 里的 /episode/<id> 取。
  const guid = /<guid[^>]*>\s*(?:<!\[CDATA\[)?\s*([0-9a-fA-F]{24})\s*(?:\]\]>)?\s*<\/guid>/.exec(itemXml);
  if (guid) return guid[1];
  const link = /episode\/([0-9a-fA-F]{24})/.exec(itemXml);
  return link ? link[1] : null;
}

// 取 <link> 里的截断简介文本（不含 CDATA 包裹），用于 hash 与判断。
// description 与 content:encoded 内容相同，取 description 即可。
function extractDescriptionInner(itemXml) {
  const m = /<description>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/description>/.exec(itemXml);
  return m ? m[1] : null;
}

// 在 item 内 <description> 和 <content:encoded> 两处 CDATA 内容的【开头】插入一段
// HTML（noteHtml 需已过 cdataSafe）。正文其余字节不动。
function prependCdataBodies(itemXml, noteHtml) {
  let out = itemXml.replace(
    /(<description>\s*<!\[CDATA\[)([\s\S]*?)(\]\]>\s*<\/description>)/,
    (_m, a, body, b) => a + noteHtml + body + b
  );
  out = out.replace(
    /(<content:encoded>\s*<!\[CDATA\[)([\s\S]*?)(\]\]>\s*<\/content:encoded>)/,
    (_m, a, body, b) => a + noteHtml + body + b
  );
  return out;
}

// 把 item 内 <description> 和 <content:encoded> 两处 CDATA 的内容替换为 fullHtml。
// 原则：只改这两处，其余字节原样透传，不重新序列化文档。
function replaceCdataBodies(itemXml, fullHtml) {
  const safe = cdataSafe(fullHtml);
  let out = itemXml.replace(
    /(<description>\s*<!\[CDATA\[)[\s\S]*?(\]\]>\s*<\/description>)/,
    (_m, a, b) => a + safe + b
  );
  out = out.replace(
    /(<content:encoded>\s*<!\[CDATA\[)[\s\S]*?(\]\]>\s*<\/content:encoded>)/,
    (_m, a, b) => a + safe + b
  );
  return out;
}

// 纯函数：输入原始 XML 与解析函数，输出修复后 XML。
//
// resolveFn(episodeId, truncatedInner) => Promise<string|null>
//   返回完整 shownotes HTML，或 null（抓取失败 → 该集保留截断版）。
// opts.topNote：可选 HTML 片段，插到【含 <img> 的】单集简介开头，{url} 替换为
//   该集小宇宙单集页地址（见 CONFIG.TOP_NOTE 说明）。
export async function rebuildFeed(xml, resolveFn, opts = {}) {
  // 按 <item>...</item> 切分。用 split 保留 item 之间与前后的所有原始字节。
  const itemRe = /<item>[\s\S]*?<\/item>/g;

  const items = [];
  let match;
  let lastIndex = 0;
  const segments = []; // 交替：非 item 段、item 段、非 item 段 ...
  while ((match = itemRe.exec(xml)) !== null) {
    segments.push({ type: "text", value: xml.slice(lastIndex, match.index) });
    segments.push({ type: "item", value: match[0], index: items.length });
    items.push(match[0]);
    lastIndex = itemRe.lastIndex;
  }
  segments.push({ type: "text", value: xml.slice(lastIndex) });

  // 并发解析所有截断的 item（并发上限见 mapLimit）。
  const resolved = await mapLimit(items, CONCURRENCY, async (itemXml) => {
    const inner = extractDescriptionInner(itemXml);
    if (!isTruncated(inner)) return itemXml; // 直通：未截断，未来上游恢复正常时自动生效
    const episodeId = extractEpisodeId(itemXml);
    if (!episodeId) return itemXml;
    let full = null;
    try {
      full = await resolveFn(episodeId, inner);
    } catch {
      full = null;
    }
    if (!full) return itemXml; // 优雅降级：抓取失败保留截断版
    return replaceCdataBodies(itemXml, full);
  });

  // 可选清理：item <link> 中的 ?utm_source=rss 纯装饰，可去掉；enclosure 等一切不碰。
  const cleaned = resolved.map((itemXml) =>
    itemXml.replace(
      /(<link>[^<]*?)\?utm_source=rss(&(?:amp;)?[^<]*?)?(<\/link>)/,
      (_m, a, rest, end) => a + (rest ? "?" + rest.replace(/^&(amp;)?/, "") : "") + end
    )
  );

  // 可选：给含图片的集在简介开头插入提示链接（修复完成后基于最终正文判断）。
  const topNote = opts && opts.topNote ? String(opts.topNote) : "";
  const noted = !topNote
    ? cleaned
    : cleaned.map((itemXml) => {
        const inner = extractDescriptionInner(itemXml);
        if (!inner || !inner.includes("<img")) return itemXml; // 无图不打扰
        const episodeId = extractEpisodeId(itemXml);
        if (!episodeId) return itemXml;
        const url = `https://www.xiaoyuzhoufm.com/episode/${episodeId}`;
        const note = cdataSafe(topNote.split("{url}").join(url));
        if (inner.includes(note)) return itemXml; // 幂等：已有则不重复插
        return prependCdataBodies(itemXml, note);
      });

  return segments
    .map((seg) => (seg.type === "text" ? seg.value : noted[seg.index]))
    .join("");
}

// 简单并发限制 map，保持结果顺序。
async function mapLimit(arr, limit, fn) {
  const results = new Array(arr.length);
  let i = 0;
  async function worker() {
    while (i < arr.length) {
      const cur = i++;
      results[cur] = await fn(arr[cur], cur);
    }
  }
  const workers = [];
  for (let k = 0; k < Math.min(limit, arr.length); k++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

// SHA-1 前 16 位 hex，用于缓存键（内容 hash 变化 → 键失效 → 立即重抓）。
async function sha1short(str) {
  const buf = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(str));
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex.slice(0, 16);
}

// ---------------------------------------------------------------------------
// 配置、缓存、路由粘合层（副作用集中于此）
// ---------------------------------------------------------------------------

function getConfig(env) {
  return {
    FEED_URL: (env && env.FEED_URL) || CONFIG.FEED_URL,
    CACHE_HOURS: Number((env && env.CACHE_HOURS) || CONFIG.CACHE_HOURS) || 12,
    REFRESH_SECRET: (env && env.REFRESH_SECRET) || CONFIG.REFRESH_SECRET,
    TOP_NOTE: (env && env.TOP_NOTE) || CONFIG.TOP_NOTE,
  };
}

async function getCacheVersion(cache) {
  const res = await cache.match(VERSION_KEY);
  if (!res) return 0;
  const n = Number(await res.text());
  return Number.isFinite(n) ? n : 0;
}

async function bumpCacheVersion(cache) {
  const v = (await getCacheVersion(cache)) + 1;
  await cache.put(
    VERSION_KEY,
    new Response(String(v), { headers: { "Cache-Control": "max-age=315360000" } })
  );
  return v;
}

// 抓单集页并提取完整 shownotes，带缓存。
function makeResolver(cache, cfg, version) {
  return async (episodeId, truncatedInner) => {
    const keyHash = await sha1short(truncatedInner || "");
    const cacheKey = `https://cache.internal/episode/${episodeId}/${version}/${keyHash}`;
    const hit = await cache.match(cacheKey);
    if (hit) return await hit.text();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EPISODE_TIMEOUT_MS);
    let html;
    try {
      const res = await fetch(`https://www.xiaoyuzhoufm.com/episode/${episodeId}`, {
        headers: { "User-Agent": DESKTOP_UA },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      html = await res.text();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }

    const full = extractShownotes(html);
    if (!full) return null;

    await cache.put(
      cacheKey,
      new Response(full, {
        headers: { "Cache-Control": `max-age=${cfg.CACHE_HOURS * 3600}` },
      })
    );
    return full;
  };
}

async function handleFeed(cfg, cache) {
  if (!cfg.FEED_URL) {
    return new Response("未配置 FEED_URL。请在 worker.js 配置区或环境变量中填入你的小宇宙 RSS 地址。", {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  let xml = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  try {
    const res = await fetch(cfg.FEED_URL, { signal: controller.signal });
    if (res.ok) xml = await res.text();
  } catch {
    xml = null;
  } finally {
    clearTimeout(timer);
  }

  // 上游失败：回退到上次成功输出的副本。
  if (xml === null) {
    const lastGood = await cache.match(LAST_GOOD_KEY);
    if (lastGood) {
      return new Response(await lastGood.text(), {
        headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
      });
    }
    return new Response("上游 feed 拉取失败，且无可用缓存副本。", {
      status: 502,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const version = await getCacheVersion(cache);
  const resolver = makeResolver(cache, cfg, version);
  const fixed = await rebuildFeed(xml, resolver, { topNote: cfg.TOP_NOTE });

  // 存一份最近成功输出，供上游故障时回退。
  await cache.put(
    LAST_GOOD_KEY,
    new Response(fixed, { headers: { "Cache-Control": `max-age=${LAST_GOOD_TTL}` } })
  );

  return new Response(fixed, {
    headers: { "Content-Type": "application/rss+xml; charset=utf-8" },
  });
}

export default {
  async fetch(request, env) {
    const cfg = getConfig(env);
    const cache = caches.default;
    const url = new URL(request.url);

    if (url.pathname === "/refresh") {
      // 未配置 secret → 功能关闭，返回 404。
      if (!cfg.REFRESH_SECRET) return new Response("Not Found", { status: 404 });
      const key = url.searchParams.get("key") || "";
      if (key !== cfg.REFRESH_SECRET) return new Response("Not Found", { status: 404 });
      const v = await bumpCacheVersion(cache);
      return new Response(`已刷新，缓存版本号 -> ${v}`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    if (url.pathname === "/") {
      return handleFeed(cfg, cache);
    }

    return new Response("Not Found", { status: 404 });
  },
};
