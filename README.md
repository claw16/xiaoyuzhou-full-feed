# 小宇宙 RSS 完整 shownotes 修复代理

一个跑在 Cloudflare Workers 上的小工具，帮你把小宇宙对外分发 RSS 里**被截断的单集简介（shownotes）补全**，让 Apple Podcasts、Spotify、YouTube 等平台都能显示完整内容。

## 它解决什么问题

小宇宙托管播客生成的对外 RSS 中，每集简介会被截断到约 500 字，结尾还塞进两句导流链接（「去小宇宙查看完整单集简介」「在小宇宙查看该单集文稿」）。这份 RSS 被各大平台抓取后，**全平台的简介都不完整**。

这个代理会实时拉取你的小宇宙 RSS，把每集截断的简介换成完整版（从小宇宙单集网页取），删掉导流链接，其余内容一个字节都不改。你只要把各平台登记的 RSS 地址换成代理地址即可。

- 音频、播放统计、封面、分集信息全部原样透传，**不影响你后台的播放数据**。
- 不记录任何日志、不加任何统计。
- 新单集实时生效，无需手动操作。

---

## 一、小白快速开始（约 5 分钟，全程网页操作）

> 视频教程：TODO（待补充链接）

你需要：一个 Cloudflare 免费账号 + 你的小宇宙 RSS 地址。

