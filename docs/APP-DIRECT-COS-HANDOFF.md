# APP 直传 COS 和识别结果回读交接

这份文档交给负责 `样本录入APP` 的 agent。云服务已经提供直传和结果回读接口，APP 端按这份清单改。云服务仓库这次没有修改 APP 文件。

## 范围

要完成两件事：

1. 照片不再经过云服务转发，改成服务端签名后由 APP 直接 PUT 到腾讯 COS
2. APP 从云服务拉取识别和人工复核结果，合并进本机样本，并在 APP 里显示

当前 APP 仍能走 `/api/photos/:sha256` 上传，兼容代码保留。直传是后续优化，结果回读是这次的重点。

## 已经就绪的云服务端

云服务地址是部署后的 HTTPS 域名，`APP_TOKEN` 在云服务 `.env` 里，APP 的 `PERSONAL_CLOUD_CONFIG` 使用同一个 token。

CORS 已给两个 WebView 来源配好：

```text
capacitor://localhost
http://localhost
```

已允许 `PUT`、`GET`、`HEAD`，允许头 `*`，暴露 `ETag`。

## 一、直传 COS

当前代码在：

```text
shared/personal-sync.mjs
  uploadPersonalSnapshot()
```

现在的流程：

```text
读本机照片
计算 SHA-256
HEAD /api/photos/:sha256
不存在就 PUT /api/photos/:sha256，body 是 { dataUrl }
最后 PUT /api/devices/:deviceId/snapshot
```

要改成：

```text
读本机照片
计算 SHA-256 和扩展名
POST /api/app/photos/presign
拿到 url、method、headers
把图片原始字节 PUT 到 url
最后 PUT /api/devices/:deviceId/snapshot
```

申请地址的请求：

```http
POST /api/app/photos/presign
Authorization: Bearer <APP_TOKEN>
Content-Type: application/json

{
  "hash": "64 位 SHA-256",
  "ext": "jpg",
  "size": 123456
}
```

返回：

```json
{
  "provider": "cos",
  "url": "https://...",
  "method": "PUT",
  "headers": { "Content-Type": "image/jpeg" },
  "expiresAt": "2026-12-24T08:15:00.000Z"
}
```

本地开发时 `provider` 是 `local`，URL 是云服务的 `/api/photos/:sha256`，这时仍然需要带回 `Authorization` 头。生产环境 `provider` 是 `cos`，APP 直接向返回的 URL 上传原始字节。

注意：

- `headers` 里的 `Content-Type` 必须原样发送，预签名 URL 是按这个头签的
- 上传完成后 `snapshot.photos[sampleId]` 仍然写 SHA-256，结构不变
- 现有的 `photoHash(dataUrl)` 可以继续用来算摘要，只需要从 dataUrl 拆出 mime 和字节
- APP 的 WebView 可以直接 `fetch(signed.url)`。如果改成原生 HTTP 实现，CORS 对原生请求不生效，但 URL 和 headers 仍然一样
- 本机已上传过的照片继续用 `knownPhotos` 去重
- 失败时不要发布快照，保留原文中的上传重试逻辑

云端在快照 PUT 时仍然会检查照片是否存在，没传完会返回 409。`/api/photos/:sha256` 兼容接口也不要删。

## 二、识别结果回读

云服务有两个接口：

```http
GET /api/app/state?device=<deviceId>
Authorization: Bearer <APP_TOKEN>
```

返回合并后的完整状态，样本里会多出：

```json
{
  "code": "2300910520",
  "source": "handwriting",
  "recognition": {
    "candidates": [
      { "text": "2300910520", "confidence": 0.98 }
    ],
    "status": "assigned",
    "scoreKind": "model-estimate",
    "threshold": 0.95,
    "model": "deepseek-flash",
    "at": "2026-12-24T08:05:05.985Z"
  },
  "reviewedAt": null,
  "photo": {
    "hash": "图片 SHA-256",
    "ext": "jpg",
    "url": "/api/web/images/<hash>.jpg"
  }
}
```

还有：

```http
GET /api/app/recognitions?device=<deviceId>
```

只返回识别和复核结果层，适合做增量合并。

APP 当前可以继续用原生桥接的 `personalCloudRequest` 拉这两个接口。`src/native.js` 的 `cloudRequest` 已经能处理 JSON GET。

建议在：

```text
src/store.js
  syncPersonalCloud()
```

在快照上传成功后增加一次拉取，另外在 APP 回到前台时和定时同步时再拉一次。

合并规则：

1. 用 `sample.id` 匹配本地样本
2. 云端有 `recognition`，本地没有时，写入云端结果
3. 云端 `status = assigned` 且本地 `code` 为空时，写入 `code`，来源写 `handwriting`
4. 云端 `status = review` 或 `unreadable` 时，只写入候选和状态，不自动写编号
5. 云端 `status = confirmed` 时，保留云端 `code`、`reviewedAt` 和人工确认状态
6. 本地样本有未同步编辑，且本地 `updatedAt` 比云端结果新时，不要覆盖本地
7. 本地没有识别结果时，不要用空的 `recognition` 覆盖云端结果
8. 不要覆盖本地没有上传到云端的盒子或样本

云服务返回的结果已经通过 APP 的 `normalizeHandwriting`，候选最多两个，候选置信度总和不超过 1。

## 三、APP 端界面

当前页面里还有：

```text
src/HandwritingReview.jsx
src/handwriting-service.js
```

`handwriting-service.js` 目前是明确禁用的适配器，APP 内不会真的识别。云服务已经接管 OCR，APP 端不要重新打开本地模型。

APP 端建议：

- 在盒子详情里显示“云端识别结果”状态
- 显示 `RecognitionSummary` 和候选值
- “待复核”的样本显示候选项，用户点候选后写本地编号
- 不再把 `recognizeBoxImage()` 接到本地或第三方模型
- “整盒手写识别”按钮可改成“查看云端识别”，或者直接移除

云服务网页里也可以复核，APP 端负责把结果回读并显示。两边的写回规则以云端 `confirmed` 为准。

## 四、验收

改完后在真实手机上检查：

- 照片上传后，COS 桶的 `images/<sha256>.jpg` 能直接找到
- 网页能显示新盒子、样本和原图
- 网页点“识别本盒”后，APP 能拉到识别状态和候选
- 本地自动赋值和待复核两种状态都能正确显示
- 网页人工确认后，APP 拉取到 `confirmed` 和 `reviewedAt`
- 断网时保留本机数据，恢复后补传
- 云端已有识别结果不会被 APP 的空状态覆盖
- 直传失败时不会发布不完整快照

云服务端当前测试覆盖了直传签名、快照、识别、复核和结果回读。APP 端可以按同样的场景补测试。

## 备注

云服务仓库的 `docs/APP-INTEGRATION.md` 是 API 契约，这份是 APP 代码级的交接清单。两边的数据模型不要改，继续使用现有的 `projects`、`boxes`、`samples`、`recognition` 结构。

APP 开发过程中不需要改云服务。若发现接口缺字段，先记录具体样本和响应，再回到云服务仓库处理。
