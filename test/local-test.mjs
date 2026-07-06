// 本地端到端测试。Node 18+，无依赖。
//
// 用法：真实 feed 地址通过命令行参数传入（仓库文件中不出现真实地址）：
//   node test/local-test.mjs https://feed.xyzfm.space/xxxxxxxx
//
// 脚本会实时联网：拉上游 feed + 抓小宇宙单集页（桌面 UA、并发≤5）。这是预期行为。

import { execFileSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractShownotes,
  isTruncated,
  cdataSafe,
  rebuildFeed,
} from "../worker.js";

const FEED_URL = process.argv[2] || "https://feed.xyzfm.space/xxxxxxxx";
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const TRUNCATION_MARK = "去小宇宙查看完整单集简介";
const TRANSCRIPT_MARK = "在小宇宙查看该单集文稿";
const EPISODE_TIMEOUT_MS = 10000;

let passed = 0;
let failed = 0;
function assert(cond, label) {
  if (cond) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}`);
  }
  return cond;
}

// 与 worker 一致的最小工具（测试侧复制，避免导出内部私有函数）。
function extractEpisodeId(itemXml) {
  const guid = /<guid[^>]*>\s*(?:<!\[CDATA\[)?\s*([0-9a-fA-F]{24})\s*(?:\]\]>)?\s*<\/guid>/.exec(itemXml);
  if (guid) return guid[1];
  const link = /episode\/([0-9a-fA-F]{24})/.exec(itemXml);
  return link ? link[1] : null;
}
function extractDescriptionInner(itemXml) {
  const m = /<description>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/description>/.exec(itemXml);
  return m ? m[1] : null;
}
function splitItems(xml) {
  return xml.match(/<item>[\s\S]*?<\/item>/g) || [];
}
function getEnclosures(xml) {
  return (xml.match(/<enclosure[^>]*>/g) || []);
}
function getContentEncodedInner(itemXml) {
  const m = /<content:encoded>\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/content:encoded>/.exec(itemXml);
  return m ? m[1] : null;
}
// 把 description / content:encoded 两处 CDATA 的内容抹成空占位，
// 得到 feed "骨架"。worker 只改这两处 CDATA 内容，故其余字节（含所有
// itunes:*、channel 元数据、guid、pubDate、enclosure）必须逐字节相同。
function blankCdataBodies(xml) {
  return xml
    .replace(
      /(<description>\s*<!\[CDATA\[)[\s\S]*?(\]\]>\s*<\/description>)/g,
      (_m, a, b) => a + b
    )
    .replace(
      /(<content:encoded>\s*<!\[CDATA\[)[\s\S]*?(\]\]>\s*<\/content:encoded>)/g,
      (_m, a, b) => a + b
    );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 带缓存 + 重试退避的真实抓取解析器（并发上限由 worker 的 rebuildFeed 控制，≤5）。
// 重试仅为让联网验收测试稳定——线上 worker 抓取失败即优雅降级，不重试。
function makeLiveResolver() {
  const cache = new Map();
  async function fetchOnce(episodeId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), EPISODE_TIMEOUT_MS);
    try {
      const res = await fetch(`https://www.xiaoyuzhoufm.com/episode/${episodeId}`, {
        headers: { "User-Agent": DESKTOP_UA },
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const html = await res.text();
      return extractShownotes(html);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return async (episodeId /*, truncatedInner */) => {
    if (cache.has(episodeId)) return cache.get(episodeId);
    let full = null;
    for (let attempt = 0; attempt < 3 && full === null; attempt++) {
      if (attempt > 0) await sleep(400 * attempt); // 退避，避免异常请求模式
      full = await fetchOnce(episodeId);
    }
    cache.set(episodeId, full);
    return full;
  };
}

function xmllintOk(xml) {
  try {
    const dir = mkdtempSync(join(tmpdir(), "podfeed-"));
    const f = join(dir, "feed.xml");
    writeFileSync(f, xml);
    execFileSync("xmllint", ["--noout", f], { stdio: "pipe" });
    return { ok: true, tool: "xmllint" };
  } catch (e) {
    if (e && e.code === "ENOENT") return { ok: null, tool: "none" };
    return { ok: false, tool: "xmllint", err: String(e.stderr || e) };
  }
}

// 手工兜底检查：标签配对 + CDATA 完整。
function manualXmlCheck(xml) {
  const opens = (xml.match(/<item>/g) || []).length;
  const closes = (xml.match(/<\/item>/g) || []).length;
  const cdataOpen = (xml.match(/<!\[CDATA\[/g) || []).length;
  const cdataClose = (xml.match(/\]\]>/g) || []).length;
  return opens === closes && cdataOpen === cdataClose && xml.includes("</rss>");
}

