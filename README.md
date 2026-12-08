# sceread

> 读作 **"see-read"**（/ˈsiːriːd/）—— 看懂，然后读出来。

一个面向视障用户的微信小程序：把手机摄像头看到的东西，变成听得懂的声音。

**中文名：我是你的眼** · WeChat Mini Program · MIT License

---

## 它能做什么

| 能力 | 流程 | 典型用途 |
|---|---|---|
| **场景描述** | 拍照 → 多模态模型 → 一段口语化描述 → 语音播报 | 判断前方是什么、手里拿的是什么、这件衣服什么颜色 |
| **读书看报** | 拍照 → 文档 OCR → 清洗 → 分片 → 逐段朗读 | 药盒说明书、信件、书页、合同、菜单 |

全程语音交互，支持语音唤醒指令与 1x–4x 倍速朗读，界面按"盲人可操作"设计（大热区、给读屏留的离屏播报节点）。

---

## 为什么这个仓库可能对你有点用

它不是一个能跑通就完事的 demo。下面这些是**在真机上撞出来的硬约束**，每一条都曾经让功能"看起来成功、实际完全无声"。如果你也在做小程序 + 云端语音/视觉，能省掉不少时间：

| # | 坑 | 真实现象 | 结论 |
|---|---|---|---|
| 1 | 云函数默认超时 **3 秒** | 外部 API 稍慢 → 函数被强杀 → `callFunction` 失败 → 前端静默降级 | 所有调外部 AI 的云函数**必须**显式 `"timeout": 60` |
| 2 | `wx.cloud.callFunction` 入参约 **1MB** 上限 | 手机原图 base64 超限，报 `data exceed max size`，**云端无任何日志** | 请求在传输层就被拒了，与云函数逻辑无关。图片必须阶梯压缩（本项目预算 380KB base64） |
| 3 | 二进制不能过 JSON 助手的 utf8 往返 | 云端日志显示"合成成功"，前端**完全无声** | `buf.toString('utf8')` 会破坏 mp3（实测中段 93.5% 字节损坏）。必须直接拿 `Buffer` 回传，**且 ID3 头是 ASCII，头部校验查不出这种损坏** |
| 4 | `InnerAudioContext.playbackRate ≠ 1.0` | 部分机型**完全静音且不报错**，部分机型有声但不变速 | 变速只能在**引擎侧**完成，前端一律 1x 播放 |
| 5 | WebAudio 变速 | `BufferSourceNode.playbackRate` 上限 2.0，且**变调** | 超过 2x 不要硬变调，本项目把 >2.4x 转交系统读屏（`aria-live` 离屏节点），由旁白/TalkBack 用系统倍速念 |
| 6 | `decodeAudioData` 会 **detach** 传入的 ArrayBuffer | 同一个 buffer 复用第二次就播不出来 | 每次从 base64 现解，不要缓存 ArrayBuffer |
| 7 | 云函数 `config.json` 里的 `env` 字段**不生效** | 改了没反应 | 环境变量必须在控制台配置 + 重新部署函数 |
| 8 | 推理模型默认思考 | 同一条请求从 ~1.2s 涨到 7s+，甚至 >90s 超时 | 请求里必须显式 `thinking: { type: 'disabled' }` |
| 9 | 多路音频同时播 | 调速提示、恢复提示、正文朗读叠在一起，听不清 | 加**全局单通道音频锁**，所有出声路径串行排队 |
| 10 | 调速提示走读屏会静默 | 用户没开读屏时，3x/4x 档下提示音彻底消失 | 正文与 UI 提示**必须分通道**：正文可走读屏，提示永远走云端 1x |

---

## 架构

```
小程序前端
  ├── 拍照 / 相册
  │     └── imageUtil.js  ── 阶梯压缩（OCR 走灰度、场景走彩色，预算 380KB base64）
  │           └── 三层守卫：前端压缩 → 载荷预检 → 云函数入参守卫
  ├── 场景描述 ──→ 云函数 hunyuanVision
  │                 └── 三级路由：SiliconFlow Qwen3.5-4B → MiMo flash → MiMo pro（各带独立超时）
  ├── 读书看报 ──→ 云函数 paddleOcr          （名字是历史遗留，实际调 SiliconFlow DeepSeek-OCR）
  │                 └── 超时不重试，失败立刻让前端回落视觉模型
  └── 朗读 ──────→ 云函数 tts
                    └── MiMo TTS（主，自然语言指令近似倍速）
                        → CosyVoice2（降级，speed 参数精确）
                        → 微信同声传译插件（兜底，固定 1x）
```

前端 `utils/` 一览：`tts.js`（音频通道与倍速路由）、`visionCall.js`（视觉/OCR 调用与文本清洗）、`imageUtil.js`（压缩）、`voiceControl.js`（语音指令）、`cameraCapture.js` / `cameraAuth.js` / `qualityCheck.js`（拍摄与画质把关）、`accelerometer.js`（摇一摇）、`rateBehavior.js`（倍速行为）、`visionDirect.js`。

