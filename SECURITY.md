# 安全策略

## 绝对不要提交的东西

本仓库**不含**任何真实凭据。如果你要 fork 或提交 PR，请同样遵守：

- API Key（SiliconFlow / 小米 MiMo 等）——只放云函数环境变量，不要写进代码或 `config.json`
- 小程序 AppID、云开发环境 ID
- `deploy/private.key`（微信代码上传私钥）
- `project.private.config.json`（本机私有配置，已在 `.gitignore` 中）

代码里已删除所有"环境变量缺失时回落到硬编码 key"的兜底分支——**这种兜底是泄露的主要来源**，缺失时应当直接报错。

## 关于 GitHub Secret Scanning 的一条已知误报

GitHub 会把 `wx069ba97219f66d99` 标记为 "Tencent WeChat API App ID"。这是**误报，请不要删除或"轮换"它**：

- 它是微信官方「同声传译」插件的 **provider AppID（插件提供方标识）**，腾讯在[微信开放社区](https://developers.weixin.qq.com/community/develop/doc/0004aa70d609e099c1d671b2a56009)和[官方开源示例 Face2FaceTranslator](https://github.com/Tencent/Face2FaceTranslator)中公开列出。
- 它是**标识符而不是凭证**：知道这个 ID 不能调用任何人的账号，也不能访问任何数据。
- 它必须写在 `miniprogram/app.json` 的 `plugins.WechatSI.provider` 里，删掉插件就完全不可用。
- 真正需要保密的是**你自己的**小程序 AppID 与云环境 ID——本项目已把它们替换成占位符。GitHub 的模式只按 `wx` + 16 位十六进制匹配，分不清这两种。

如果收到告警，请在 Security → Secret scanning alerts 中把它关闭为 **False positive**，说明如上。

## 报告漏洞

如果你发现安全问题（例如凭证泄露、可越权访问的云函数、会造成误报的识别缺陷），请不要开公开 issue，直接通过仓库主页的邮箱联系维护者。

## 关于识别准确性的安全边界

本项目是辅助工具。模型输出错误属于已知风险而非安全漏洞，但**如果你发现某类输入会稳定产生危险的错误引导**（例如把"红灯"读成"绿灯"、把药名读成另一种药），请按安全问题处理并附上复现样本。
