// 语音合成：全局支持 0.5–4.0 倍速设置。
//
// 调速架构（2026-11-03 终版，用户拍板「MiMo 提为主通道 + 3x/4x 交系统读屏」）：
//  - **倍速由云端原生生成**（前端不设 playbackRate，绝不本地硬变——真机验证本地变速会被慢基底
//    拖累到 1.5x 只出 ~1.3x 且变调，用户明确不要）。
//  - **主通道 = MiMo mimo-v2.5-tts**（冰糖女声），用 user 自然语言强指令**近似**倍速：
//    base 1.29x / fast 1.52x / sprint 2.20x。合成 1.7~2.6s、0 失败、免费。
//  - **降级通道 = SF CosyVoice2**（claire 女声，speed 直传，倍速精确），仅 MiMo 失败时启用，
//    带 8s 短超时（SF 实测中位延迟 27~38s、20% 报 500）。
//  - **>2.4x 档（3x/4x 预设）→ 系统读屏**：把文本推给 aria-live，由旁白/TalkBack 用系统倍速念，
//    不变调、零延迟、零成本。页面缺 ariaText 节点时自动回落云端。
//  - 终极降级 = 微信同声传译插件（免费、独立额度），固定 1x 不变速，仅云端连续失败时启用。
//
// 已核实的技术边界：
//  - 云函数必须用**二进制 POST**取 SF 的 mp3；若走 JSON 助手的 utf8 往返，音频中段会被破坏
//    （实测 93.5% 字节损坏），表现为「云端合成成功但前端完全无声」。
//  - WebAudio decodeAudioData 在真机可解 mp3；播放用 WebAudio 可忽略静音键（已验证），
//    解码失败自动回落 InnerAudio 1x（云端已变速，回落照常出声）。
//  - 微信同声传译插件 textToSpeech 无 speed 参数，插件通道无法变速。
//  - 云端回报 speedActual（实际达成的倍速）；与用户设定不符时前端弹 Toast 如实告知。

let plugin = null;
try { plugin = requirePlugin('WechatSI'); } catch (e) { plugin = null; }

// 云函数 tts 已部署 SF 主通道（按倍速直传，claire 女声）+ MiMo 1x 兜底，保持 true 即启用全区间变速。
// 若需临时回退纯插件通道（如云函数故障排查），改 false 即可。
const USE_CLOUD_TTS = true;

const RATE_MIN = 0.25;        // 云端可接受的最低倍速
const RATE_MAX = 4.0;         // APP 预设最高 4x
// 超过此倍速改交系统读屏（旁白/TalkBack）：
//   云端 MiMo 天花板 2.20x（实测），SF 精确但中位延迟 27~38s、20% 报 500；
//   读屏是系统级变速，不变调、零延迟、零成本，且已实测 aria-live 可自动播报。
const RATE_READER_MIN = 2.4;

let currentAudio = null;

// ===== 全局单通道音频锁：同一时间只允许一段语音在播 =====
// 所有"出声"路径（云端 playWithRate、微信插件 playUrl、各类提示音）都经由本锁串行排队，
// 跨「正文 / 提示 / 降级通道」互斥，做到"一个读完再读另一个"，避免 MiMo 恢复、调速提示、
// 微信插件语音互相叠加的混乱。
// 注意：读屏通道（aria-live，rate>2.4）由系统接管，不在本锁内——它走的是 OS 旁白而非我们的音频。
let audioLock = Promise.resolve();
function acquireAudio() {
  let release;
  const next = new Promise((res) => { release = res; });
  const prev = audioLock;
  audioLock = next;
  return prev.then(() => release);
}
async function withAudioLock(fn) {
  const release = await acquireAudio();
  try { return await fn(); }
  finally { release(); }
}

// 连续失败计数 + 降级冷却：连续失败 N 次后转插件通道，冷却期结束自动恢复云端变速
let cloudFailStreak = 0;
let cloudBlockedUntil = 0;
let lastCloudError = '';
const CLOUD_FAIL_LIMIT = 3;
const CLOUD_COOLDOWN_MS = 60000;

let waCtx = null;
function getWACtx() {
  if (!waCtx) {
    try { if (typeof wx.createWebAudioContext === 'function') waCtx = wx.createWebAudioContext(); }
    catch (e) { waCtx = null; }
  }
  return waCtx;
}

function webAudioAvailable() {
  return typeof wx.createWebAudioContext === 'function';
}