---

## 快速开始

> 本项目**不含**任何 appid、云环境 ID 或 API Key，全部需要你自备。

### 1. 准备

- 微信开发者工具（基础库 ≥ 3.17）
- 一个已开通**云开发**的小程序 AppID
- SiliconFlow 与小米 MiMo 的 API Key 各一把

### 2. 填入你的标识

| 文件 | 改成 |
|---|---|
| `project.config.json` | `appid` → 你的 AppID |
| `miniprogram/app.js` | `env` → 你的云环境 ID |

### 3. 配置云函数环境变量

在云开发控制台 → 云函数 → 对应函数 → 配置，**逐个**填入（`config.json` 里的 `env` 只是占位说明，实际不生效）：

| 云函数 | 变量 | 说明 |
|---|---|---|
| `tts` | `SF_BASE` / `SF_API_KEY` | 语音合成降级通道 |
| `paddleOcr` | `SF_BASE` / `SF_API_KEY` / `SF_OCR_MODEL` | 文档 OCR |
| `hunyuanVision` | `SF_BASE` / `SF_API_KEY` / `SF_MODEL`<br>`MIMO_BASE` / `MIMO_API_KEY` / `MIMO_MODEL` / `MIMO_MODEL_2` | 场景描述三级路由 |
| `hunyuanReading` | 同上 | 阅读路径的视觉兜底 |

> ⚠️ **再确认一次每个函数的超时都设成 60 秒**。默认 3 秒会让所有外部调用被强杀，而前端只会表现为"语音变成男声、不变速"，极难排查。

### 4. 添加同声传译插件

语音识别依赖微信官方「同声传译」插件（`WechatSI`，provider `wx069ba97219f66d99`）。插件**不能靠代码自动获得**：到 mp 后台 → 设置 → 第三方设置 → 插件管理 → 添加该插件，然后才能真机调试。

### 5. 部署云函数

在开发者工具里右键 `cloudfunctions/tts`、`paddleOcr`、`hunyuanVision`、`hunyuanReading` → 「上传并部署：云端安装依赖」。

### 6. 真机预览

开发者工具「预览」扫码即可。**开发者工具模拟器听不到真实音频行为**（倍速、静音键、读屏），请务必用真机验证。

---

## 已知限制

- **只支持微信小程序**。云端业务逻辑是普通 HTTP 调外部 API，换平台主要是换 `callFunction` 外壳，但没有做多平台适配层。
- **倍速依赖供应商能力**。MiMo TTS 没有 `speed` 参数，本项目用自然语言强指令逼近（天花板约 2.2x）；CosyVoice2 有精确 `speed`，但实测延迟不稳，故降为兜底。>2.4x 只能交系统读屏。
- **模型会静默下线**。供应商退役模型时只返回 `Unsupported model`，兜底层会悄悄失效。本项目保留了"已下线模型白名单 + 自动替换"，但仍建议定期核对可用模型列表。
- **`paddleOcr` 这个名字是历史遗留**，它现在调的是 DeepSeek-OCR，与 PaddleOCR 无关。改名会影响前端调用，故保留。
- `pages/devtest` 是**开发者诊断页**（可看各通道耗时、实际走的是哪个模型、OCR 是否残留标签），发布正式版前建议从 `app.json` 移除。

---

## 免责声明

本项目是**辅助工具，不替代盲杖、导盲犬或他人的陪同**。

模型识别会出错，也可能在光线差、角度斜、字迹潦草时给出**看似合理但错误**的结果。**涉及人身安全与财产的判断（过马路、避障、用药剂量、金额、签名、合同条款）请勿单独依赖本工具的输出**，务必通过其他方式交叉确认。

本项目按 MIT 协议"按现状"提供，不对识别结果的准确性作任何担保。

---

## License

[MIT](LICENSE)

---

## English

**sceread** (pronounced *"see-read"*) is a WeChat Mini Program that helps blind and low-vision users understand their surroundings through voice:

- **Scene description** — snap a photo, get a spoken description from a multi-modal model.
- **Reading** — snap a page, get clean text via document OCR, then listen at 1x–4x.

The interesting part is not the feature list but the engineering constraints we hit on real devices: cloud functions are killed at 3 seconds by default, `callFunction` payloads cap around 1 MB (silently, before reaching the function), binary audio breaks if it round-trips through JSON as UTF-8, `InnerAudioContext.playbackRate` either mutes or no-ops depending on the device, and WebAudio's pitch-shifting tops out at 2x. See the table above for the full list and how each was solved.

**You must supply your own** AppID, cloud environment ID, and API keys (SiliconFlow + Xiaomi MiMo), and add the official WeChat simultaneous-interpretation plugin in the Mini Program admin console. Nothing secret is committed to this repository.

This is an assistive aid, **not a replacement** for a white cane, a guide dog, or human assistance. Do not rely on its output alone for anything involving physical safety or money.

License: MIT.
