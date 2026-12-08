// 云函数 tts：语音合成（2026-11-03 重构）
//
// 调速架构（2026-11-03 终版，用户拍板「MiMo 提为主通道 + 3x/4x 交系统读屏」）：
//  - **倍速由云端原生生成**，前端不再本地变速（真机验证：本地 WebAudio 受慢基底拖累，
//    1.5x 设置实际只到 ~1.3x，且会变调；用户明确「不要本地硬变」）。
//  - **主通道 = MiMo mimo-v2.5-tts**（冰糖女声），用 user 自然语言强指令近似倍速：
//    base 1.29x / fast 1.52x / sprint 2.20x（实测等效 SF 倍速，见 MIMO_EQUIV）。
//    合成 1.7~2.6s、0 失败、免费；SF 实测中位延迟 27~38s 且 20% 报 500，不能当主通道。
//  - **降级通道 = SF CosyVoice2**（claire 女声，`speed` 直传 0.25–4.0，倍速精确不变调），
//    仅 MiMo 失败时启用；带 8s 短超时，超时立即报错，避免拖垮整体延迟。
//  - **>2.4x 档（3x/4x 预设）不由本函数处理**：MiMo 天花板 2.20x、SF 要等 30s+，
//    前端改交系统读屏（旁白/TalkBack 系统级倍速，不变调、零延迟零成本）。
//  - 两条通道统一输出 **mp3**（MiMo 原生支持 mp3，实测 43KB vs wav 269KB，体积小 6 倍），
//    保证多片拼接时格式一致。
//
// ⚠️ 二进制传输教训（2026-11-03 真机排查，代价是"合成成功但完全无声"）：
//    SF /audio/speech 返回的是**二进制 mp3**，必须用 postBinary 直传。
//    绝不可用 postJSON（它结尾做 buf.toString('utf8')），那会把二进制音频里的非法字节
//    替换成 U+FFFD，实测中段 93.5% 字节被破坏、第一处差异在偏移 17 字节、体积 92KB→155KB，
//    但**云端体积正常、日志显示"合成成功"**，前端只表现为 decodeAudioData errCode:26
//    "data error" + InnerAudio -11849「操作已停止」，极具迷惑性。
//    注意：mp3 的 ID3 文件头是纯 ASCII，**文件头校验检测不出这种损坏**，必须靠"不走 utf8"根治。
//  - 断流说明：SF 引擎侧变速的「追赶系数」问题只存在于「边合成边播放」流式场景；
//    本链路为整段合成完毕（callFunction 返回完整音频）后再播放，不存在断流。
//
// 环境变量（控制台手动配置后重新部署本函数才生效）：
//   SF_API_KEY   —— SiliconFlow 密钥（主通道；未配置时用 FALLBACK_SF_KEY）
//   MIMO_API_KEY —— MiMo 密钥（降级通道 1x；未配置时用 FALLBACK）
//
// ⚠️ 微信云函数默认超时仅 3s，外部 AI 服务必超时 → 必须 config.json 设 "timeout": 60。
// ⚠️ config.json 的 env 字段实测不生效，环境变量必须在控制台手动配 + 重新部署。

const https = require('https');
const http = require('http');

// ---- MiMo（主通道）----
const MIMO_KEY = process.env.MIMO_API_KEY || '';
const MIMO_HOST = 'api.xiaomimimo.com';
const MIMO_PATH = '/v1/chat/completions';
const MIMO_MODEL = 'mimo-v2.5-tts';
const MIMO_VOICE = '冰糖'; // 中国集群默认女声；如需可换 '茉莉'/'Mia'

// ---- SiliconFlow（降级通道）----
const SF_KEY = process.env.SF_API_KEY || '';
const SF_HOST = 'api.siliconflow.cn';
const SF_PATH = '/v1/audio/speech';
const SF_MODEL = 'FunAudioLLM/CosyVoice2-0.5B';
const SF_VOICE = 'FunAudioLLM/CosyVoice2-0.5B:claire';
const SF_GAIN = 4;

// keepAlive 复用连接
const agents = {
  https: new https.Agent({ keepAlive: true, maxSockets: 4 })
};

const TIMEOUT_MS = 60000;
// SF 专用短超时：实测 SF 延迟已劣化到 1.6~53s 随机波动，中位 28~38s，约 40% 的请求会超过
// 前端 25s 超时线 → 触发降级到插件通道（男声 1x）。SF 等 8s 还不出，直接切 MiMo（1.7~2.6s），
// 最坏总延迟 ≈ 10.6s，且音色降级只影响 SF 正常的那 ~30% 场景。
const SF_TIMEOUT_MS = 8000;

