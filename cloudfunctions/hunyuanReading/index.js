// 读书看报云函数：调用 MiMo V2.5（小米原生全模态，OpenAI 兼容接口，真能看图）。
// 两种模式：无 question = 结构化识别；有 question = 自然语言提取问答（严禁幻觉）。
const https = require('https');
// 复用 TCP/TLS 连接：温容器跨调用复用，省去每次握手 200-500ms（仅对"已热"的连续调用有效）
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 2 });

// ============ 多级供应商路由：SiliconFlow 首选 → MiMo 2.6 flash → MiMo 2.6 pro ============
// 安全：所有 Key 仅从云函数环境变量读取，绝不写在代码或前端包中。
// 首选 SiliconFlow Qwen3.5-4B（视觉延迟 ~1s）；失败/超时/空返回逐级回退 MiMo 2.6。
// ⚠️ 2026-10-30：MiMo 对话模型 mimo-v2.5 已被官方下线（返回 400 "Unsupported model mimo-v2.5"），
//    原兜底链路实际已断（SF 一旦失败/超时就 400）。现改用 2.6 系列（实测 2026-10-30）：
//      mimo-v2.6-flash  首连 1.42s / 稳态 1.9–3.1s（较便宜，二级兜底）
//      mimo-v2.6-pro    首连 1.85s / 稳态 0.92–0.94s（三级兜底，质量优先）
//    ⚠️ 不使用 mimo-v2.6-pro-ultraspeed：用户反馈该档位计费偏贵，已从链路移除。
//    两档均已验证支持视觉（image_url）与 thinking:{type:'disabled'}（保留该参数可把延迟从 7.25s 压到 ~1.2s）。
const SF_BASE    = process.env.SF_BASE    || 'https://api.siliconflow.cn/v1';
const SF_KEY     = process.env.SF_API_KEY || '';
const SF_MODEL   = process.env.SF_MODEL   || 'Qwen/Qwen3.5-4B';
const SF_TIMEOUT = 8000;  // 兜底已快到 ~1-3s，首选不必死等（12s→8s，最坏等待少 4s）

const MIMO_BASE    = process.env.MIMO_BASE    || 'https://api.xiaomimimo.com/v1';
const MIMO_KEY     = process.env.MIMO_API_KEY  || '';
const MIMO_TIMEOUT = 15000;

// 控制台环境变量若仍写着已下线的模型，必须忽略（否则 400 依旧）→ 白名单校验
const RETIRED_MIMO_MODELS = ['mimo-v2.5', 'mimo-v2.5-chat'];
function pickMimoModel(envVal, dflt) {
  if (!envVal) return dflt;
  if (RETIRED_MIMO_MODELS.indexOf(envVal) >= 0) {
    console.warn('[reading] 环境变量 MIMO_MODEL=' + envVal + ' 已下线，自动改用 ' + dflt);
    return dflt;
  }
  return envVal;
}
const MIMO_MODEL   = pickMimoModel(process.env.MIMO_MODEL, 'mimo-v2.6-flash');
const MIMO_MODEL_2 = pickMimoModel(process.env.MIMO_MODEL_2, 'mimo-v2.6-pro');

function toDataUrl(imageBase64) {
  return /^data:/.test(imageBase64) ? imageBase64 : 'data:image/jpeg;base64,' + imageBase64;
}

function callProvider(base, model, key, timeoutMs, textPrompt, imageBase64) {
  return new Promise((resolve, reject) => {
    if (!key) return reject(new Error('未配置 ' + (base || 'endpoint') + ' 的 API Key'));
    const payloadObj = {
      model: model,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: textPrompt },
          { type: 'image_url', image_url: { url: toDataUrl(imageBase64) } }
        ]
      }],
      temperature: 0.3,
      max_tokens: 512,
      thinking: { type: 'disabled' }
    };
    const payload = JSON.stringify(payloadObj);
    const data = Buffer.from(payload, 'utf8');
    const u = new URL(base + '/chat/completions');
    const req = https.request({
      method: 'POST',
      hostname: u.hostname,
      path: u.pathname + (u.search || ''),
      headers: {
        'Authorization': 'Bearer ' + key,
        'Content-Type': 'application/json',
        'Content-Length': data.length
      },
      timeout: timeoutMs,
      agent: httpsAgent
    }, (res) => {
      let b = ''; res.on('data', c => b += c);
      res.on('end', () => {
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error('视觉接口 HTTP ' + res.statusCode + ': ' + b.slice(0, 300)));
        }
        try { resolve(JSON.parse(b)); }
        catch (e) { reject(new Error('非JSON返回: ' + b.slice(0, 300))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('视觉接口请求超时（' + (timeoutMs / 1000) + '秒）')); });
    req.write(data); req.end();
  });
}

