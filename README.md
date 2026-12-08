# OpenList Clipboard

基于 OpenList 存储的端到端加密在线剪贴板。一个剪贴板密钥对应一个剪贴板，服务端只保存剪贴板名称、密钥校验哈希和签名公钥，并代理 OpenList 存取密文。

## 功能

- 多剪贴板隔离：每个剪贴板有独立剪贴板密钥、签名身份、索引和 blob 路径。
- AES-256-GCM 客户端加密，OpenList 和网关不接触明文。
- 创建剪贴板需要 `CLIPBOARD_CREATE_PASSWORD`；加入剪贴板只需要 `olckey1...` 剪贴板密钥。
- 页面内容实时更新：同一后端实例下的同剪贴板设备写入后，其他已打开页面通过 SSE 刷新列表，不使用轮询。
- 手动剪贴板操作：上传文件、直接粘贴剪贴板或发送文本；系统剪贴板只在用户主动操作时读写。
- 文本中的 HTTP/HTTPS 和 `www.` 链接可直接点击打开。
- 大文件上传和下载显示浏览器与网关之间的实际字节进度和传输速度。
- 可选后台通知：配置 VAPID 后，浏览器关闭时也可通过 Web Push 收到泛化更新提醒。
- SolidJS/Vite 前端，支持文本、图片、文件的粘贴、拖拽、下载和本地预览；文本与图片按浏览器能力提供复制。

## 配置

复制 `.env.example` 为 `.env`，然后先改掉所有 `change-this...` 示例值。服务启动时会自动读取当前目录下的 `.env`。

### 应用参数

| 参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CLIPBOARD_ADDR` | 否 | `:8080` | 后端监听地址。Docker 镜像内部固定监听 `:8080`。 |
| `CLIPBOARD_ALLOWED_ORIGIN` | 否 | 空 | 只在前端和 API 跨来源访问时需要填写，值必须是浏览器实际访问来源。前端由本服务直接托管时可以留空。 |
| `CLIPBOARD_CREATE_PASSWORD` | 是 | 无 | 创建新剪贴板时输入的管理口令。必须换成强随机值，不能使用示例值。 |
| `CLIPBOARD_MAX_BLOB_BYTES` | 否 | `52428800` | 单个密文 blob 最大字节数。前端会按该值计算分片大小。 |
| `CLIPBOARD_TRUST_PROXY_HEADERS` | 否 | `false` | 是否信任 `X-Forwarded-For` 作为客户端 IP。只在前面有可信反向代理时设置为 `true`。 |
| `CLIPBOARD_STATIC_DIR` | 否 | `frontend/dist` | 本地直接运行 Go 服务时的前端静态文件目录。Docker 镜像已内置 `/app/frontend/dist`，通常不要在 `.env` 中启用它。 |

### OpenList 参数

| 参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `OPENLIST_BASE_URL` | 是 | 无 | 已有 OpenList 的访问地址，例如 `http://127.0.0.1:5244`、`http://host.docker.internal:5244` 或同一 Docker 网络中的服务名地址。末尾斜杠会被自动去掉。 |
| `OPENLIST_USERNAME` | 是 | 无 | OpenList 用户名。建议为剪贴板单独创建服务账号。 |
| `OPENLIST_PASSWORD` | 是 | 无 | OpenList 密码。必须换成真实密码，不能使用示例值。 |
| `OPENLIST_OTP_CODE` | 否 | 空 | OpenList 登录需要二次验证码时填写。服务会缓存登录 token，重启后如果验证码过期需要更新。 |
| `OPENLIST_ROOT` | 否 | `/clipboard` | 存放剪贴板数据的 OpenList 虚拟路径。它是 OpenList 内部路径，不是宿主机目录，也不是 Docker volume。 |
| `OPENLIST_CLIENT_ID` | 否 | `openlist-clipboard-gateway` | 调用 OpenList API 时发送的客户端 ID。通常保持默认。 |

### 通知参数

| 参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CLIPBOARD_VAPID_PUBLIC_KEY` | 否 | 空 | Web Push 公钥。 |
| `CLIPBOARD_VAPID_PRIVATE_KEY` | 否 | 空 | Web Push 私钥。 |
| `CLIPBOARD_VAPID_SUBJECT` | 否 | 空 | Web Push subject，例如 `mailto:admin@example.com`。 |

三项 VAPID 参数必须同时填写才会启用 Web Push。生成命令：

```sh
go run ./cmd/server --generate-vapid
```

未配置 VAPID 时，“通知”开关仍可在页面打开时使用系统通知或页内提示，但浏览器关闭后不会收到 Web Push。推送通知只包含“剪贴板内容已更新”这类泛化提示，不包含明文内容、文件名或预览。

## 接入已有 OpenList

本项目不会启动或管理 OpenList，只通过 OpenList API 读写密文文件。接入已有 OpenList 时按下面整理：

1. 在 OpenList 中准备一个已有挂载空间下的目录，例如 `/clipboard`、`/data/clipboard` 或 `/nas/apps/clipboard`。这里的路径是 OpenList 页面里看到的虚拟路径。
2. 建议创建单独用户，例如 `clipboard`，并把读、写、创建目录、删除文件权限限制在该目录范围内。
3. 把 `OPENLIST_ROOT` 设置为上面的虚拟路径。首次启动时服务会确保 `{OPENLIST_ROOT}/v1/groups` 等目录存在。
4. 确认本应用容器能访问 `OPENLIST_BASE_URL`：OpenList 在宿主机上时常用 `http://host.docker.internal:5244`；OpenList 和本应用在同一个 Compose 网络里时使用服务名，例如 `http://openlist:5244`；OpenList 在另一台机器上时使用那台机器的内网地址。
5. 启动后检查 `GET /api/health`，再创建第一个剪贴板。