// 分片：前端已按片调用（≤90字），此处仅作兜底，正常不会触发
function splitText(text, max = 90) {
  if (!text || text.length <= max) return [text || ''].filter(Boolean);
  const segs = text.split(/([。！？；.!?;])/);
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

// 通用 HTTPS POST（JSON 响应），返回 {status, body}
function postJSON(host, path, payloadObj, authBearer) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(payloadObj);
    const body = Buffer.from(payload, 'utf8');
    const req = https.request({
      hostname: host, path, method: 'POST', agent: agents.https, timeout: TIMEOUT_MS,
      headers: {
        'Authorization': 'Bearer ' + authBearer,
        'Content-Type': 'application/json',
        'Content-Length': body.length
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ status: res.statusCode, body: buf.toString('utf8') });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ status: 0, body: JSON.stringify({ error: (e && e.message) || String(e) }) }));
    req.write(body);
    req.end();
  });
}

// 通用 HTTPS POST（**二进制响应**），返回 {status, buf}
//
// ⚠️ 必须用这个发 /v1/audio/speech（返回 mp3 二进制流）。
//    绝不能用 postJSON：postJSON 结尾做 buf.toString('utf8')，二进制 mp3 里的非法字节序列
//    会被替换成 U+FFFD 替换符，**不可逆地破坏音频**；前端表现为
//    decodeAudioData 报 errCode:26 "data error"、InnerAudio 播报 -11849 操作已停止，
//    但云端却"合成成功"（体积正常）——极具迷惑性。2026-11-03 真机排查到此。
function postBinary(host, path, payloadObj, authBearer, timeoutMs) {
  return new Promise((resolve) => {
    const payload = JSON.stringify(payloadObj);
    const body = Buffer.from(payload, 'utf8');
    const req = https.request({
      hostname: host, path, method: 'POST', agent: agents.https,
      timeout: timeoutMs || TIMEOUT_MS,
      headers: {
        'Authorization': 'Bearer ' + authBearer,
        'Content-Type': 'application/json',
        'Accept': '*/*',
        'Content-Length': body.length
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({
      status: 0,
      buf: Buffer.from(JSON.stringify({ error: (e && e.message) || String(e) }), 'utf8')
    }));
    req.write(body);
    req.end();
  });
}

// 音频文件头校验：mp3 以 'ID3' 或 0xFFEx 帧同步开头；wav 以 'RIFF' 开头
// 作用：二进制链路一旦被破坏（编码/截断），立刻在云端报错，而不是把乱码发给前端
function audioFormatOf(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf.slice(0, 3).toString('ascii') === 'ID3') return 'mp3';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF') return 'wav';
  return '';
}

// MiMo 强指令梯度（实测 2026-11-03，37字固定文案，各 3 次采样）：
//   L0 基准   9.8 字/s ≈ SF 1.29x   合成 2.56s
//   L1 快    11.6 字/s ≈ SF 1.52x   合成 2.01s
//   L4 竞速  16.7 字/s ≈ SF 2.20x   合成 1.69s（波动 16.1~17.1，最稳）
// 用**纯 user 自然语言指令**，不用内联括号标签 —— 标签依赖白名单，非白名单会被当正文念给视障用户。
const MIMO_INSTRUCTIONS = {
  base: '',
  fast: '这是给视障用户的无障碍播报，请用较快的语速朗读，字与字之间不要停顿。',
  sprint: '这是给视障用户的无障碍播报。请像体育播报员冲刺解说一样，语速拉到极限，每个字之间几乎不留间隙，整句一口气冲完，不要任何停顿、换气提示、语气词。'
};
// 各档位实测等效倍速（相对 SF claire 1x = 7.6 字/s）
const MIMO_EQUIV = { base: 1.29, fast: 1.52, sprint: 2.20 };

// MiMo TTS：返回 {audio: mp3 base64, format: 'mp3', speedActual} 或 {error}
// 用 mp3 而非 wav：与 SF 通道统一格式（拼接时才不会格式混杂），且体积小 6 倍（43KB vs 269KB）
async function mimoTts(text, speed) {
  const s = useSpeedOf(speed);
  // 按请求倍速选指令档位：每档都尽量贴近用户设定的倍速
  const level = s <= 1.05 ? 'base' : (s <= 1.7 ? 'fast' : 'sprint');
  const ins = MIMO_INSTRUCTIONS[level];
  const messages = ins
    ? [{ role: 'user', content: ins }, { role: 'assistant', content: text }]
    : [{ role: 'assistant', content: text }];
  const r = await postJSON(MIMO_HOST, MIMO_PATH, {
    model: MIMO_MODEL,
    messages,
    audio: { format: 'mp3', voice: MIMO_VOICE }
  }, MIMO_KEY);
  if (r.status !== 200) {
    let msg = 'MiMo HTTP ' + r.status;
    try { msg += ' ' + JSON.parse(r.body).message; } catch (e) {}
    return { error: msg };
  }
  try {
    const d = JSON.parse(r.body);
    const b64 = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.audio && d.choices[0].message.audio.data;
    if (!b64) return { error: 'MiMo 返回无音频（检查 messages 是否含 assistant 角色）' };
    const buf = Buffer.from(b64, 'base64');
    const fmt = audioFormatOf(buf);
    if (!fmt) return { error: 'MiMo 音频文件头校验失败（疑似 base64 传输被破坏）' };
    return { audio: b64, format: fmt, speedActual: MIMO_EQUIV[level] };
  } catch (e) {
    return { error: 'MiMo 响应解析失败：' + e.message };
  }
}

// 归一化 speed 到 SF 支持区间 [0.25, 4.0]
function useSpeedOf(speed) {
  return (typeof speed === 'number' && speed >= 0.25 && speed <= 4.0) ? speed : 1.0;
}

// SF TTS：返回 {audio: mp3 base64, format: 'mp3'} 或 {error}。
// speed 由前端按倍速传入（云端原生变速，不变调）。必须走 postBinary（二进制响应）。
async function sfTts(text, speed) {
  const useSpeed = (typeof speed === 'number' && speed >= 0.25 && speed <= 4.0) ? speed : 1.0;
  const r = await postBinary(SF_HOST, SF_PATH, {
    model: SF_MODEL,
    voice: SF_VOICE,
    input: text,
    response_format: 'mp3',
    speed: useSpeed,
    gain: SF_GAIN,
    stream: false
  }, SF_KEY, SF_TIMEOUT_MS);
  if (r.status !== 200) {
    let msg = 'SF HTTP ' + r.status;
    try { msg += ' ' + JSON.parse(r.buf.toString('utf8')).message; } catch (e) {}
    return { error: msg };
  }
  if (!r.buf || !r.buf.length) return { error: 'SF 返回空音频' };
  const fmt = audioFormatOf(r.buf);
  if (!fmt) {
    // 理论不应发生；一旦发生说明二进制链路被破坏，直接报错而不是把乱码发给前端
    return { error: 'SF 响应不是有效音频（文件头校验失败，前4字节：' +
      r.buf.slice(0, 4).toString('hex') + '），疑似二进制传输被破坏' };
  }
  return { audio: r.buf.toString('base64'), format: fmt };
}

// 合成单片：**MiMo 为主通道**（2026-11-03 用户拍板；快 1.7~2.6s、0 失败、免费），
// 用 user 自然语言强指令近似倍速；SF 降级（claire 音色、倍速精确，但慢且约 20% 报 500，8s 短超时）
async function synthOne(text, speed) {
  const m = await mimoTts(text, speed);
  if (m && m.audio) return { audio: m.audio, format: m.format, source: 'mimo', speedActual: m.speedActual };
  console.warn('[tts] MiMo 失败，降级 SF：', m && m.error);
  const r = await sfTts(text, speed);
  if (r && r.audio) return { audio: r.audio, format: r.format, source: 'sf', speedActual: useSpeedOf(speed) };
  return { error: 'MiMo 与 SF 均失败：' + ((r && r.error) || (m && m.error) || 'unknown') };
}

exports.main = async (event) => {
  const text = (event && event.text) || '';
  const speed = (event && typeof event.speed === 'number') ? event.speed : 1.0;
  if (!text) return { audio: '', error: 'empty text' };
  try {
    const chunks = splitText(text); // 兜底分片（前端已分片时通常只有 1 段）
    const buffers = [];
    const sources = [];
    const formats = [];
    const actualSpeeds = [];
    let b64Len = 0;
    const MAX_B64 = 900 * 1024;
    for (const c of chunks) {
      const r = await synthOne(c, speed);
      if (r && r.error) return { audio: '', error: r.error };
      if (r && typeof r.audio === 'string') {
        const add = Math.ceil(r.audio.length / 3) * 4;
        if (b64Len + add > MAX_B64) { console.warn('[tts] 文本过长，仅合成前 ' + buffers.length + ' 片'); break; }
        buffers.push(r.audio);
        sources.push(r.source);
        formats.push(r.format);
        // SF 精确等于请求倍速；MiMo 强指令只能近似（返回该档实测等效值）
        actualSpeeds.push(r.speedActual);
        b64Len += add;
      }
    }
    if (!buffers.length) return { audio: '', error: 'no audio returned' };
    // 拼接要求各片格式一致（两条通道现在都输出 mp3，正常不会混）
    const format = formats[0];
    if (formats.some((f) => f !== format)) {
      return { audio: '', error: '多片音频格式不一致（' + formats.join('/') + '），无法拼接，请缩短文本重试' };
    }
    // source：全 SF / 全 MiMo / 混合（SF 主 + MiMo 兜底，倍速可能不一致，属降级态）
    const source = sources.every((s) => s === 'sf') ? 'sf'
      : sources.every((s) => s === 'mimo') ? 'mimo' : 'mixed';
    // speedActual：实际达成的倍速。SF 精确等于请求；MiMo 强指令是近似等效值，取各片最小值（保守）
    let speedActual = useSpeedOf(speed);
    if (!actualSpeeds.every((s) => Math.abs(s - speedActual) < 0.01)) {
      speedActual = Math.min.apply(null, actualSpeeds);
    }
    return { audio: buffers.join(''), source, format, speed, speedActual, chunks: buffers.length };
  } catch (e) {
    return { audio: '', error: (e && e.message) || String(e) };
  }
};
