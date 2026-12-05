# 下载、保存与复制兼容性验证

日期：2026-12-05。

## 本轮实现

- 所有平台默认“浏览器下载”，本机记住两档选择。浏览器下载从不调用保存位置接口；通过认证、长度及内容摘要校验后，保留原文件名和 MIME 发起下载。
- “保存到本地”由用户主动选择，在点击中调用保存接口并逐片写入。取消选择、保存权限、打开写入器、写盘、网络、认证校验和用户中止分别处理；成功关闭写入器后才显示“已保存”。
- 保存接口缺失或失败时保留“改用浏览器下载”；真实下载链接保留 60 秒，支持新点击重试，无须重复获取密文或解密。离开剪贴板、取消任务及页面清理时释放。
- 文件分享先准备实际 File 并检查该文件能否分享，再通过新的点击调用系统分享。普通文件不显示系统复制按钮，历史自定义格式继续支持手动读取。
- 图片先真实解码并转换为标准 PNG。写入失败后保留准备结果供新的点击重试；文本同样支持准备结果重试。一次权限或格式错误不会永久隐藏图片复制能力。图片大图保留系统菜单，并提供下载、可用的分享入口。
- 浏览器下载显示“已发起下载”，系统分享显示“已打开系统分享”；接口触发或写入成功均不作为外部应用粘贴完成的证据。
- 应用壳缓存版本更新为 `openclip-shell-v4`。明文继续只在浏览器本机解密。

## 自动验证

`npm test`：10 个测试文件、129 项测试通过。`npm run build`、`go test ./...` 通过。

新增回归覆盖默认档跳过立即拒绝的保存接口、偏好持久化、保存取消及错误分类、晚到的写入器清理、文件名与 MIME、零字节及分片数据、摘要错误、中止、链接释放、实际文件分享检测，以及 PNG/文本新点击重试。

本轮后端没有代码变更。ARM64 主机的 race 检查限制及此前性能对照，见 [此前验证记录](implementation-validation.md)。

## 真实浏览器

Linux 无头 Chromium 151.0.7922.173 与 Firefox 161.0.1 均通过本轮验证。原始结果：[Chromium](chromium-delivery-validation.json)、[Firefox](firefox-delivery-validation.json)。

| 验证项 | Chromium | Firefox |
|---|---|---|
| 原文件名、普通文件、零字节文件、三片文件的真实落盘内容 | 通过 | 通过 |
| 真实“再次下载”链接，无新增密文请求 | 通过 | 通过 |
| 默认档完全跳过存在且立即拒绝的保存接口 | 通过 | 通过 |
| 主动选择本地保存时调用保存接口，拒绝后显示后备入口 | 通过 | 通过 |
| PNG、JPEG、WebP、两帧 GIF 转成可再次解码的 4 × 3 PNG | 通过 | 通过 |
| 禁用 ImageBitmap/OffscreenCanvas 后的 HTML 兼容路径 | 通过 | 通过 |
| 损坏图片被拒绝 | 通过 | 通过 |
| 真实鼠标点击、延迟图片准备、标准 PNG 写入及浏览器 API 回读 | 通过 | 通过 |
| 粘贴进外部操作系统应用、移动端与 PWA 实体设备 | 未测试 | 未测试 |

测试使用独立构建的页面，调用真实 App、加解密、下载和图片转换代码；API 数据由本机加密夹具提供，不代表真实 OpenList 网络性能。图片剪贴板回读只得到 `image/png`，尺寸为 4 × 3；这是浏览器接口验证，不代表已经验收操作系统应用粘贴。

测试脚本已处理开发页面加载期间的重载、小视口提示遮挡控件、Firefox 文件创建早于字节写入，以及 BiDi 会话未结束导致下次无法建立会话的问题。最终运行采用独立构建的页面，并等待真实文件内容写全。

## 设备验收与建议

| 验收平台 | 程序提供的路径 | 仍须验证的设备行为 |
|---|---|---|
| Windows Chrome/Edge 及 Edge PWA | 浏览器下载；主动本地保存；PNG 复制 | 落盘与文件名、保存选择/取消、画图/聊天应用粘贴、Win+V |
| 安卓 Chrome/Samsung Browser 及 PWA | 默认下载；本地保存与实际文件分享分别检测 | 下载管理器接手、保存宿主流程、系统图片粘贴 |
| Via 等安卓 WebView 浏览器 | 默认档完全跳过保存接口；真实重试链接、大图及可用分享 | 同一设备、同一文件对照更新前/故障版/修复版的下载；记录 Via 与 WebView 版本 |
| 安卓 Firefox | 浏览器下载；文件分享按实际 File 检测 | 默认下载及重试、前台 PNG 写入、外部应用粘贴 |
| Safari、iOS/iPadOS 及主屏幕 PWA | 浏览器下载、大图、可用的文件分享和复制重试 | 文件保存/分享、再次点击、图片长按菜单、外部应用粘贴 |

本轮没有对应实体设备，上表均为待设备验收项，不记作通过。尤其不能通过 UA、`ClipboardItem.supports()`、`canShare()` 或 Promise 成功，推断图片已进入宿主的系统剪贴板。

Via 优先复测默认下载档，确认不再拉起文件选择器；若首次下载未接手，点击“再次下载”。图片写入被拒绝时重新点击；宿主持续拒绝则使用大图系统菜单、下载或可用分享。对普通文件使用下载或分享，不用应用自定义剪贴板格式冒充系统文件复制。

PWA 验收还应包含已安装旧版的更新：等待新服务工作线程生效，确认缓存为 v4、出现两档下载控件，再执行上述下载及粘贴检查。

## 重现浏览器测试

在 `frontend` 构建独立测试页面并启动本机预览：

```sh
node_modules/.bin/vite build --config tests/delivery.config.mjs
cp -R tests/fixtures /tmp/openclip-delivery-build/tests/
npm run preview -- --outDir /tmp/openclip-delivery-build --host 127.0.0.1 --port 5187 --strictPort
```

以隔离目录启动 Chromium：

```sh
chromium --headless --no-sandbox --disable-gpu --user-data-dir=/tmp/openclip-delivery-resume-chromium --remote-debugging-port=9247 about:blank
```

在 `frontend` 执行 `node tests/delivery.mjs`。可用 `OPENCLIP_TEST_ORIGIN`、`OPENCLIP_CHROME_DEBUG`、`OPENCLIP_DOWNLOAD_DIR`、`OPENCLIP_DELIVERY_REPORT` 指定地址及输出位置。

Firefox 使用隔离目录，启用 `--headless --no-remote --profile <目录> --remote-debugging-port 9239 about:blank`，在 `frontend` 执行 `node tests/firefox-delivery.mjs`。默认每次生成新下载目录；指定目录时应为空，避免浏览器自动重命名影响内容校验。脚本会等待实际文件字节写全，并结束自己建立的 BiDi 会话。可用 `OPENCLIP_FIREFOX_DEBUG` 及上述下载/报告变量覆盖默认值。

这些测试文件不会进入正常生产构建。
