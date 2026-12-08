// 读书看报 · OCR 云函数（函数名沿用 paddleOcr 以兼容线上前端，勿改名）
//
// 当前通道（2026-10-30 起）：SiliconFlow → deepseek-ai/DeepSeek-OCR
//   - 实测（2026-10-30）：编辑器截图 1.0–1.3s / 259 字；整页书籍 1600x2400 7.4–8.2s / 1140 字且原文 100% 命中
//   - 用对话补全接口（chat/completions）传 data URL 图片，无 npm 依赖
//   - prompt 必须用 "Convert the document to markdown."（不带 <|grounding|>），否则输出会夹带
//     <|ref|>…<|/ref|><|det|>[[x,y,x,y]]<|/det|> 坐标标签，直接喂给 TTS 会念出乱码
//   - max_tokens 上限受模型 max_seq_len 8192 约束（含图像 ~910 tokens），8192 会 HTTP 400 code=20015
//
// 已停用待定：百度 AI Studio PaddleOCR-VL-1.6（原实现完整保留在文件末尾注释块中）
//   停用原因：异步任务流程单页 25–26 秒，比 DeepSeek-OCR 慢 3–20 倍；token 仍有效，随时可恢复
//
// 客户端 visionCall.callReading 无提问时优先调用本函数；失败/超时/空文本 → 回退 hunyuanReading（视觉模型）。
const https = require('https');

// ============ SiliconFlow DeepSeek-OCR ============
// 安全：Key 仅从云函数环境变量读取；兜底常量与视觉/TTS 函数同一把（控制台不配也能跑）
const SF_BASE = process.env.SF_BASE || 'https://api.siliconflow.cn';
const SF_KEY = process.env.SF_API_KEY || '';
const SF_OCR_MODEL = process.env.SF_OCR_MODEL || 'deepseek-ai/DeepSeek-OCR';
// ⚠️ 不带 <|grounding|>；带坐标标签的变体输出会污染朗读文本
const OCR_PROMPT = '<image>\nConvert the document to markdown.';
// max_tokens 上限受模型 max_seq_len 8192 约束（含图像 ~910 tokens），8192 会 HTTP 400 code=20015。
// 实测整页书籍 1140 字仅需 772 completion tokens，故 2000 已有约 2.6 倍余量；
// 上限调低可显著缩短生成时间（复读图撞上限时会一路生成到上限：6000 → 38s，3000 → 15s 超时）。
const OCR_MAX_TOKENS = 2000;
// 超时即返回错误，让前端快速回退 hunyuanReading（视觉模型 1–3s），
// 而不是让用户干等 45s。实测整页书籍 6.6s，15s 留 2 倍余量。
const OCR_TIMEOUT = 15000;
const MAX_RETURN = 20000; // 微信云函数同步返回体约 1MB 上限，文本截断到安全值
// 入参体积守卫：微信 callFunction 载荷约 1MB 上限，前端已做压缩与预检；
// 云端再兜一层，超限时明确报错（而不是把超大图丢给模型接口浪费一次调用）。
const MAX_INPUT_B64 = 900 * 1024; // ≈675KB 二进制

// 复读退化检测：模型陷入复读时会一路生成到 max_tokens（实测 big_page 38s/9208 字全是同一句）。
// 命中则提前截断，避免最坏耗时与噪声内容。
//
// ⚠️ 判据必须是「**连续**多行的前缀相同」，不能是「同一行累计出现 N 次」——
//    实测误伤教训：正常文章里同一句话偶尔出现 2-3 次是合法的（book_page 被误截掉 532 字有效内容）。
//    复读的特征是**相邻行内容几乎一样**（尾部可能被 max_tokens 截断，故只比前缀）。
const REPEAT_PREFIX_LEN = 12;      // 比对前缀长度（12 个汉字足以区分不同句子）
const REPEAT_CONSECUTIVE = 4;      // 连续多少行前缀相同即判定复读
function cutRepetition(text) {
  const lines = String(text || '').split('\n');
  const kept = [];
  let cutAt = -1;
  let runKey = null;
  let runLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const key = lines[i].trim().slice(0, REPEAT_PREFIX_LEN);
    if (key.length >= REPEAT_PREFIX_LEN) {
      if (key === runKey) {
        runLen++;
      } else {
        runKey = key;
        runLen = 1;
      }
      if (runLen >= REPEAT_CONSECUTIVE) { cutAt = i; break; }
    } else {
      runKey = null;
      runLen = 0;
    }
    kept.push(lines[i]);
  }
  if (cutAt < 0) return { text: text, cut: false };
  // 截断点往前多留 1 行，避免把正常内容切掉
  const end = Math.max(1, cutAt - 1);
  return { text: kept.slice(0, end).join('\n'), cut: true };
}


