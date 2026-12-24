# 样本编码识别云

用腾讯 COS 存手机录入的样本照片，用网页跑识别和人工复核。手机 APP 现有的个人云协议可以直接接进来，另一个 agent 后续可以在 APP 里补上 COS 直传和识别结果回读。

![手机录入、腾讯 COS 和复核网页](docs/architecture.svg)

![云复核工作台](docs/review-web.png)

## 当前状态

已经完成的：

- 手机 APP 现有的个人云协议：`/api/photos/:sha256`、`/api/devices/:id/snapshot`、`/api/library`
- 腾讯 COS 存储照片，带本地磁盘兜底
- 设备快照和复核记录镜像到 COS 的 `records/` 目录，SQLite 负责查询
- 邀请码进入网页，网页里按盒子、按样本复核
- 独立后端调用视觉模型，产出 APP 的 `recognition` 结构
- 网页复核结果写回云端，APP 可以通过 API 读取
- 识别结果和图片导出 CSV
- 手机 APP 直传 COS 的预签名接口
- APP 字段、识别状态、图片结构都按 APP 源码对齐
- 用 APP 自己的 `uploadPersonalSnapshot` 实测过上传，照片和快照都能被网页读到

还没有完成的：

- 网页账号登录。现在只有邀请码
- APP 端的 COS 直传代码和识别结果拉取代码。这部分由 APP 开发 agent 接
- 真实腾讯 COS 和真实视觉模型的联调。代码已实现，测试使用本地存储和模拟模型

## 运行

需要 Node.js 22.13 或更新版本。云服务没有前端构建步骤，网页是静态文件。

```bash
cd sample-code-ocr-cloud
npm ci
cp .env.example .env
# 编辑 .env，设置 APP_TOKEN、INVITE_CODES、COS 和视觉模型
npm start
```

打开 `http://127.0.0.1:8790`，输入邀请码进入。

开发时用本地文件保存照片，不填 COS 配置即可。`.data/` 不会提交到 Git。

检查当前存储能不能读写：

```bash
npm run check:storage
```

它会往 `records/checks/` 写一个很小的探针再读回。本地模式写 `.data/records/checks/`，配置 COS 后写 COS。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `APP_TOKEN` | 手机 APP 调用上传接口用的令牌 |
| `INVITE_CODES` | 网页邀请码，多个码用逗号分开 |
| `COS_SECRET_ID`、`COS_SECRET_KEY` | 腾讯云密钥，只在服务器上使用，不放进 APP |
| `COS_BUCKET`、`COS_REGION`、`COS_PREFIX` | COS 存储桶、地域和图片目录 |
| `COS_RECORD_PREFIX` | COS 里存放设备快照和复核记录的目录，默认 `records/` |
| `VISION_API_BASE` | 兼容 OpenAI 的接口地址 |
| `VISION_API_KEY`、`VISION_MODEL` | 视觉模型密钥和模型名 |
| `PUBLIC_ORIGIN` | 线上 HTTPS 地址，用于预签名上传地址和 Cookie |
| `DATA_DIR` | 数据库和本地照片目录 |

`VISION_API_BASE` 是服务请求 `/chat/completions` 前面那一段。DeepSeek 填 `https://api.deepseek.com`，模型用 `deepseek-flash`。阿里云百炼填 `https://dashscope.aliyuncs.com/compatible-mode/v1`，模型可以用 `qwen3.8-flash`。服务会在这段地址后面拼 `/chat/completions`。

## 手机 APP 怎么接

当前 APP 用的是个人云 token 模式。它不用改上传协议，只要把 `PERSONAL_CLOUD_CONFIG` 里的地址和令牌换成这个云服务：

```json
{
  "url": "https://你的域名",
  "token": "和 APP_TOKEN 相同的值"
}
```

APP 现有的 `npm run personal-cloud-server` 启动方式和数据设置先保留。手机上原来的记录和照片不会重建。

