// 统一视觉调用入口：全部走云函数（API Key 仅存于云函数服务端环境变量，绝不出现在前端包）。
//  - 场景描述   → 云函数 hunyuanVision（小米 MiMo V2.5 全模态）
//  - 读书看报   → 无提问优先走 paddleOcr 云函数（内部为 SiliconFlow DeepSeek-OCR）；失败/超时/空文本回退 hunyuanReading（视觉模型）
//               → 有提问(question) 走 hunyuanReading 问答（OCR 不擅长问答）
// onLog(msg) 每步回调，用于界面实时显示进度。
// 所有返回结构与旧版保持一致：{ items } / { result } / { answer }，错误带 error 字段。

const imageUtil = require('./imageUtil');

// 朗读前的防御性文本清洗（2026-11-03 新增）
// 背景：真机出现「有标签带出」。排查发现本地 paddleOcr 代码的 prompt 与 cleanOcrText 均完好、
// 本地实测零标签残留 —— 说明线上跑的不是这份代码（可能是重写前的百度版，输出原始 markdown
// 不做清洗），或走了 hunyuanReading 回退路径（该路径完全没有标签清洗）。
// 因此前端再加一道清洗：不管文本来自哪条路径，念出来一定是干净的纯文本。
function sanitizeForSpeech(text) {
  let t = String(text || '');
  if (!t) return t;
  // ① grounding 协议标记 <|ref|>文字<|/ref|> <|det|>[[x,y,x,y]]<|/det|>
  t = t.replace(/<\|ref\|>([\s\S]*?)<\|?\/ref\|?>/g, '$1');
  t = t.replace(/<\|det\|>[\s\S]*?<\|?\/det\|?>/g, '');
  t = t.replace(/<\|[^|>]{0,24}\|>/g, '');
  // ② HTML/XML 标签（表格转 markdown 后常见 <br> <p> <td>）
  //    注意结尾要允许自闭合斜杠：<br/>、<img ... /> —— 原正则漏掉这类，实测残留 '<br/>'
  t = t.replace(/<\/?[a-zA-Z][a-zA-Z0-9-]*(\s[^<>]*?)?\/?>/g, '');
  t = t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  // ③ markdown 装饰：标题 #、加粗/斜体/代码、表格竖线与分隔行、列表符号、图片、链接
  t = t.replace(/^\s{0,3}#{1,6}\s*/gm, '');
  t = t.replace(/\*\*|__|`{1,3}/g, '');
  t = t.replace(/^\s*\|?[\s:|-]{3,}\|?\s*$/gm, '');
  t = t.replace(/\|/g, ' ');
  t = t.replace(/^\s*[-*+]\s+/gm, '');
  t = t.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  t = t.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  // ④ 空白整理
  t = t.replace(/\r\n?/g, '\n');
  t = t.replace(/[ \t]+\n/g, '\n');
  t = t.replace(/[ \t]{2,}/g, ' ');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

// 统一封装 wx.cloud.callFunction
// ⚠️ 必须带客户端超时：微信 callFunction 默认等到云函数自身超时（60s），
//    用户会干等一分钟。读书 OCR 超时应尽快回退到更快的视觉模型。
// ⚠️ 载荷上限约 1MB：图片 base64 超限时微信在**传输层**直接拒绝，报
//    "data exceed max size"，请求根本到不了云函数（云端无任何日志）。
//    故调用前先预检，给出可读错误。
function callFunction(name, data, onLog, timeoutMs) {
  const ms = timeoutMs || 20000;
  return new Promise(function (resolve, reject) {
    if (!wx.cloud || !wx.cloud.callFunction) {
      return reject(new Error('云函数不可用，请确认已开通云开发并初始化'));
    }
    // 载荷预检：图片类入参超限直接报错（省掉一次注定失败的往返）
    try {
      if (data && typeof data.imageBase64 === 'string') {
        imageUtil.assertPayloadOk(data.imageBase64, name);
      }
    } catch (e) {
      return reject(e);
    }
    onLog && onLog('调用云函数 ' + name + ' …');
    let settled = false;
    const timer = setTimeout(function () {
      if (settled) return;
      settled = true;
      reject(new Error('云函数 ' + name + ' 超时（' + (ms / 1000) + 's）'));
    }, ms);
    wx.cloud.callFunction({
      name: name,
      data: data,
      success: function (res) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        var r = res && res.result;
        if (!r) return reject(new Error('云函数无返回'));
        resolve(r);
      },
      fail: function (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error((err && err.errMsg) || 'callFunction 失败'));
      }
    });
  });
}

// OCR 云函数（paddleOcr，内部调 SiliconFlow DeepSeek-OCR）：把文本包成 reading 结果结构返回；
// 任何失败都 reject，交由视觉模型兜底。用 wx.cloud.callFunction 免域名白名单。
// 客户端超时 16s：云端自身 OCR 超时是 15s，这里留 1s 余量，
// 超时后立刻回退 hunyuanReading（视觉模型 1–3s），不让用户干等一分钟。
function callPaddleOcr(base64, onLog) {
  return callFunction('paddleOcr', { imageBase64: base64 }, onLog, 16000).then(function (r) {
    if (r.error) throw new Error(r.error.Message || 'OCR 错误');
    const text = sanitizeForSpeech(r.text || '');
    if (!text) throw new Error('OCR 未识别到文字');
    // 包成 reading 结果结构（与 MiMo 返回 { result:{...} } 同形状），供 reading.js 的 applyResult 朗读
    return {
      result: {
        content_type: '其他',
        title: '',
        author: '',
        rows: 0,
        cols: 0,
        content: text,
        fields: {},
        _source: 'deepseek-ocr',
        _truncated: !!r.truncated,
        _totalLen: r.totalLength || 0
      }
    };
  });
}

// 场景描述：返回 { items } 或 { items:[], error }
function callScene(base64, onLog) {
  return callFunction('hunyuanVision', { imageBase64: base64 }, onLog).catch(function (e) {
    return { items: [], error: { Code: 'CloudError', Message: e.message || '未知错误' } };
  });
}

// 读书看报：
//  - 有提问(question) → 走 hunyuanReading 问答（OCR 不擅长问答）
//  - 无提问(纯识别) → 优先 OCR（DeepSeek-OCR，实测 6.6s）；报错/超时/空文本 → 回退 hunyuanReading
// 返回 { result } / { answer } 或带 error
function callReading(base64, question, onLog) {
  if (question) {
    return callFunction('hunyuanReading', { imageBase64: base64, question: question }, onLog, 25000).then(function (r) {
      // 问答路径的答案也要清洗：视觉模型可能吐出 markdown/标签
      if (r.answer) r.answer = sanitizeForSpeech(r.answer);
      return r;
    }).catch(function (e) {
      return { answer: '', error: { Code: 'CloudError', Message: e.message || '未知错误' } };
    });
  }
  return callPaddleOcr(base64, onLog).catch(function (e) {
    onLog && onLog('OCR 失败，回退视觉模型: ' + e.message);
    // 回退路径也必须清洗：hunyuanReading 返回的 content 完全没有标签清洗，
    // 模型吐的 **加粗** / | 表格竖线 / HTML 标签会被直接念给视障用户。
    return callFunction('hunyuanReading', { imageBase64: base64 }, onLog, 25000).then(function (r2) {
      if (r2.result && typeof r2.result.content === 'string') {
        r2.result.content = sanitizeForSpeech(r2.result.content);
      }
      if (r2.result && r2.result.fields && typeof r2.result.fields === 'object') {
        for (var k in r2.result.fields) {
          if (typeof r2.result.fields[k] === 'string') r2.result.fields[k] = sanitizeForSpeech(r2.result.fields[k]);
        }
      }
      return r2;
    }).catch(function (e2) {
      return { result: {}, error: { Code: 'CloudError', Message: e2.message || '未知错误' } };
    });
  });
}

module.exports = { callScene, callReading, sanitizeForSpeech };