// 多级兜底：依次尝试 SF → MiMo 2.6 flash → MiMo 2.6 pro，前一档失败才用后一档
async function callVision(textPrompt, imageBase64) {
  const tiers = [
    { log: 'USE_SF 首选成功', base: SF_BASE, model: SF_MODEL, key: SF_KEY, timeout: SF_TIMEOUT },
    { log: 'USE_MIMO_FLASH 走兜底', base: MIMO_BASE, model: MIMO_MODEL, key: MIMO_KEY, timeout: MIMO_TIMEOUT },
    { log: 'USE_MIMO_PRO 走兜底', base: MIMO_BASE, model: MIMO_MODEL_2, key: MIMO_KEY, timeout: MIMO_TIMEOUT }
  ];
  let lastErr = '';
  let hasKey = false;
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    if (!t.base || !t.key) continue;
    hasKey = true;
    try {
      const resp = await callProvider(t.base, t.model, t.key, t.timeout, textPrompt, imageBase64);
      const content = resp && resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content;
      if (!resp.error && content) { console.log('[vision] ' + t.log); return resp; }
      lastErr = resp && resp.error ? JSON.stringify(resp.error).slice(0, 120) : 'empty content';
      console.log('[vision] ' + t.log.split(' ')[0] + ' 返回空或错误，尝试下一档:', lastErr);
    } catch (e) {
      lastErr = e.message;
      console.log('[vision] ' + t.log.split(' ')[0] + ' 调用失败，尝试下一档:', e.message);
    }
  }
  if (!hasKey) throw new Error('未配置视觉模型 Key（SF 与 MIMO 均未设置）');
  throw new Error('视觉模型全部失败（SF / MiMo 2.6 flash / MiMo 2.6 pro）：' + lastErr);
}

function extractJson(text) {
  if (!text) return null;
  const s = text.indexOf('{'); const e = text.lastIndexOf('}');
  if (s < 0 || e < s) return null;
  try { return JSON.parse(text.substring(s, e + 1)); } catch (_) { return null; }
}

const SYS = '你是视障人士的阅读助手。只依据图片中真实存在的文字回答，禁止编造、禁止推测图片之外的信息。';

const TYPE_PROMPT = `${SYS}
请识别图片中的文字，只返回一个 JSON 对象，不要输出任何额外说明，也不要复述本句指令。
JSON 字段如下（不要增减字段）：
{
  "content_type": "书籍|报纸|药品|表格|信件|其他",
  "title": "名称或标题，没有则写空字符串",
  "author": "作者/出版社/来源，没有则写空字符串",
  "rows": 0,
  "cols": 0,
  "content": "整理后的正文文字，保留关键信息",
  "fields": { "药品用法": "", "用药频次": "", "适应症": "", "不良反应": "" }
}
要求：
- 只写图片里真实存在的文字，严禁编造。
- 若是药品，务必从图中提取药品用法、用药频次、适应症、不良反应填入 fields，图中没有就留空字符串。
- 若是表格，填写 rows 和 cols 的实际行列数。
- content 只写正文文字，不要写任何指令性内容。`;

// 视觉模型偶发把提示词片段当作字段值原样吐出，做一次泄漏清洗
const LEAK_FRAGMENTS = ['整理后的正文要点', '书籍/报纸/信件给摘要', '药品给用法要点', '表格给数据要点', '不要复述本句指令', '只返回一个 JSON 对象'];
function sanitizeResult(r) {
  if (!r || typeof r !== 'object') return r;
  if (typeof r.content === 'string' && LEAK_FRAGMENTS.some(f => r.content.includes(f))) r.content = '';
  if (r.fields && typeof r.fields === 'object') {
    for (const k of Object.keys(r.fields)) {
      if (typeof r.fields[k] === 'string' && LEAK_FRAGMENTS.some(f => r.fields[k].includes(f))) r.fields[k] = '';
    }
  }
  return r;
}

function qaPrompt(q) {
  return `${SYS}
基于下面这张图片的真实文字内容，回答用户的问题。
要求：
- 只依据图片中真实出现的文字作答；
- 找不到就明确说"图片中未找到该信息，请勿自行判断"；
- 涉及用药安全（用法/剂量/禁忌）若图片信息不全，提示"以实物说明书或药师意见为准"。
用户问题：${q}`;
}

function toError(e) {
  if (e && e.error) return { Code: e.error.type || 'APIError', Message: e.error.message || '视觉接口返回错误' };
  return null;
}

exports.main = async (event) => {
  const imageBase64 = event && event.imageBase64;
  if (!imageBase64) return { result: {} };
  const question = event.question;

  try {
    const resp = await callVision(question ? qaPrompt(question) : TYPE_PROMPT, imageBase64);
    const err = toError(resp);
    if (err) return question ? { answer: '', error: err } : { result: {}, error: err };

    const content = resp && resp.choices && resp.choices[0] && resp.choices[0].message && resp.choices[0].message.content;
    if (!content) {
      const empty = { Code: 'EmptyContent', Message: '视觉模型未返回内容' };
      return question ? { answer: '', error: empty } : { result: {}, error: empty };
    }
    if (question) {
      return { answer: (content || '图片中未找到该信息，请勿自行判断').trim() };
    }
    const parsed = extractJson(content);
    return { result: sanitizeResult(parsed) || {} };
  } catch (e) {
    console.error('hunyuanReading 失败', e);
    const err = { Code: 'LocalError', Message: e.message };
    return question ? { answer: '查询失败，请重试', error: err } : { result: {}, error: err };
  }
};
