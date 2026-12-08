<div align="center">

<img src="docs/screenshots/try-in-wechat.png" width="110" alt="sceread icon">

# sceread

### See it. Hear it.

An AI **visual & reading assistant** for blind and low-vision users,
shipped as a WeChat Mini Program.

<sub>Chinese name: 视觉识别助手 · pronounced "see-read" /ˈsiːriːd/</sub>

[![License](https://img.shields.io/badge/license-MIT-3da639?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-WeChat%20Mini%20Program-07c160?style=flat-square)](#quick-start)
[![Speech](https://img.shields.io/badge/speech-1x%E2%80%934x-1f6feb?style=flat-square)](#how-it-works)
[![Docs](https://img.shields.io/badge/docs-English%20%2F%20%E4%B8%AD%E6%96%87-8957e5?style=flat-square)](#zh)

</div>

---

<div align="center">

## 📱 Try it on your phone — right now

**Open WeChat → tap Search → type `视觉识别助手` → tap the Mini Program**

<sub>No install, no account, no API key. Works on iOS and Android WeChat.</sub>

<img src="docs/screenshots/try-in-wechat.png" width="230" alt="Search 视觉识别助手 in WeChat to open the Mini Program">

</div>

---

<div align="center">

[**Overview**](#overview) &nbsp;·&nbsp;
[**Screenshots**](#screenshots) &nbsp;·&nbsp;
[**How it works**](#how-it-works) &nbsp;·&nbsp;
[**Quick start**](#quick-start) &nbsp;·&nbsp;
[**Pitfalls**](#pitfalls-we-hit-on-real-devices) &nbsp;·&nbsp;
[**FAQ**](#faq) &nbsp;·&nbsp;
[**中文**](#zh)

</div>

---

<a name="overview"></a>

## Overview

Most "AI for the blind" demos describe a photo and stop there. This one is built around the two things a person actually does every day — **understanding a place** and **reading a thing** — and everything else in the repo exists to make those two survive bad light, slow networks, and phones that behave differently from the simulator.

| | What it does | Pipeline | Real use |
|---|---|---|---|
| **Scene description** | Speaks what is around you, with rough near/far hints | photo → multi-modal model → one spoken sentence | "where am I", "what is in front of me", "what colour is this" |
| **Reading** | Speaks printed text, page after page | photo → document OCR → cleanup → chunked narration | medicine boxes, letters, book pages, contracts, menus |

Both run **entirely by voice**, offer **1x–4x speech rate**, and the UI is designed for screen readers rather than for sight: oversized touch targets, plus off-screen `aria-live` nodes so the system narrator can take over at high speed.

<br>

<table>
<tr>
<td width="50%"><img src="docs/screenshots/scene-description.jpg" alt="Scene description screen"><br><sub><b>Scene description</b> — one glance, one sentence, with near/far hints.</sub></td>
<td width="50%"><img src="docs/screenshots/reading-ocr.jpg" alt="Reading screen with OCR"><br><sub><b>Reading</b> — OCR on a medicine box, then page-by-page narration.</sub></td>
</tr>
</table>

<a name="screenshots"></a>

## Screenshots

<div align="center">

| Search to open | Scene description | Reading (OCR) |
|:---:|:---:|:---:|
| <img src="docs/screenshots/try-in-wechat.png" width="230"> | <img src="docs/screenshots/scene-description.jpg" width="230"> | <img src="docs/screenshots/reading-ocr.jpg" width="230"> |
| WeChat search → `视觉识别助手` | *"Careful — metal railing front-left (near), vehicles ahead (middle), trees (middle)."* | *"Medicine: berberine hydrochloride. Indication: intestinal infection, e.g. gastroenteritis."* |

</div>

<a name="how-it-works"></a>

## How it works

```
WeChat Mini Program (client)
  │
  ├── camera / album
  │     └── imageUtil.js ── stepped compression
  │           OCR path   → grayscale + contrast (smaller payload)
  │           Scene path → full colour  (colour questions must work)
  │           Budget: 380 KB base64 · three guards: client → preflight → function
  │
  ├── Scene description ──→ cloud function `hunyuanVision`
  │        └── 3-tier routing: SiliconFlow Qwen3.5-4B → MiMo flash → MiMo pro
  │             (each tier has its own timeout; a slow tier degrades, it does not hang)
  │
  ├── Reading ────────────→ cloud function `paddleOcr`   (legacy name; runs DeepSeek-OCR)
  │        └── no retry on timeout — fail fast so the client can fall back to the vision model
  │
  └── Speech ─────────────→ cloud function `tts`
           └── MiMo TTS (primary, speed approximated via natural-language instruction)
               → CosyVoice2 (fallback, exact `speed` parameter)
               → WeChat simultaneous-interpretation plugin (last resort, fixed 1x)
               → above 2.4x: handed to the OS screen reader via `aria-live`
```

Client modules live in `miniprogram/utils/`: `tts.js` (all audio routing), `visionCall.js` (vision/OCR calls + text cleanup), `imageUtil.js` (compression), `voiceControl.js` (voice commands), `cameraCapture.js` / `cameraAuth.js` / `qualityCheck.js` (capture + blur detection), `accelerometer.js` (shake to repeat), `rateBehavior.js` (speed preference), `visionDirect.js`.

**Repo layout**

| Path | What is in it |
|---|---|
| `miniprogram/` | the Mini Program itself — pages, components, utils |
| `cloudfunctions/` | `hunyuanVision`, `hunyuanReading`, `paddleOcr`, `tts` |
| `deploy/` | `miniprogram-ci` upload script (bypasses the IDE's proxy quirks) |
| `docs/screenshots/` | the screenshots above |

<a name="quick-start"></a>

## Quick start

> Nothing secret ships in this repo. **You supply your own AppID, cloud environment and API keys.**

**1. Prerequisites**

- WeChat DevTools, base library **≥ 3.17**
- A Mini Program AppID with **Cloud Development** enabled
- API keys for **SiliconFlow** and **Xiaomi MiMo**

**2. Fill in your identifiers**

| File | Change |
|---|---|
| `project.config.json` | `appid` → your AppID |
| `miniprogram/app.js` | `env` → your cloud environment ID |

**3. Configure cloud-function environment variables**

Cloud console → Functions → each function → Configuration. The `env` block inside `config.json` is **documentation only — it has no effect at runtime**.

| Function | Variables |
|---|---|
| `tts` | `SF_BASE`, `SF_API_KEY` |
| `paddleOcr` | `SF_BASE`, `SF_API_KEY`, `SF_OCR_MODEL` |
| `hunyuanVision` | `SF_BASE`, `SF_API_KEY`, `SF_MODEL`<br>`MIMO_BASE`, `MIMO_API_KEY`, `MIMO_MODEL`, `MIMO_MODEL_2` |
| `hunyuanReading` | same as `hunyuanVision` |

> ⚠️ **Set every function's timeout to 60 seconds.** The 3-second default kills any external call, and the only symptom you will see is "the voice turned male and lost its speed" — which is nearly impossible to trace back.

**4. Add the speech-recognition plugin**

Voice input uses WeChat's official simultaneous-interpretation plugin (`WechatSI`, provider `wx069ba97219f66d99`). It cannot be pulled in by code: open the Mini Program admin console → Settings → Third-party settings → Plugin management → add it.

**5. Deploy the functions**

Right-click each of `tts`, `paddleOcr`, `hunyuanVision`, `hunyuanReading` in DevTools → *Upload and deploy: install dependencies in the cloud*.

**6. Test on a real phone**

Scan the DevTools preview QR code. **The simulator cannot reproduce real audio behaviour** — playback rate, the hardware mute switch, and screen-reader interaction all behave differently on device.

<a name="pitfalls-we-hit-on-real-devices"></a>

## Pitfalls we hit on real devices

This is the part worth reading if you are building anything similar. Every row below produced a failure that looked fine on the simulator and was silent, wrong-speed, or invisible on a real phone.

| # | Constraint | What it actually looked like | Fix |
|---|---|---|---|
| 1 | Cloud functions **die at 3 s** by default | A slightly slow API → function killed → `callFunction` fails → client silently degrades | Set `"timeout": 60` on every function that calls an external API |
| 2 | `wx.cloud.callFunction` payload caps at **~1 MB** | `data exceed max size`, and **no log at all in the cloud** | Rejected at the transport layer, before your code runs. Compress stepwise to a base64 budget (380 KB here) |
| 3 | **Binary must not round-trip through JSON/UTF-8** | Cloud logs say "synthesis succeeded", the client hears **nothing** | `buf.toString('utf8')` corrupted 93.5% of the MP3 bytes in our test. Return the `Buffer` directly — the ID3 header is ASCII, so header checks pass on a dead file |
| 4 | `InnerAudioContext.playbackRate ≠ 1.0` | On some devices: **silent, no error**. On others: audible but no speed change | Speed can only be changed **server-side**. Play everything at 1x on the client |
| 5 | WebAudio speed control | `BufferSourceNode.playbackRate` tops out at 2.0 **and shifts pitch** | Don't pitch-shift past 2x. Above 2.4x we hand off to the OS screen reader (`aria-live` off-screen node), which reads at the system rate with no pitch change |
| 6 | `decodeAudioData` **detaches** the buffer | Reusing a cached `ArrayBuffer` plays nothing the second time | Decode fresh from base64 on every call; never cache the buffer |
| 7 | Console `env` config is not honoured | You change a variable, redeploy, nothing happens | Configure in the console and redeploy the function; keep `config.json` as documentation only |
| 8 | Reasoning models think by default | Same request went from ~1.2 s to 7 s+, sometimes >90 s (timeout) | Send `thinking: { type: "disabled" }` explicitly |
| 9 | Multiple audio streams at once | Speed-change notice + recovery notice + the article itself overlapping into mush | One global single-channel audio lock; every path that makes sound queues behind it |
| 10 | Notices routed through the screen reader | With the screen reader off, the notice is **completely silent** — the user gets no feedback at all | Keep two channels: **body text** may go to the screen reader, **UI notices** always go through cloud 1x speech |

<a name="faq"></a>

## FAQ

<details>
<summary><b>Why is a cloud function named <code>paddleOcr</code> when it runs DeepSeek-OCR?</b></summary>

<br>Historical. The OCR path started on PaddleOCR, moved to SiliconFlow's `deepseek-ai/DeepSeek-OCR`, and the function name is baked into client calls. Renaming it would break the client for no user-visible gain.

</details>

<details>
<summary><b>Why not just use <code>playbackRate</code> for 2x and 3x?</b></summary>

<br>Because it does not work. On the devices we tested, `InnerAudioContext.playbackRate` either went completely silent without an error, or produced audio with no speed change at all. WebAudio's `playbackRate` does work but caps at 2.0 and pitches the voice up. So 1x–2.4x is synthesised at the target speed by the TTS engine, and anything faster is read by the system screen reader.

</details>

<details>
<summary><b>Why is there a 2.4x cliff instead of a smooth 4x?</b></summary>

<br>Because no TTS vendor we tested can synthesise at 3x without either waiting 30+ seconds or destroying the voice. MiMo TTS tops out around 2.2x using natural-language speed instructions; CosyVoice2 accepts an exact `speed` up to 4.0 but its latency became unusable. Above 2.4x the OS narrator is simply better: instant, no pitch shift, no cost.

</details>

<details>
<summary><b>Can this run outside WeChat (web, native app, HarmonyOS)?</b></summary>

<br>The server side is plain HTTP calls to model APIs — porting is mostly replacing the `callFunction` shell and the plugin-based speech recognition. There is deliberately no multi-platform adapter layer yet; that is a maintenance tax with no user behind it.

</details>

<details>
<summary><b>Why does the OCR path have its own timeout and no retry?</b></summary>

<br>Because a retry doubles the worst case while the user stands there waiting. Failing fast lets the client fall back to the general vision model, which can still read the page — worse output, but sooner.

</details>

<details>
<summary><b>Is <code>pages/devtest</code> needed?</b></summary>

<br>It is a diagnostics page: per-channel timings, which model actually answered, whether OCR left markup in the text. Useful when a vendor changes behaviour overnight. Remove it from `app.json` before publishing a public release.

</details>

## Known limitations

- **WeChat-only.** The cloud side is portable; the client is not.
- **Speed depends on the vendor.** MiMo TTS has no `speed` parameter; we approximate it with natural-language instructions (ceiling ≈ 2.2x).
- **Models get retired silently.** When a vendor drops a model it returns `Unsupported model`, and the fallback tier quietly stops working. This repo keeps a retired-model list and auto-substitutes, but check the model list periodically.
- **Recognition is wrong sometimes.** See the disclaimer below.

## Disclaimer

This is an **assistive aid, not a replacement** for a white cane, a guide dog, or another person.

Model output can be wrong, and it can be **confidently wrong** in poor light, at an angle, or with messy handwriting. **Do not rely on it alone for anything involving physical safety or money** — crossing a street, avoiding obstacles, medicine dosage, amounts, signatures, contract terms. Cross-check through another channel.

Provided "as is" under MIT, with no warranty of accuracy.

## License

[MIT](LICENSE)

---

<a name="zh"></a>

<details>
<summary><b>中文说明（点击展开）</b></summary>

<br>

**sceread（视觉识别助手）** 是一个面向视障用户的微信小程序：把摄像头看到的东西，变成听得懂的声音。

### 真机试用

微信 → 搜索 → 输入 **视觉识别助手** → 点击进入。无需安装、无需注册、无需密钥。

### 两个核心能力

| | 做什么 | 流程 |
|---|---|---|
| **场景描述** | 说出你周围有什么，带远近方位提示 | 拍照 → 多模态模型 → 一句话口语描述 |
| **读书看报** | 把印刷文字读出来，可翻页连续读 | 拍照 → 文档 OCR → 清洗 → 分片朗读 |

全程语音交互，1x–4x 倍速，界面按盲人可操作为准（大热区 + 给读屏用的离屏播报节点）。

### 部署要点（最容易踩的三个坑）

1. **每个云函数超时都要改成 60 秒**。默认 3 秒会强杀所有外部调用，而前端只会表现成「语音变男声、不变速」，极难排查。
2. **云函数环境变量只能在控制台配**，`config.json` 里的 `env` 字段不生效。
3. **同声传译插件必须去 mp 后台手动添加**（设置 → 第三方设置 → 插件管理），代码里拿不到。

本项目不含任何 appid、云环境 ID 或 API Key，需自备 SiliconFlow 与小米 MiMo 的密钥。

### 免责

**辅助工具，不替代盲杖、导盲犬或他人陪同。** 涉及人身安全与财产的判断（过马路、避障、用药剂量、金额、合同条款）请勿单独依赖本工具的输出。

</details>