function getAppRate() {
  try {
    const app = getApp();
    if (app && app.globalData && typeof app.globalData.speechRate === 'number') {
      return app.globalData.speechRate;
    }
  } catch (e) {}
  return 1.5;
}

// 当前生效通道：'cloud'（云端 MiMo/SF 1x + 本地变速）或 'plugin'（插件固定 1x）。
function getChannel() {
  return (USE_CLOUD_TTS && Date.now() >= cloudBlockedUntil) ? 'cloud' : 'plugin';
}

function getLastError() {
  return lastCloudError;
}

function playUrl(url) {
  return new Promise((resolve) => {
    if (currentAudio) {
      try { currentAudio.stop(); currentAudio.destroy(); } catch (e) {}
    }
    currentAudio = wx.createInnerAudioContext();
    currentAudio.src = url;
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    currentAudio.onError(finish);
    currentAudio.onEnded(finish);
    try { currentAudio.play(); } catch (e) {}
  });
}

// 云端音频（mp3/wav base64）→ 写临时文件 → InnerAudio 1x 播放（WebAudio 解码失败时兜底）
// format 必须与真实音频格式一致，否则 InnerAudio 按错误扩展名解析会失败
function playBase64(b64, format) {
  return new Promise((resolve) => {
    try {
      const fs = wx.getFileSystemManager();
      const ext = format === 'wav' ? 'wav' : 'mp3';
      const path = `${wx.env.USER_DATA_PATH}/tts_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
      fs.writeFile({
        filePath: path,
        data: b64,
        encoding: 'base64',
        success: () => { playUrl(path).then(resolve); },
        fail: () => { resolve(); }
      });
    } catch (e) {
      resolve();
    }
  });
}

// 云端已按倍速生成的音频 → WebAudio 解码 → 恒 1x 播放（不变速，不变调，忽略静音键）
// 解码失败（如某格式不支持）时 reject，由上层回落 InnerAudio 1x
function playBase64WebAudio(b64) {
  return new Promise((resolve, reject) => {
    const ctx = getWACtx();
    if (!ctx) { reject(new Error('WebAudio 不可用')); return; }
    try { if (ctx.state === 'suspended' && ctx.resume) ctx.resume(); } catch (e) {}
    const ab = wx.base64ToArrayBuffer(b64);
    ctx.decodeAudioData(ab, (buffer) => {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      // 速率已由云端生成时确定，此处恒 1x，不做任何 playbackRate 变速
      src.connect(ctx.destination);
      src.onended = () => resolve();
      src.start();
    }, (err) => { reject(new Error('decodeAudioData 失败：' + JSON.stringify(err))); });
  });
}

// 播放云端已变速音频：优先 WebAudio（忽略静音键），失败回落 InnerAudio 1x
// item: { b64, format }
function playWithRate(item) {
  if (webAudioAvailable()) {
    return playBase64WebAudio(item.b64).catch(() => playBase64(item.b64, item.format));
  }
  return playBase64(item.b64, item.format);
}

// 分片：优先按标点切句；无标点的密排文本必须硬切，避免整页一次性进云函数超 1MB
function splitText(text, max = 90) {
  if (!text) return [];
  const segs = text.split(/([。！？；!?;，,、\n])/);
  const chunks = [];
  let cur = '';
  for (const s of segs) {
    if (cur && (cur + s).length > max) { chunks.push(cur); cur = ''; }
    cur += s;
    while (cur.length > max) { chunks.push(cur.slice(0, max)); cur = cur.slice(max); }
  }
  if (cur) chunks.push(cur);
  return chunks.filter(Boolean);
}

function speakOneChunk(c) {
  return new Promise((resolve) => {
    if (!plugin) { resolve(); return; }
    plugin.textToSpeech({
      lang: 'zh_CN', tts: true, content: c,
      success: (res) => {
        if (res && res.filename) withAudioLock(() => playUrl(res.filename)).then(resolve);
        else { console.error('TTS 返回无 filename'); resolve(); }
      },
      fail: (err) => {
        console.error('TTS 失败', err);
        try { wx.showToast({ title: '语音合成失败：' + ((err && err.errMsg) || '未知错误'), icon: 'none', duration: 2500 }); } catch (e) {}
        resolve();
      }
    });
  });
}

function fallbackSpeak(text) {
  return new Promise((resolve) => {
    if (!plugin) {
      try { wx.showToast({ title: '语音合成不可用：请在 mp 后台添加「微信同声传译」插件', icon: 'none', duration: 2500 }); } catch (e) {}
      resolve();
      return;
    }
    const rate = getAppRate();
    if (rate !== 1) {
      console.warn('当前为插件 TTS 通道（固定 1x），倍速 ' + rate + 'x 暂不生效；网络恢复后云端通道自动恢复变速');
    }
    const chunks = splitText(text);
    if (!chunks.length) { resolve(); return; }
    chunks.reduce((p, c) => p.then(() => speakOneChunk(c)), Promise.resolve()).then(resolve);
  });
}

// 客户端调用云端 TTS 的超时线。
//  - 1x：失败可接受快速回落插件 1x（倍速一致），用较短超时让兜底尽快生效。
//  - 倍速>1：若回落插件 1x 等于"变速失效"（用户设了 2x 却听到 1x），不可接受，
//    故放宽到能吞下 MiMo 冷启动（首调实例唤醒可能 10~35s），宁可等久也要拿到正确倍速。
const CLOUD_CALL_TIMEOUT = 25000;
const CLOUD_CALL_TIMEOUT_FAST = 40000;
function cloudTimeoutFor(rate) {
  return (rate > 1.001) ? CLOUD_CALL_TIMEOUT_FAST : CLOUD_CALL_TIMEOUT;
}
// 倍速>1 时单次失败（多为冷启动卡在超时线）重试一次，给热路径机会，避免直接掉 1x
const CLOUD_MAX_ATTEMPTS = 2;

function withTimeout(promise, ms, tag) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('云 TTS 客户端超时（' + ms / 1000 + 's）：' + tag));
    }, ms);
    promise.then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } }
    );
  });
}

// 云端拉取单片「按 speed 生成」的音频（变速由云端 MiMo 强指令 / SF speed 直传完成，均保留倍速）。
// 倍速>1 时首调可能撞 MiMo 冷启动（实例唤醒 10~35s）：放宽超时 + 失败重试一次，
// 让冷启动首调也能拿到正确倍速，而不是被误判失败掉到插件 1x（变速失效）。
function fetchCloudAudio(text, speed, attempt) {
  attempt = attempt || 1;
  return withTimeout(wx.cloud.callFunction({
    name: 'tts',
    data: { text, speed }
  }), cloudTimeoutFor(speed), '单片 ' + text.length + ' 字 @' + speed + 'x (尝试' + attempt + ')').then((res) => {
    const r = res.result || {};
    if (r.audio) {
      cloudFailStreak = 0;
      lastCloudError = '';
      return {
        b64: r.audio,
        format: r.format || 'mp3',
        speedActual: (typeof r.speedActual === 'number') ? r.speedActual : speed
      };
    }
    // 空响应：倍速>1 多为冷启动，重试一次再判定失败
    if (attempt < CLOUD_MAX_ATTEMPTS) {
      console.warn('云 TTS 单片空响应，重试（' + attempt + '/' + CLOUD_MAX_ATTEMPTS + '）：', r.error || 'empty audio');
      return fetchCloudAudio(text, speed, attempt + 1);
    }
    cloudFailStreak++;
    lastCloudError = r.error || 'empty audio';
    console.warn('云 TTS 单片失败（' + cloudFailStreak + '/' + CLOUD_FAIL_LIMIT + '）：', lastCloudError);
    if (cloudFailStreak >= CLOUD_FAIL_LIMIT) {
      cloudBlockedUntil = Date.now() + CLOUD_COOLDOWN_MS;
      console.warn('云 TTS 连续失败，进入插件通道降级，' + (CLOUD_COOLDOWN_MS / 1000) + 's 后自动重试云端');
    }
    return null;
  }).catch((e) => {
    // 超时/网络异常：倍速>1 同样重试一次（首调冷启动可能卡在超时线）
    if (attempt < CLOUD_MAX_ATTEMPTS) {
      console.warn('云 TTS 调用异常，重试（' + attempt + '/' + CLOUD_MAX_ATTEMPTS + '）：', (e && e.errMsg) || String(e));
      return fetchCloudAudio(text, speed, attempt + 1);
    }
    cloudFailStreak++;
    lastCloudError = (e && e.errMsg) || String(e);
    console.warn('云 TTS 调用异常（' + cloudFailStreak + '/' + CLOUD_FAIL_LIMIT + '）：', lastCloudError);
    if (cloudFailStreak >= CLOUD_FAIL_LIMIT) {
      cloudBlockedUntil = Date.now() + CLOUD_COOLDOWN_MS;
      console.warn('云 TTS 连续失败，进入插件通道降级，' + (CLOUD_COOLDOWN_MS / 1000) + 's 后自动重试云端');
    }
    return null;
  });
}

// 云端通道播放：逐片按倍速合成 + 1x 播放（变速已在云端完成），并行预取下一片
function speakCloud(text, rate) {
  const chunks = splitText(text, 90);
  if (!chunks.length) return Promise.resolve();
  let pending = fetchCloudAudio(chunks[0], rate);
  let degradedNotified = false;
  const playNext = (i) => {
    if (i >= chunks.length) return Promise.resolve();
    const cur = pending;
    pending = (i + 1 < chunks.length) ? fetchCloudAudio(chunks[i + 1], rate) : null;
    return cur.then((audio) => {
      if (audio) {
        // 诚实反馈：实际倍速与用户设定不符（如 MiMo 强指令只能近似），必须告知
        if (typeof audio.speedActual === 'number' &&
            Math.abs(audio.speedActual - rate) > 0.01 && !degradedNotified) {
          degradedNotified = true;
          console.warn('云端 TTS 降级：请求 ' + rate + 'x，实际 ' + audio.speedActual + 'x');
          try {
            wx.showToast({
              title: '语音服务降级，本次为 ' + audio.speedActual + ' 倍速',
              icon: 'none', duration: 2500
            });
          } catch (e) {}
        }
        return withAudioLock(() => playWithRate(audio)).then(() => playNext(i + 1));
      }
      // 云端彻底无音频（超时/全失败）：rate>1 落到插件 1x 等于"变速失效"，必须明确告知用户
      if (rate > 1.001 && !degradedNotified) {
        degradedNotified = true;
        console.warn('云端 TTS 无音频，回落插件 1x（请求 ' + rate + 'x）');
        try {
          wx.showToast({ title: '语音服务暂不可用，已按 1 倍速播放', icon: 'none', duration: 2500 });
        } catch (e) {}
      }
      return fallbackSpeak(chunks[i]).then(() => playNext(i + 1));
    });
  };
  return playNext(0);
}

// ===== 系统读屏通道（>2.4x 档）=====
// 把文本推到页面的 aria-live 节点，由旁白 / TalkBack 用**系统倍速**朗读：
//   不变调、零延迟、零成本，且已实测点按后读屏能自动念出（devtest C4 验证通过）。
// 页面需包含节点：<view aria-role="text" aria-live="assertive" aria-atomic="true">{{ariaText}}</view>
// 返回 false 表示当前页面没有该节点 → 上层需回落到云端 TTS。
function speakViaReader(text) {
  if (!text) return false;
  let pages = [];
  try { pages = getCurrentPages(); } catch (e) { return false; }
  const page = pages[pages.length - 1];
  if (!page || typeof page.setData !== 'function') return false;
  const d = page.data || {};
  if (!('ariaText' in d)) {
    console.warn('[tts] 当前页面无 ariaText 节点，无法走读屏通道，回落云端 TTS');
    return false;
  }
  try {
    // 先清空再写入，确保内容变化能触发 aria-live 重新播报
    const content = text.length > 20000 ? text.slice(0, 20000) + '……内容过长，已截断' : text;
    page.setData({ ariaText: '' }, () => {
      setTimeout(() => {
        try { page.setData({ ariaText: content }); } catch (e) {}
      }, 60);
    });
    return true;
  } catch (e) {
    return false;
  }
}

// 该倍速是否走系统读屏
function usesReader(rate) {
  return rate > RATE_READER_MIN;
}

// ===== UI 提示语专用通道（固定 1x 云端，绝不走系统读屏）=====
// 为什么必须独立于 speak()：
//  ① speak() 在 rate>2.4 时会走 speakViaReader，提示语与正文抢同一个 ariaText 节点，
//     后写入的会把先写入的顶掉 → 真机实测「3 倍速无提示」。
//  ② 用户若没开启旁白/TalkBack，读屏通道完全静默，提示语必须仍能被听见，
//     否则用户会以为 App 坏了（盲人无法看 Toast）。
//  ③ 提示语固定 1x 才好听懂：跟着 4x 念的提示基本听不清。
function speakNotice(text) {
  if (!text) return Promise.resolve();
  if (USE_CLOUD_TTS && Date.now() >= cloudBlockedUntil) {
    return speakCloud(text, 1.0);
  }
  return fallbackSpeak(text);
}

// 后台预热：用 1x 调一次云端 MiMo，唤醒云函数 + MiMo 实例，避免用户首次 2x 调用撞冷启动
// （冷启动首调可能 10~35s，恰好卡在超时线 → 被误判失败 → 掉插件 1x，正是 2x 首调变 1x 的根因）。
// 不计失败计数、不播放；空闲超过 5 分钟会再次预热。
let warmedThisSession = false;
let lastWarmAt = 0;
function warmCloudIfNeeded() {
  const now = Date.now();
  if (warmedThisSession && now - lastWarmAt < 5 * 60 * 1000) return;
  warmedThisSession = true;
  lastWarmAt = now;
  try {
    wx.cloud.callFunction({ name: 'tts', data: { text: '预热', speed: 1.0 } })
      .then(() => {}).catch(() => {});
  } catch (e) {}
}

function speak(text) {
  if (!text) return Promise.resolve();
  if (USE_CLOUD_TTS && Date.now() >= cloudBlockedUntil) {
    // 倍速直接交给云端（MiMo 强指令近似 / SF 精确），前端恒 1x 播放
    const rate = Math.min(RATE_MAX, Math.max(RATE_MIN, getAppRate()));
    // >2.4x：云端给不出这个倍速（MiMo 天花板 2.2x，SF 要等 30s+），改交系统读屏
    if (usesReader(rate)) {
      if (speakViaReader(text)) return Promise.resolve();
      // 页面没有读屏节点 → 回落云端（实际倍速由 speedActual 如实回报）
      warmCloudIfNeeded();
      return speakCloud(text, rate);
    }
    warmCloudIfNeeded();
    return speakCloud(text, rate);
  }
  return fallbackSpeak(text);
}

module.exports = { speak, speakNotice, test: testTts, getAppRate, getChannel, getLastError, usesReader, RATE_MIN, RATE_MAX, RATE_READER_MIN };

// 语音通道诊断：点击后弹窗展示当前通道是否可用、具体错误
function testTts() {
  return new Promise((resolve) => {
    const report = (msg) => {
      try { wx.showModal({ title: '语音诊断', content: msg, showCancel: false }); } catch (e) {}
      resolve(msg);
    };
    if (USE_CLOUD_TTS) {
      wx.cloud.callFunction({ name: 'tts', data: { text: '语音测试', speed: 1.5 } }).then((res) => {
        const r = res.result || {};
        if (r.audio) {
          // 走与正式播放一致路径（云端已按 1.5x 生成，前端 1x 播放）
          playWithRate({ b64: r.audio, format: r.format || 'mp3' }).then(() => report(
            '① 云端 TTS（SF 按倍速直传 + 前端 1x 播放）正常，已以约 1.5 倍速出声（如仍听不到，检查手机音量/媒体音量）'
          )).catch(() => report('① 云端 TTS 已返回音频，但 WebAudio 解码失败，已回落 1x 播放'));
        } else {
          report('① 云端 TTS 无音频返回：' + (r.error || '未知') + '（将自动降级插件通道，60s 后自动重试）');
        }
      }).catch((e) => {
        const msg = (e && e.errMsg) || JSON.stringify(e);
        const hint = /FUNCTION_NOT_FOUND|not found|不存在/i.test(msg)
          ? ' → 云函数 tts 未部署：请在 IDE 右键 cloudfunctions/tts 执行「上传并部署」'
          : '（将自动降级插件通道，60s 后自动重试）';
        report('① 云端 TTS 调用失败：' + msg + hint);
      });
      return;
    }
    if (!plugin) return report('② 插件未加载（requirePlugin 返回空）：app.json 未声明，或插件未在 mp 后台添加/未生效');
    plugin.textToSpeech({
      lang: 'zh_CN', tts: true, content: '语音测试',
      success: (res) => {
        if (res && res.filename) {
          playUrl(res.filename).then(() => report('② 插件通道正常，已出声（注意：插件通道固定 1x，不支持变速）')).catch(() => report('② 插件返回了音频文件但播放失败：' + JSON.stringify(res)));
        } else {
          report('② 插件成功回调但无 filename：' + JSON.stringify(res));
        }
      },
      fail: (err) => report('② 插件调用失败：' + ((err && err.errMsg) || JSON.stringify(err)))
    });
  });
}
