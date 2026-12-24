# 部署说明

## 1. 资源

- 一台能跑 Node.js 22.13 的服务器
- 一个腾讯 COS 存储桶
- 一个 HTTPS 域名
- 一个兼容 OpenAI 的视觉模型接口和密钥

手机通过 HTTPS 上传，腾讯 COS 只接受服务端保存的密钥。网页用户只拿到邀请码。

## 2. 腾讯 COS

在腾讯云控制台创建存储桶，记下：

- SecretId
- SecretKey
- Bucket
- Region

建议给存储桶单独建一个子账号，只给这个存储桶的读写权限。图片目录由 `COS_PREFIX` 控制，默认 `images/`。设备快照和复核记录会镜像到 `COS_RECORD_PREFIX`，默认 `records/`。

不要在手机 APP 里放 SecretId 和 SecretKey。手机APP直传时，服务端用预签名地址发临时上传资格。

## 3. 环境

```bash
cp .env.example .env
```

至少设置：

```text
APP_TOKEN=...
INVITE_CODES=...
COS_SECRET_ID=...
COS_SECRET_KEY=...
COS_BUCKET=...
COS_REGION=...
VISION_API_BASE=...
VISION_API_KEY=...
VISION_MODEL=...
PUBLIC_ORIGIN=https://你的域名
```

`PUBLIC_ORIGIN` 必须是线上 HTTPS 地址。没有它，预签名上传地址和 Cookie 会指向本机。

## 4. 数据目录

`DATA_DIR` 放数据库和本地缓存。部署到容器时挂载持久化卷。不要把 `.data` 放在临时容器目录。

## 5. 反向代理

Caddy：

```caddyfile
ocr.example.com {
    reverse_proxy 127.0.0.1:8790
}
```

Nginx：

```nginx
server {
    server_name ocr.example.com;
    client_max_body_size 6m;
    location / {
        proxy_pass http://127.0.0.1:8790;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
    }
}
```

## 6. 首次检查

打开：

```text
https://你的域名/api/health
```

返回：

```json
{
  "ok": true,
  "storage": "cos",
  "cosConfigured": true,
  "visionConfigured": true,
  "inviteRequired": true
}
```

先检查存储读写：

```bash
npm run check:storage
```

然后打开网页，用邀请码进入，确认盒子和样本能显示。

APP 的 `PERSONAL_CLOUD_CONFIG` 指向同一个域名和 `APP_TOKEN`，先在测试设备上传一条记录，确认网页能看到图片和样本。

## 7. 邀请码

临时邀请码可以放在 `INVITE_CODES`，多个用逗号分开。

需要多组邀请码时：

```bash
npm run invite
npm run invite -- my-code 说明文字
```

生成的邀请码同时存在数据库和 `.env` 都可以使用。账号登录做完后可以切到用户管理。