1. 注册并登录 [Cloudflare](https://dash.cloudflare.com/)（免费）。
2. 左侧菜单进入 **Workers & Pages** → 点 **Create application** → **Create Worker**。
3. 给 Worker 起个名字（例如 `my-podcast-feed`），点 **Deploy** 先建出来。
4. 点 **Edit code**（编辑代码）进入在线编辑器。
5. 打开本仓库的 [`worker.js`](./worker.js)，**全选复制**，粘贴进编辑器，覆盖掉原有内容。
6. 找到文件最上方的「配置区」，只改一行——把你的小宇宙 RSS 地址填进 `FEED_URL`：
   ```js
   const CONFIG = {
     FEED_URL: "https://feed.xyzfm.space/xxxxxxxx",  // ← 改成你自己的地址
     CACHE_HOURS: 12,
     REFRESH_SECRET: "",
     TOP_NOTE: "",  // 可选功能，见「进阶用法」
   };
   ```
   > 不知道自己的 RSS 地址？在小宇宙创作者后台的分发/RSS 设置里能找到，通常形如 `https://feed.xyzfm.space/xxxxxxxx`。
7. 点右上角 **Deploy**（部署）。
8. 部署完成后，你的代理地址就是 Worker 的网址，形如：
   ```
   https://my-podcast-feed.你的用户名.workers.dev/
   ```
   免费的 `*.workers.dev` 域名开箱即用，不用买域名。
9. 在浏览器里打开这个地址，能看到一堆 XML、且单集简介是完整的，就成功了。

接下来把各平台的 RSS 换成这个地址（见下一节）。

---

## 二、各平台怎么换 RSS 地址

各平台的收录一般是「你提交一个 RSS 地址，平台定期来抓」。把原来提交的小宇宙地址改成你的代理地址即可，**不用重新提交播客、不会丢历史**。

- **Apple Podcasts**：登录 [Podcasts Connect](https://podcastsconnect.apple.com/) → 选中你的节目 → 找到 RSS Feed / 「更新 RSS 源地址」的入口，替换地址后保存。
- **Spotify**：登录 [Spotify for Creators](https://creators.spotify.com/)（原 Spotify for Podcasters）→ 节目设置 → RSS 源地址处替换。
- **YouTube**：在 [YouTube Studio](https://studio.youtube.com/) 的播客/RSS 设置里更新 RSS 地址（YouTube 对 RSS 换源支持有限，以后台实际入口为准）。

> 换源后各平台通常要几小时到一天才会重新抓取生效，耐心等待即可。

---

## 三、进阶用法

### 给含图片的单集加「去小宇宙看完整图文版」链接（`TOP_NOTE`）
Apple Podcasts 和 Spotify **不渲染**简介里的图片（`<img>` 会被平台客户端剥掉，这是平台策略，任何代理都无法绕过）。如果你的 shownotes 里有配图，可以打开这个可选功能：代理会在**含图片的**单集简介顶部插入一行你自定义的提示链接，把想看图的听众引导回小宇宙单集页（顺带引流）。没有图片的单集不会被打扰。

在配置区把 `TOP_NOTE` 设为一段 HTML，其中 `{url}` 会自动替换成该集的小宇宙单集页地址：
```js
TOP_NOTE: '<p>🖼️ 当前平台不显示配图？<a href="{url}">去小宇宙查看完整图文版 →</a></p>',
```
留空 `""` 即关闭（默认关闭）。支持图片的泛用客户端（如 Pocket Casts）会同时显示图片和这行链接，无碍观感。

### 用环境变量配置（可不改代码）
`worker.js` 里的配置区常量可被环境变量覆盖，优先级：**环境变量 > 配置区**。在 Cloudflare 后台 Worker 的 **Settings → Variables** 里加：
- `FEED_URL`：你的小宇宙 RSS 地址
- `CACHE_HOURS`：缓存时长（小时），可选
- `REFRESH_SECRET`：手动刷新口令，可选（建议存为加密 Secret）
- `TOP_NOTE`：含图单集顶部的提示链接 HTML，可选（见上一节）

### 用 wrangler 命令行部署
参见 [`wrangler.toml.example`](./wrangler.toml.example)。复制为 `wrangler.toml`、改好 `FEED_URL`，然后 `npx wrangler deploy`。

### 绑定自有域名
在 Worker 的 **Settings → Domains & Routes** 里绑定自定义域名，得到形如 `https://feed.你的域名.com/` 的地址，比 `*.workers.dev` 更稳妥、更好看。

### 手动刷新缓存（`/refresh`）
完整简介默认缓存 `CACHE_HOURS` 小时（默认 12h）。若你刚编辑了旧集简介、想立刻生效：
1. 在配置区或环境变量里给 `REFRESH_SECRET` 设一个口令（例如 `my-secret-123`）。
2. 访问 `https://你的地址/refresh?key=my-secret-123`，即清空缓存、下次抓取重取。

`REFRESH_SECRET` 留空时，`/refresh` 接口直接返回 404（默认关闭）。

### 缓存时长 `CACHE_HOURS`
控制完整简介缓存多久。改小 → 更快跟上旧集编辑，但抓取更频繁；默认 12 小时对绝大多数人足够。
> 说明：如果你编辑的内容落在旧集简介的**前约 500 字**内，代理会立刻察觉并重抓，不用等缓存过期；只有编辑落在 500 字之后才依赖 `CACHE_HOURS` 兜底。新单集永远实时生效。

---

## 四、工作原理（文字版）

```
听众/平台的播客客户端
        │  请求 RSS
        ▼
   本代理 (Cloudflare Worker)
        │  ① 实时拉取你的小宇宙原始 RSS
        │  ② 逐集检查简介是否被截断（看有没有「去小宇宙查看完整单集简介」这句）
        │  ③ 截断的集：抓对应小宇宙单集网页，取出完整 shownotes
        │  ④ 用完整版替换简介，删掉导流链接；其余（音频、封面、分集信息）原样不动
        ▼
   返回修复后的完整 RSS
```

- 只改动 `<description>` 与 `<content:encoded>` 两处内容，其余字节原样透传。
- 抓取到的完整简介会缓存（Cloudflare 内置缓存，对你不可见），减少对小宇宙的请求。
- 某一集抓取失败时，该集**自动保留原来的截断版**，feed 绝不会因此挂掉。
- 未来小宇宙若恢复完整简介，代理会自动直通、无需改动。

---

## 五、隐私承诺

- **不记录任何日志**：请求路径里没有任何 `console.log`，不落任何访问记录。
- **不加任何统计**：不接任何埋点、分析、第三方脚本。
- **音频不经过代理**：`<enclosure>` 里的音频地址一个字节都不改，听众下载音频仍直连小宇宙 CDN，不经过本代理。
- **不影响后台播放统计**：音频地址里的播放统计跳转链接被完整保留，你在小宇宙后台看到的播放数据不受影响。

---

## 六、局限说明

- **依赖小宇宙页面结构**：完整简介取自小宇宙单集网页里的数据。若小宇宙改版导致提取失效，需要更新代码里的 `extractShownotes` 函数（`worker.js` 中唯一负责提取的函数，已单独标注）。届时相关集会自动降级为截断版，不会报错。
- **刚部署时个别旧集可能短暂显示截断版**：首次访问时代理要逐集抓取完整简介，偶发抓取失败的集会先保留截断版，等平台下次抓取时自动补全（通常几分钟到几小时）。这是正常现象，不需要处理。
- **无后台换源入口的平台无法生效**：如果某个收录平台不支持自己修改 RSS 地址，就无法用上本代理。
- **不做的事**：不提供统计、不做多租户、不含一键部署按钮（TODO）。

---

## 本地测试

仓库带一个端到端测试脚本，会真实联网拉取 feed 和小宇宙单集页做验证：

```bash
node test/local-test.mjs https://feed.xyzfm.space/xxxxxxxx
```

（把地址换成你自己的真实 RSS。为保护隐私，脚本不内置任何真实地址，必须从命令行传入。）

---

## License

[MIT](./LICENSE)
