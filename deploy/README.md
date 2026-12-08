# sceread · 代码上传脚本

用官方 `miniprogram-ci` 从「能联网的机器/云主机」直接上传，绕开开发者工具 GUI 的代理/网络怪病。

## 前置（一次性）
1. 登录 mp 后台 `mp.weixin.qq.com` → 开发管理 → 开发设置 → 小程序代码上传
2. **生成并下载上传密钥**（一个 `.key` 文件），把它重命名为 `private.key` 放到本 `deploy/` 目录
   - 若提示 IP 白名单，把运行脚本的机器公网 IP 加进去
3. 确保运行环境能访问微信上传服务（公司内网/VPN 若拦截，请换手机热点或云主机）

## 运行
```bash
cd deploy
npm install
node upload.js
```

脚本会依次：
1. 上传前端 → 产出「上传版本」
2. 部署云函数 `hunyuanVision` / `hunyuanReading` / `paddleOcr` / `tts`

## 上传后（mp 后台手动两步）
1. 管理 → 版本管理 → 找到刚上传的 `0.1.0-beta` → **设为体验版**
2. 成员管理 → 体验者 → 添加测试人员微信号 → 他们扫码即可体验

## 说明
- appid 与云环境 ID 通过环境变量 `MP_APPID` / `CLOUD_ENV` 传入（或改 `upload.js` 顶部占位符）
- 所有密钥（MiniCPM / 云函数）均在服务端云函数内，不进入客户端包
- `private.key` 切勿提交到代码仓库