不要把宿主机目录挂载到 `openlist-clipboard` 容器来存数据。所有剪贴板数据都应写入 OpenList 的已有挂载空间，由 OpenList 负责底层存储。

生成的 OpenList 路径形如：

```text
{OPENLIST_ROOT}/v1/groups/{groupId}/group.json
{OPENLIST_ROOT}/v1/groups/{groupId}/index.enc
{OPENLIST_ROOT}/v1/groups/{groupId}/push-subscriptions.json
{OPENLIST_ROOT}/v1/groups/{groupId}/blobs/YYYY-MM/{clipId}.bin
```

## 本地运行

要求：

- Go 1.26 或更新版本。
- Node.js `^20.19.0 || >=22.12.0`。前端使用 Vite 8，低于此范围的 Node 版本会在安装或构建时报 engine 错误。

1. 复制 `.env.example` 为 `.env`，修改创建口令和 OpenList 连接信息。
2. 安装前端依赖并构建静态文件：

   ```sh
   cd frontend
   npm install
   npm run build
   ```

3. 启动后端：

   ```sh
   go run ./cmd/server
   ```

4. 打开 `http://localhost:8080`，创建第一个剪贴板或用剪贴板密钥加入已有剪贴板。

开发前端时可运行 `npm run dev`，Vite 会把 `/api` 代理到 `http://127.0.0.1:8080`。

## Docker

Dockerfile 使用 Node 26 构建前端、Go 1.26 构建后端，并把构建后的静态文件打进最终镜像。镜像只包含本应用，不包含 OpenList。

```sh
docker build -t openlist-clipboard:local .
docker run --rm -p 8080:8080 --env-file .env openlist-clipboard:local
```

使用 compose 示例：

```sh
cp compose.example.yml compose.yml
docker compose --env-file .env -f compose.yml up -d --build
```

Compose 默认把本应用发布到宿主机 `8080` 端口。OpenList 在宿主机运行时，示例里的 `host.docker.internal` 会通过 `extra_hosts` 映射到宿主机网关；如果你的 Docker 环境不支持该映射，请把 `OPENLIST_BASE_URL` 改成容器可访问的实际地址。

## 粘贴、复制与实时更新

- 输入框下方提供“上传文件”“直接粘贴剪贴板”“发送”。也支持键盘粘贴和拖拽文件。
- 上传保留文本原文。预览和全文可点击 `http://`、`https://`、`www.` 和 `t.bilibili.com/…` 这类裸域名链接。无协议的链接跳转时补 `https://`。预览末尾被截断的链接在取得全文前保持不可点击。链接在新标签页打开并使用 `noopener noreferrer`。
- 传输进度按文件的密文字节数计算，速率每 250 毫秒更新，取浏览器与网关之间最近 3 秒的平均值。展开页首的“传输诊断”可查看当前或最近一次传输的本地准备、解密校验、写入和重试等待，也能看到最慢一次请求的网关处理和 OpenList / 上游 I/O 用时，其中包括会话和提交请求。各阶段可并行，收发和未定位的等待可能包含浏览器、代理或网络延迟。浏览器下载交给系统后的写入由浏览器管理。旧网关可继续传输，诊断中缺少的服务端计时显示为“无数据”。
- 系统剪贴板读写通常需要 HTTPS 或 localhost、前台页面和浏览器授权。启动、聚焦、切回页面以及远端更新均不会自动读取或写入系统剪贴板；旧版同步设置会在启动时清理。
- 图片复制仅写入标准 PNG；JPEG、WebP、GIF 等先真实解码并转成 PNG，动画复制静态帧。点击时立即发起写入，异步下载、解密和转码作为 `ClipboardItem` 的 Promise 数据。写入被拒绝时可再次复制已准备的 PNG 或文本；结果只在内存保留 60 秒，取消、切换剪贴板或页面清理时释放。历史自定义格式仍支持手动粘贴读取。
- 复制按钮按安全上下文、写入接口和 PNG 格式声明显示，缺少 `ClipboardItem.supports()` 时允许点击验证。一次权限拒绝或图片准备失败不会永久隐藏复制按钮。普通文件提供下载及实际文件受支持时的系统分享；大图预览保留长按菜单，并提供下载原图和可用的分享入口。
- 下载方式有“浏览器下载”和“保存到本地”两档，本机记住选择，默认使用浏览器下载。这一档完全跳过保存位置接口，解密及校验后按原文件名、MIME 触发 Blob 下载，显示“已发起下载”；真实“再次下载”链接保留 60 秒，可用新点击重试而不重复下载、解密。
- “保存到本地”在点击时请求保存位置，再逐片写入。接口缺失、宿主拒绝、权限或写盘失败会提供“改用浏览器下载”；取消选择、网络失败、校验失败和用户中止分别处理。系统分享先准备实际 File 并检查文件分享能力，再通过新的点击打开，显示“已打开系统分享”。
- 实时列表更新使用 SSE，不使用轮询，也不修改系统剪贴板。
- 网络断开、OpenList 临时 `5xx` 或限流 `429` 会保持实时连接重试；远端剪贴板不存在、签名失败或密钥失效时会停止重连。
- 停止重连不会自动删除本机保存的剪贴板密钥。用户可以通过“增加密钥”返回已保存列表重新打开，也可以切换、忘记本机记录或重新加入。
- 通知开关位于页首，按本机剪贴板保存。Windows 使用系统通知自身的计数，不额外设置 Web Badging 数字角标，启动时清理旧的应用角标；通知的 badge 图标保持启用。其他平台继续使用浏览器支持的应用角标。