// keep-alive 复用连接：云函数实例复用时省掉 TCP+TLS 握手
const agent = new https.Agent({ keepAlive: true, maxSockets: 4 });

function httpsJson(opts, body, timeout) {
  return new Promise(function (resolve, reject) {
    const req = https.request(opts, function (res) {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', function (c) { b += c; });
      res.on('end', function () { resolve({ status: res.statusCode, body: b }); });
    });
    req.on('error', reject);
    req.setTimeout(timeout, function () { req.destroy(new Error('请求超时(' + timeout + 'ms)')); });
    if (body) req.write(body);
    req.end();
  });
}

// 去掉 grounding 坐标标签与 markdown 装饰——这些念出来全是噪音，且会撑大返回体
function cleanOcrText(raw) {
  let t = String(raw || '');
  // ① grounding：<|ref|>文字<|/ref|><|det|>[[x,y,x,y]]<|/det|>
  t = t.replace(/<\|ref\|>([\s\S]*?)<\|?\/ref\|?>/g, '$1');
  t = t.replace(/<\|det\|>[\s\S]*?<\|?\/det\|?>/g, '');
  t = t.replace(/<\|[^|>]{0,24}\|>/g, ''); // 残留的任何 <|xxx|> 协议标记
  // ② markdown 装饰
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, ''); // 标题 #
  t = t.replace(/\*\*|__|`{1,3}/g, ''); // 加粗/斜体/代码
  t = t.replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, ''); // 表格分隔行 |---|---|
  t = t.replace(/\|/g, ' '); // 表格竖线
  t = t.replace(/^\s*[-*+]\s+/gm, ''); // 列表符号
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, ''); // 图片语法
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1'); // 链接保留文字
  // ③ 空白整理
  t = t.replace(/\r\n?/g, '\n');
  t = t.replace(/[ \t]+\n/g, '\n');
  t = t.replace(/[ \t]{2,}/g, ' ');
  t = t.replace(/\n{3,}/g, '\n\n');
  // ④ 残留 HTML/XML 标签（如 <br> <p> </div> <td>）——表格转 markdown 后常见，念出来是噪音
  //    结尾要允许自闭合斜杠：<br/>、<img ... />
  t = t.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(\s[^<>]*?)?\/?>/g, '');
  t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  return t.trim();
}

// 单次 OCR 调用（含一次重试：5xx / 网络错误才重试，4xx 直接放弃）
function ocrOnce(imageBase64, attempt) {
  attempt = attempt || 1;
  const payload = {
    model: SF_OCR_MODEL,
    messages: [{
      role: 'user',
      content: [
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + imageBase64 } },
        { type: 'text', text: OCR_PROMPT }
      ]
    }],
    max_tokens: OCR_MAX_TOKENS,
    temperature: 0.0
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const u = new URL(SF_BASE);
  return httpsJson({
    method: 'POST',
    hostname: u.hostname,
    path: u.pathname.replace(/\/$/, '') + '/v1/chat/completions',
    agent: agent,
    headers: {
      'Authorization': 'Bearer ' + SF_KEY,
      'Content-Type': 'application/json',
      'Content-Length': body.length
    }
  }, body, OCR_TIMEOUT).then(function (res) {
    let obj = null;
    try { obj = JSON.parse(res.body); } catch (e) { /* ignore */ }
    if (res.status !== 200) {
      const msg = obj && (obj.message || (obj.error && obj.error.message)) ? (obj.message || obj.error.message) : ('HTTP ' + res.status);
      // 5xx 视为供应商抖动，重试一次；4xx 是参数/额度问题，重试无意义
      if (res.status >= 500 && attempt < 2) return ocrOnce(imageBase64, attempt + 1);
      throw new Error('DeepSeek-OCR 失败: ' + msg);
    }
    const choice = obj && obj.choices && obj.choices[0];
    const content = choice && choice.message && choice.message.content;
    if (!content) throw new Error('DeepSeek-OCR 返回空内容');
    return {
      raw: content,
      finish: (choice && choice.finish_reason) || '',
      usage: (obj && obj.usage) || {}
    };
  }).catch(function (e) {
    // 网络层异常（DNS/连接重置）重试一次；**超时不重试**——重试会让总耗时翻倍
    // （15s×2=30s），用户等不起，不如立刻返回错误让前端回退到更快的视觉模型。
    const isTimeout = /超时|timeout/i.test(e.message || '');
    if (attempt < 2 && !isTimeout && !/^DeepSeek-OCR/.test(e.message)) {
      console.warn('[ocr] 网络异常，重试一次:', e.message);
      return ocrOnce(imageBase64, attempt + 1);
    }
    throw e;
  });
}

exports.main = async (event) => {
  const imageBase64 = event && event.imageBase64;
  if (!imageBase64) return { error: { Code: 'NoImage', Message: '缺少 imageBase64' } };
  // 入参体积守卫：超大图直接明确报错，别浪费一次模型调用
  if (typeof imageBase64 === 'string' && imageBase64.length > MAX_INPUT_B64) {
    console.warn('[ocr] 入参过大：base64 ' + Math.round(imageBase64.length / 1024) + 'KB');
    return { error: { Code: 'ImageTooLarge', Message: '图片过大（' + Math.round(imageBase64.length / 1024) + 'KB），请靠近拍摄' } };
  }
  const t0 = Date.now();
  try {
    const r = await ocrOnce(imageBase64);
    let text = cleanOcrText(r.raw);
    let totalLen = text.length;
    // 复读退化：模型陷入复读会一路生成到 max_tokens（实测 38s/9208 字全是同一句）
    const rep = cutRepetition(text);
    let repeated = false;
    if (rep.cut) {
      text = rep.text.trim();
      repeated = true;
      console.warn('[ocr] 检测到复读退化，提前截断：' + totalLen + ' → ' + text.length + ' 字');
    }
    if (!text) {
      // 返回错误让前端回落 hunyuanReading；不要返回空 text 冒充成功
      return { error: { Code: 'EmptyText', Message: '未识别到文字（画面可能过暗/无文字）' } };
    }
    // finish=length 表示触到 max_tokens 被截断；超 MAX_RETURN 也截断
    let outText = text;
    let truncated = r.finish === 'length' || repeated;
    if (outText.length > MAX_RETURN) {
      outText = outText.slice(0, MAX_RETURN);
      truncated = true;
    }
    const ms = Date.now() - t0;
    console.log('[ocr] DeepSeek-OCR 成功', ms + 'ms', '原文', totalLen, '字 截断:', truncated,
      'tokens:', JSON.stringify(r.usage));
    return {
      text: outText,
      truncated: truncated,
      totalLength: totalLen,
      _source: 'deepseek-ocr',
      _ms: ms,
      _model: SF_OCR_MODEL
    };
  } catch (e) {
    const msg = (e && e.message) || String(e);
    console.error('[ocr] 失败', msg);
    return { error: { Code: 'OcrFailed', Message: msg } };
  }
};

/* ==========================================================================
 * 已停用（2026-10-30）：百度 AI Studio · PaddleOCR-VL-1.6
 * --------------------------------------------------------------------------
 * 停用原因：
 *   1. 异步任务流程（提交 → 每 3 秒轮询 → BOS 短链取 JSONL）单页实测 25.76s，
 *      比 DeepSeek-OCR 的 1–8s 慢 3–20 倍，盲人用户等不起
 *   2. 硅基流动也上了 PaddlePaddle/PaddleOCR-VL-1.5，但实测首字排队 103.68s
 *      （解码只需 0.3s @272tok/s），完全不可用，故未采用
 *   3. DeepSeek-OCR 在整页书籍测试里原文命中 100%（12/12 句，输出/原文 1.0x）
 *
 * 保留原因：版式/表格的结构化 markdown 质量 AI Studio 更稳，若将来需要
 *   「表格/多栏排版精确还原」，把下面整块取消注释并改 exports.main 的调用即可。
 *   该 token 2026-10-30 实测仍有效（jobId 109590767618953216 成功）。
 *
 * 恢复步骤：① 取消本注释块 ② exports.main 里把 ocrOnce 换成 runPaddleOcr
 *          ③ 云函数时间仍保持 60s（不足则必超时）
 * ==========================================================================
 *
 * const PADDLE_URL = process.env.PADDLEOCR_URL || 'https://paddleocr.aistudio-app.com/api/v2/ocr/jobs';
 * const PADDLE_TOKEN = process.env.PADDLEOCR_TOKEN || '489d6a56f0217c12836a45ce29b2e6428645e4c9';
 * const PADDLE_MODEL = process.env.PADDLEOCR_MODEL || 'PaddleOCR-VL-1.6';
 * const OPTIONAL_PAYLOAD = {
 *   useDocOrientationClassify: false,
 *   useDocUnwarping: false,
 *   useChartRecognition: false
 * };
 *
 * function buildMultipart(fields, fileBuffer, fileName) {
 *   const boundary = '----wb' + Date.now() + Math.random().toString(16).slice(2);
 *   const parts = [];
 *   Object.keys(fields).forEach(function (k) {
 *     parts.push(Buffer.from('--' + boundary + '\r\n'));
 *     parts.push(Buffer.from('Content-Disposition: form-data; name="' + k + '"\r\n\r\n'));
 *     parts.push(Buffer.from(String(fields[k]) + '\r\n'));
 *   });
 *   parts.push(Buffer.from('--' + boundary + '\r\n'));
 *   parts.push(Buffer.from('Content-Disposition: form-data; name="file"; filename="' + fileName + '"\r\n'));
 *   parts.push(Buffer.from('Content-Type: image/jpeg\r\n\r\n'));
 *   parts.push(fileBuffer);
 *   parts.push(Buffer.from('\r\n'));
 *   parts.push(Buffer.from('--' + boundary + '--\r\n'));
 *   return { body: Buffer.concat(parts), contentType: 'multipart/form-data; boundary=' + boundary };
 * }
 *
 * // 通用 https 请求，自动跟随重定向（BOS 签名短链可能 302）
 * function httpsReq(opts, body, depth) {
 *   depth = depth || 0;
 *   return new Promise(function (resolve, reject) {
 *     const req = https.request(opts, function (res) {
 *       const status = res.statusCode;
 *       if (status && status >= 300 && status < 400 && res.headers.location && depth < 5) {
 *         let loc = res.headers.location;
 *         if (loc[0] === '/') {
 *           loc = new URL('https://' + opts.hostname + loc).href;
 *         }
 *         try {
 *           const lu = new URL(loc);
 *           return resolve(httpsReq({
 *             method: opts.method,
 *             hostname: lu.hostname,
 *             path: lu.pathname + (lu.search || ''),
 *             headers: opts.headers,
 *             timeout: opts.timeout
 *           }, body, depth + 1));
 *         } catch (e) { return reject(e); }
 *       }
 *       let b = '';
 *       res.setEncoding('utf8');
 *       res.on('data', function (c) { b += c; });
 *       res.on('end', function () { resolve({ status: status, body: b }); });
 *     });
 *     req.on('error', reject);
 *     req.on('timeout', function () { req.destroy(new Error('请求超时')); });
 *     if (body) req.write(body);
 *     req.end();
 *   });
 * }
 *
 * function submitJob(imageBase64) {
 *   const buf = Buffer.from(imageBase64, 'base64');
 *   const mp = buildMultipart({
 *     model: PADDLE_MODEL,
 *     optionalPayload: JSON.stringify(OPTIONAL_PAYLOAD)
 *   }, buf, 'capture.jpg');
 *   const u = new URL(PADDLE_URL);
 *   return httpsReq({
 *     method: 'POST', hostname: u.hostname, path: u.pathname,
 *     headers: {
 *       'Authorization': 'bearer ' + PADDLE_TOKEN,
 *       'Content-Type': mp.contentType,
 *       'Content-Length': mp.body.length
 *     },
 *     timeout: 30000
 *   }, mp.body).then(function (res) {
 *     const obj = JSON.parse(res.body || 'null');
 *     if (res.status !== 200 || !obj || !obj.data || !obj.data.jobId) {
 *       const msg = (obj && obj.msg) ? obj.msg : ('HTTP ' + res.status);
 *       throw new Error('提交任务失败: ' + msg + ' | body=' + (res.body || '').slice(0, 300));
 *     }
 *     return obj.data.jobId;
 *   });
 * }
 *
 * function pollJob(jobId) {
 *   const u = new URL(PADDLE_URL);
 *   const deadline = Date.now() + 55000;
 *   function once() {
 *     if (Date.now() >= deadline) return Promise.reject(new Error('OCR 轮询超时（>55秒）'));
 *     return httpsReq({
 *       method: 'GET',
 *       hostname: u.hostname,
 *       path: u.pathname + '/' + encodeURIComponent(jobId),
 *       headers: { 'Authorization': 'bearer ' + PADDLE_TOKEN },
 *       timeout: 20000
 *     }).then(function (res) {
 *       const obj = JSON.parse(res.body || 'null');
 *       if (obj && obj.data) {
 *         if (obj.data.state === 'done') return obj.data.resultUrl;
 *         if (obj.data.state === 'failed') throw new Error('OCR 任务失败: ' + (obj.data.errorMsg || 'unknown'));
 *       }
 *       return new Promise(function (r) { setTimeout(r, 3000); }).then(once);
 *     });
 *   }
 *   return once();
 * }
 *
 * function fetchText(resultUrl) {
 *   const url = resultUrl && (resultUrl.jsonUrl || resultUrl.markdownUrl);
 *   if (!url) throw new Error('结果缺少 jsonUrl/markdownUrl 链接');
 *   const u = new URL(url);
 *   return httpsReq({
 *     method: 'GET', hostname: u.hostname, path: u.pathname + (u.search || ''),
 *     headers: {}, timeout: 30000
 *   }).then(function (res) {
 *     if (res.status !== 200) throw new Error('结果下载失败 HTTP ' + res.status);
 *     const texts = [];
 *     (res.body || '').split('\n').forEach(function (line) {
 *       line = (line || '').trim();
 *       if (!line) return;
 *       try {
 *         const obj = JSON.parse(line);
 *         const lpList = obj && obj.result && obj.result.layoutParsingResults;
 *         if (Array.isArray(lpList)) {
 *           lpList.forEach(function (lp) {
 *             const md = lp && lp.markdown && lp.markdown.text;
 *             if (md) texts.push(md);
 *           });
 *         }
 *       } catch (e) { }
 *     });
 *     return texts.join('\n\n').trim();
 *   });
 * }
 *
 * async function runPaddleOcr(imageBase64) {
 *   const jobId = await submitJob(imageBase64);
 *   const resultUrl = await pollJob(jobId);
 *   return await fetchText(resultUrl);
 * }
 * ========================================================================== */