APP 开发 agent 要补的部分：

- 把照片上传切成 `POST /api/app/photos/presign` 后直传 COS
- 从 `GET /api/app/state` 或 `GET /api/app/recognitions` 拉识别结果，合并进本机样本
- 保留已有的 `recognition` 结构，别用本机空值覆盖云端已经确认的结果
- 在 APP 里把 `code`、`recognition.status = confirmed` 和 `reviewedAt` 显示出来

接口和字段见 [APP 接入说明](docs/APP-INTEGRATION.md)。代码级改造清单和验收步骤见 [APP 直传 COS 和识别结果回读交接](docs/APP-DIRECT-COS-HANDOFF.md)。

## 视觉识别

识别在云服务里独立运行，不依赖 DSH 桌面端在线。它复用 [DSH 样本编码识别插件](https://github.com/zl2860/dsh-sample-code-ocr) 的标签裁切、四方向旋转、两遍读取和候选逻辑，最后按 APP 的识别字段返回：

```json
{
  "candidates": [
    { "text": "LQ123456", "confidence": 0.97 },
    { "text": "LQ123458", "confidence": 0.02 }
  ],
  "status": "assigned",
  "scoreKind": "model-estimate",
  "threshold": 0.95,
  "model": "模型名",
  "at": "2026-12-24T06:00:00.000Z"
}
```

`assigned` 会自动写出编号，`review` 和 `unreadable` 留给人工。人工确认后状态变成 `confirmed`。

网页顶部会显示识别服务是否已配置。没配置时可以人工填写，但“识别本盒”按钮会禁用。

## 网页

网页有三栏：

- 左边是设备选择器、盒子列表和每个盒子的识别进度
- 中间是盒子里的样本列表，显示当前编号和状态
- 右边是原图、候选值、编号输入框和确认按钮

候选值最多两个，和 APP 当前的识别结构一致。选候选会填入编号，点“确认并保存”会写回云端。

“识别本盒”会处理这个盒子里还没有识别、没有编号、来源是手写拍照的样本。识别过程中页面会显示进度，完成后自动刷新。

“导出 CSV”会按常用核对字段导出，包含样本 ID、项目、盒子、格位、编号、识别状态、候选值、模型和图片哈希。

## 部署

```bash
docker build -t sample-code-ocr-cloud .
docker run -d --name sample-code-ocr-cloud \
  --env-file .env -p 127.0.0.1:8790:8790 \
  -v "$PWD/.data:/app/.data" \
  sample-code-ocr-cloud
```

前面的 Caddy 或 Nginx 负责 HTTPS 和域名。

Caddy 示例：

```caddyfile
ocr.example.com {
    reverse_proxy 127.0.0.1:8790
}
```

`.env` 里设置 `PUBLIC_ORIGIN=https://ocr.example.com`。COOKIE 会自动加 `Secure`，预签名上传地址也会用这个域名。

不要把 `.env`、`APP_TOKEN`、COS 密钥提交到 Git，也不要放进手机 APP。APP 只拿用户令牌，临时上传资格由服务端生成。

## 测试

```bash
npm test
```

测试覆盖邀请码、APP 快照上传、照片存取、网页登录、识别任务、识别结果回写、人工复核、APP 拉取结果、COS 记录镜像、COS 直传 URL 签名和 CSV 导出。视觉模型使用本地模拟服务，不发出外部请求。另外用 APP 仓库里未经修改的 `shared/personal-sync.mjs` 跑过一次真实上传，快照和照片都成功写进云服务。

## 还没做的账号登录

当前只有邀请码。邀请码存在 `.env` 或数据库里，适合团队内测。账号、成员、权限和邀请码管理还没有做。APP 现有的团队账号系统也没有和这个云服务打通。

下一步可以把邀请码变成“每个邀请码对应一个团队”，再接上面的账号登录。

## 许可

MIT
