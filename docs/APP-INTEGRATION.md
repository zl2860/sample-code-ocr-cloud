# APP 接入说明

这份文档给负责手机 APP 的 agent。云服务已经就绪，手机端只需要接下面这些接口。

## 现有上传协议

云服务兼容 APP 现在的个人云协议。APP 不用改上传代码，只改 `PERSONAL_CLOUD_CONFIG` 的地址和 token。

认证头：

```http
Authorization: Bearer <APP_TOKEN>
```

磁盘上的旧配置 `OAI-Sites-Authorization` 也接受。

接口：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| `GET` | `/api/health` | 存活检查，不需要认证 |
| `GET` | `/api/library` | 读取全部设备快照 |
| `HEAD`、`GET`、`PUT` | `/api/photos/:sha256` | 图片存在性、下载、上传 |
| `GET` | `/api/devices/:deviceId/snapshot` | 读取当前摘要和 revision |
| `PUT` | `/api/devices/:deviceId/snapshot` | 上传整机快照 |
| `GET` | `/api/app/recognitions` | 拉取云端识别和人工复核结果 |
| `GET` | `/api/app/state?device=...` | 拉取合并了识别结果的完整状态 |
| `POST` | `/api/app/photos/presign` | 申请 COS 直传地址 |

图片上传仍然支持 APP 现有的 JSON 格式：

```json
{ "dataUrl": "data:image/jpeg;base64,..." }
```

单张图片解码后不超过 2 MB。快照请求不超过 4 MB。快照和图片的结构保持 APP 现有的个人云协议。

## 直传 COS

先向云服务申请上传地址：

```http
POST /api/app/photos/presign
Authorization: Bearer <APP_TOKEN>
Content-Type: application/json

{
  "hash": "图片内容的 SHA-256",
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
  "expiresAt": "2026-12-24T06:15:00.000Z"
}
```

APP 用返回的 URL 和 headers 上传图片原始字节。上传完成后，快照里的 `photos` 仍然按 APP 现在的格式写，把 `sampleId` 映射到 SHA-256。

服务端在快照上传时会检查照片是否已经在存储里，没上传完会返回 409。

本地开发时没有 COS，`provider` 是 `local`，URL 指向 `PUT /api/photos/:hash`。APP 继续用 `Authorization` 头上传，内容类型用返回的 headers。

## 拉取识别结果

云服务把识别结果保存在独立的结果层，不改 APP 上传的原始快照。APP 通过下面接口读取：

```http
GET /api/app/recognitions?device=<deviceId>
Authorization: Bearer <APP_TOKEN>
```

每条结果：

```json
{
  "deviceId": "device-1",
  "sampleId": "sample-1",
  "recognition": {
    "candidates": [
      { "text": "LQ123456", "confidence": 0.97 },
      { "text": "LQ123458", "confidence": 0.02 }
    ],
    "status": "confirmed",
    "scoreKind": "model-estimate",
    "threshold": 0.95,
    "model": "deepseek-vl",
    "at": "2026-12-24T06:00:00.000Z",
    "reviewedAt": "2026-12-24T06:05:00.000Z"
  },
  "code": "LQ999999",
  "source": "manual",
  "reviewedAt": "2026-12-24T06:05:00.000Z",
  "updatedAt": "2026-12-24T06:05:00.000Z",
  "updatedBy": "复核员"
}
```

也可以在 `GET /api/app/state?device=<deviceId>` 里直接拿到合并了结果的完整状态。它和 APP 的状态结构一致，样本里多了 `photo` 和 `recognition`。

## APP 端合并规则

现在 APP 有 `SET_SAMPLE_RECOGNITION` 和 `EDIT_SAMPLE` 两个操作。云服务结果应该按下面方式合并：

1. 样本还没有 `recognition`，云端有识别结果时，按云端写入识别候选和状态。
2. 云端识别状态是 `assigned` 时，如果样本本地 `code` 为空，可以写入候选第一名，来源设为 `handwriting`。
3. 云端状态是 `review` 或 `unreadable` 时，保留候选项，不自动写编号。
4. 云端状态是 `confirmed` 时，保留 `reviewedAt`，以云端人工确认的 `code` 为准。
5. 本地有待同步编辑、且本地 `updatedAt` 比云端结果新时，不要覆盖本地修改。
6. 不要把本地的空 `recognition` 覆盖到云端已经有结果的样本上。

识别状态和候选校验沿用 APP 现有的 `shared/handwriting.mjs`。云服务生成的结果已经通过同一个 `normalizeHandwriting`。

## 账号和邀请码

目前网页只支持邀请码进入，还没有账号登录。APP 端原来的团队账号接口和这个云服务还没打通。

APP 开发 agent 先接上传和结果回读。账号和成员权限等网页账号准备好后再一起接。

## 不修改现有 APP 文件

云服务开发和测试过程中没有修改 `样本录入APP` 目录里的任何文件。APP 端改动由负责 APP 的 agent 在自己的分支完成。