async function main() {
  if (FEED_URL.includes("xxxxxxxx")) {
    console.error(
      "错误：请把真实 feed 地址作为参数传入：node test/local-test.mjs <FEED_URL>"
    );
    process.exit(2);
  }

  console.log(`拉取上游 feed …`);
  const origRes = await fetch(FEED_URL, {
    headers: { "User-Agent": DESKTOP_UA },
  });
  if (!origRes.ok) {
    console.error(`上游 feed 拉取失败：HTTP ${origRes.status}`);
    process.exit(2);
  }
  const originalXml = await origRes.text();
  const origItems = splitItems(originalXml);
  const origEnclosures = getEnclosures(originalXml);
  console.log(`上游 item 数：${origItems.length}，enclosure 数：${origEnclosures.length}\n`);

  console.log(`执行修复（并发抓单集页，上限 5）…`);
  const resolver = makeLiveResolver();
  const fixedXml = await rebuildFeed(originalXml, resolver);
  const fixedItems = splitItems(fixedXml);
  console.log(`修复后 item 数：${fixedItems.length}\n`);

  // ---- 断言 1：输出 XML 合法 ----
  console.log("断言 1：输出 XML 合法");
  const lint = xmllintOk(fixedXml);
  if (lint.tool === "xmllint") {
    assert(lint.ok, `xmllint --noout 通过`);
  } else {
    assert(manualXmlCheck(fixedXml), `手工检查（标签配对 + CDATA 完整）通过（无 xmllint）`);
  }

  // ---- 断言 2：全部集数修复且不含导流标记 ----
  console.log("\n断言 2：截断集全部被修复，且不含两个导流标记");
  const origInners = origItems.map(extractDescriptionInner);
  const fixedInners = fixedItems.map(extractDescriptionInner);
  const truncatedIdx = origInners
    .map((d, i) => (isTruncated(d) ? i : -1))
    .filter((i) => i >= 0);
  console.log(`  原始 feed 中截断集数：${truncatedIdx.length} / ${origItems.length}`);

  let allFixed = true;
  const lenReport = [];
  for (const i of truncatedIdx) {
    const before = (origInners[i] || "").length;
    const after = (fixedInners[i] || "").length;
    const stillHasMark =
      (fixedInners[i] || "").includes(TRUNCATION_MARK) ||
      (fixedInners[i] || "").includes(TRANSCRIPT_MARK);
    const grew = after > before;
    lenReport.push({ i, before, after, grew, stillHasMark });
    if (!grew || stillHasMark) allFixed = false;
  }
  for (const r of lenReport) {
    console.log(
      `    集#${r.i}: ${r.before} -> ${r.after} 字符 ` +
        `${r.grew ? "(变长✓)" : "(未变长✗)"} ` +
        `${r.stillHasMark ? "(仍含导流标记✗)" : "(无导流标记✓)"}`
    );
  }
  assert(allFixed, `全部 ${truncatedIdx.length} 集：description 显著变长且无导流标记`);

  // 全文再确认导流标记彻底消失（针对被成功修复的集）。
  const successCount = lenReport.filter((r) => r.grew && !r.stillHasMark).length;
  assert(
    successCount === truncatedIdx.length,
    `修复成功集数 ${successCount} == 截断集数 ${truncatedIdx.length}`
  );

  // ---- 断言 3：description == content:encoded ----
  console.log("\n断言 3：<description> 与 <content:encoded> 内容一致");
  let allMatch = true;
  for (let i = 0; i < fixedItems.length; i++) {
    const d = extractDescriptionInner(fixedItems[i]);
    const c = getContentEncodedInner(fixedItems[i]);
    if (c !== null && d !== c) {
      allMatch = false;
      console.log(`    集#${i} 不一致`);
    }
  }
  assert(allMatch, `所有 item 的 description 与 content:encoded 一致`);

  // ---- 断言 4：enclosure 逐字节相同 + 元数据不变 ----
  console.log("\n断言 4：enclosure 逐字节相同，itunes/channel/guid/pubDate 不变");
  const fixedEnclosures = getEnclosures(fixedXml);
  const enclEqual =
    origEnclosures.length === fixedEnclosures.length &&
    origEnclosures.every((e, i) => e === fixedEnclosures[i]);
  assert(enclEqual, `全部 ${origEnclosures.length} 个 <enclosure> 逐字节相同`);

  const origGuids = originalXml.match(/<guid[^>]*>[\s\S]*?<\/guid>/g) || [];
  const fixedGuids = fixedXml.match(/<guid[^>]*>[\s\S]*?<\/guid>/g) || [];
  const guidEqual =
    origGuids.length === fixedGuids.length &&
    origGuids.every((g, i) => g === fixedGuids[i]);
  assert(guidEqual, `全部 <guid> 不变`);

  const origPub = originalXml.match(/<pubDate>[\s\S]*?<\/pubDate>/g) || [];
  const fixedPub = fixedXml.match(/<pubDate>[\s\S]*?<\/pubDate>/g) || [];
  const pubEqual =
    origPub.length === fixedPub.length &&
    origPub.every((p, i) => p === fixedPub[i]);
  assert(pubEqual, `全部 <pubDate> 不变`);

  // itunes:* 标签数量与内容不变。用逐标签名统计避免跨标签误匹配。
  function itunesTags(xml) {
    return (xml.match(/<itunes:[a-zA-Z]+(?:\s[^>]*)?\/?>|<\/itunes:[a-zA-Z]+>/g) || []);
  }
  const oi = itunesTags(originalXml);
  const fi = itunesTags(fixedXml);
  assert(
    oi.length === fi.length && oi.every((t, i) => t === fi[i]),
    `全部 itunes:* 标签不变（${oi.length} 个）`
  );

  // 最强不变量：抹掉两处 CDATA 内容后的"骨架"逐字节相同。
  // worker 仅去掉 item 内 <link> 的 ?utm_source=rss（3.5 允许，channel <link> 不动），
  // 为公平比较，对两侧骨架施加同一套 utm 归一化后再比。
  const stripItemUtm = (xml) =>
    xml.replace(/<item>[\s\S]*?<\/item>/g, (item) =>
      item.replace(
        /(<link>[^<]*?)\?utm_source=rss(&(?:amp;)?[^<]*?)?(<\/link>)/g,
        (_m, a, rest, end) => a + (rest ? "?" + rest.replace(/^&(amp;)?/, "") : "") + end
      )
    );
  const origSkeleton = stripItemUtm(blankCdataBodies(originalXml));
  const fixedSkeleton = stripItemUtm(blankCdataBodies(fixedXml));
  assert(
    origSkeleton === fixedSkeleton,
    `CDATA 之外的全部字节（含 channel/itunes/guid/pubDate/enclosure）逐字节相同`
  );

  // ---- 断言 5：优雅降级（resolveFn 返回 null）----
  console.log("\n断言 5：优雅降级——单集抓取失败则保留截断版，整体仍合法");
  const nullResolver = async () => null;
  const degradedXml = await rebuildFeed(originalXml, nullResolver);
  const degItems = splitItems(degradedXml);
  // 截断集应原样保留（仍含标记且长度不变）。
  let degradeOk = true;
  for (const i of truncatedIdx) {
    const inner = extractDescriptionInner(degItems[i]);
    if (!isTruncated(inner)) degradeOk = false;
  }
  const degLint = xmllintOk(degradedXml);
  const degValid = degLint.tool === "xmllint" ? degLint.ok : manualXmlCheck(degradedXml);
  assert(degradeOk, `截断集在抓取失败时保留截断版原文`);
  assert(degValid, `降级输出 XML 仍合法`);

  // ---- 断言 6：CDATA 注入安全 ----
  console.log("\n断言 6：CDATA 注入安全（含 ]]> 的假 shownotes）");
  const evilFull = `恶意内容<script>x</script> ]]> 提前闭合尝试 <b>加粗</b>`;
  const safe = cdataSafe(evilFull);
  // 原文含 1 处 ]]>，转义后应变成 ]]]]><![CDATA[> （把 CDATA 拆开再拼回），
  // 从而在 <![CDATA[...]]> 中不会提前闭合。
  assert(
    safe.includes("]]]]><![CDATA[>") && !safe.includes("]]> "),
    `cdataSafe 将裸 ]]> 转义为 ]]]]><![CDATA[>`
  );
  // 用 evil resolver 替换后验证 XML 合法且原文可还原。
  // 注：替换只对「截断集」发生。若上游此刻没有截断集（例如平台放开了截断），
  // 就人工把第一个 item 的两处 CDATA 换成含截断标记的文本，保证注入路径被执行。
  const evilResolver = async () => evilFull;
  let evilBase = originalXml;
  if (truncatedIdx.length === 0) {
    const fakeTruncated = `被截断的简介……${TRUNCATION_MARK}`;
    let replacedFirst = false;
    evilBase = originalXml.replace(
      /<item>[\s\S]*?<\/item>/,
      (item) => {
        replacedFirst = true;
        return item
          .replace(
            /(<description>\s*<!\[CDATA\[)[\s\S]*?(\]\]>\s*<\/description>)/,
            (_m, a, b) => a + fakeTruncated + b
          )
          .replace(
            /(<content:encoded>\s*<!\[CDATA\[)[\s\S]*?(\]\]>\s*<\/content:encoded>)/,
            (_m, a, b) => a + fakeTruncated + b
          );
      }
    );
    console.log(`  （上游当前无截断集，已人工构造 1 个含标记的 item 用于注入测试：${replacedFirst ? "成功" : "失败"}）`);
  }
  const evilXml = await rebuildFeed(evilBase, evilResolver);
  const evilLint = xmllintOk(evilXml);
  const evilValid = evilLint.tool === "xmllint" ? evilLint.ok : manualXmlCheck(evilXml);
  assert(evilValid, `注入 ]]> 后输出 XML 仍合法（CDATA 已安全转义）`);
  // 转义还原：把 "]]]]><![CDATA[>" 还原回 "]]>" 应能取回原文。
  const firstEvilItem = splitItems(evilXml).find((it) =>
    (extractDescriptionInner(it) || "").includes("恶意内容")
  );
  const roundTrip = extractDescriptionInner(firstEvilItem);
  const restored = (roundTrip || "").split("]]]]><![CDATA[>").join("]]>");
  assert(restored === evilFull, `CDATA 转义可无损还原原始含 ]]> 内容`);

  // ---- 断言 7：TOP_NOTE 顶部提示链接 ----
  console.log("\n断言 7：TOP_NOTE——只给含图片的集插入，{url} 正确替换，两处 CDATA 同步");
  const NOTE_TPL = '<p>🖼️ 当前平台不显示配图？<a href="{url}">去小宇宙查看完整图文版 →</a></p>';
  const notedXml = await rebuildFeed(originalXml, resolver, { topNote: NOTE_TPL });
  const notedItems = splitItems(notedXml);
  let noteOk = true;
  let withImg = 0;
  let withoutImg = 0;
  for (let i = 0; i < notedItems.length; i++) {
    const d = extractDescriptionInner(notedItems[i]) || "";
    const c = getContentEncodedInner(notedItems[i]);
    const id = extractEpisodeId(notedItems[i]);
    const expected = NOTE_TPL.split("{url}").join(`https://www.xiaoyuzhoufm.com/episode/${id}`);
    const hasImg = d.includes("<img");
    if (hasImg) {
      withImg++;
      if (!d.startsWith(expected)) { noteOk = false; console.log(`    集#${i} 含图但开头缺提示`); }
      if (c !== null && !c.startsWith(expected)) { noteOk = false; console.log(`    集#${i} content:encoded 缺提示`); }
    } else {
      withoutImg++;
      if (d.includes("去小宇宙查看完整图文版")) { noteOk = false; console.log(`    集#${i} 无图却被插入提示`); }
    }
  }
  console.log(`  含图集：${withImg}，无图集：${withoutImg}`);
  assert(noteOk, `含图集开头有提示（description 与 content:encoded 一致），无图集不打扰`);
  const notedLint = xmllintOk(notedXml);
  assert(
    notedLint.tool === "xmllint" ? notedLint.ok : manualXmlCheck(notedXml),
    `TOP_NOTE 输出 XML 仍合法`
  );
  const notedEnclosures = getEnclosures(notedXml);
  assert(
    origEnclosures.length === notedEnclosures.length &&
      origEnclosures.every((e, i) => e === notedEnclosures[i]),
    `TOP_NOTE 模式下 enclosure 仍逐字节相同`
  );
  // 关闭时（不传 opts）完全不影响输出——与断言 4 已验证的 fixedXml 相同路径。
  const offXml = await rebuildFeed(originalXml, resolver);
  assert(!offXml.includes("去小宇宙查看完整图文版"), `TOP_NOTE 留空时输出不含提示`);

  // ---- 汇总 ----
  console.log(`\n========================================`);
  console.log(`结果：通过 ${passed}，失败 ${failed}`);
  console.log(`========================================`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error("测试脚本异常：", e);
  process.exit(3);
});