## 剪贴板密钥

- 首台设备点击“创建剪贴板”会生成剪贴板密钥，并从该密钥确定性派生剪贴板 ID、密钥校验哈希和 ECDSA P-256 签名身份。
- 剪贴板密钥格式为 `olckey1.<base64url-key>`，是加入剪贴板的唯一凭据。
- 已打开剪贴板可生成二维码，其他设备扫码或粘贴密钥后加入同一剪贴板，并从服务器读取剪贴板名称。
- “增加密钥”返回创建/加入页面，同时保留本机已保存密钥；在“已保存剪贴板”列表点击“打开”即可返回。只有“忘记密钥”会删除对应本机记录，重复加入同一密钥不会新增重复条目。
- 服务端保存剪贴板名称、签名公钥和密钥校验哈希，不保存剪贴板密钥或签名私钥。
- 大文件会按分片在浏览器端加密，并在本机 IndexedDB 缓存密文分片；缓存不保存明文。同一失败分片的重试复用已生成的密文。
- 邀请 key 解码后的 32 字节直接作为 AES-256 内容密钥；索引、单 blob 和分片共用该 key，保持历史格式兼容。GCM 使用随机 96 位 nonce 和显式 128 位 tag，分片序号、分片集 ID、明文长度受 AAD 认证。

## 安全边界

- 服务端只接收密文 blob、随机 ID、大小、hash 和组公钥。
- 原始文件名、文本内容、MIME 类型、过期时间都只存在于加密索引里。
- 内容过期清理由已解锁的前端执行；服务端负责限制大小、路径、签名和请求频率，并恢复上传提交及清理未提交分片。
- ECDSA P-256 请求认证尚不具备后量子安全性。AES-256 内容加密与请求认证的安全边界不同。
- 本机保存的邀请 key，以及可在该站点执行的同源脚本，是密钥安全边界；获取 key 可读取该剪贴板并派生请求签名身份。


## 分片传输与恢复

默认分片为 4 MiB，服务器密文限额更小时相应减小。桌面上传、下载网络并发为 3，移动端为 2；加密准备并发分别为 2、1，活动传输缓冲预算分别为 64、32 MiB，预算会降低并发数量。下载并发获取密文，按序认证解密及写盘；历史大单 blob 仍需先完整取得密文。

默认组装 Blob 分片并交给浏览器下载，完整文件仍占用 Blob 存储。主动选择“保存到本地”且支持 `showSaveFilePicker` 时，在点击中选择保存位置，再逐片写盘，全部认证、长度和可选内容摘要确认并成功关闭写入器后显示“已保存”。对象 URL 在 60 秒后或取消、离开剪贴板及页面清理时释放。摘要准备、加解密、网络和写盘均可中止；切换剪贴板也会先中止当前任务。已提交的上传不会因中止删除内容。

网络错误及 `5xx` 每片最多请求三次，`429` 遵守 `Retry-After` 并将当前任务网络并发降为 1。分片接口与 blob 下载共用每 IP 每分钟 600 次预算，控制接口保持每分钟 120 次。上传成功同时要求分片确认与加密索引提交确认；索引冲突最多合并重试三次。

组目录的 `transfers/{id}.json` 保存预分配 blob ID、密文长度、摘要、状态和加密提交日志。启动恢复未完成提交；每 5 分钟检查清理，闲置 24 小时的上传进入中止流程，完成结果保留 24 小时。取消记录在保留期内重复清理，以处理远端失败或晚到存储写入。方案针对单后端实例部署。

本轮下载、保存和复制验证见 [delivery-validation.md](docs/delivery-validation.md)；此前性能对照、后端恢复及操作系统验收记录见 [implementation-validation.md](docs/implementation-validation.md)。
