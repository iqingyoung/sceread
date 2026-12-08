// 同声传译插件录音识别封装。
// - listenAndAdjust：识别文本后做本地意图判断，调整全局语速（0.5–4.0）。
// - recognize：仅做录音转文字，返回识别文本（供读书看报的"语音提问"复用）。
// 进阶可把识别文本发混元做更自然的理解（本 MVP 用轻量本地判断，零额外成本）。

let plugin = null;
try { plugin = requirePlugin('WechatSI'); } catch (e) { plugin = null; }

const DEFAULT_RATE = 1.5; // 与 app.js 默认一致

function getAppRef() {
  try { return getApp(); } catch (e) { return null; }
}

// 通用录音识别：回调 { ok, text, error }
function runRecognition(onDone) {
  if (!plugin) { onDone({ ok: false, error: 'no_plugin' }); return; }
  const manager = plugin.getRecordRecognitionManager();
  manager.onRecognize = () => {};
  manager.onStart = () => {};
  manager.onStop = (res) => onDone({ ok: true, text: (res && res.result) || '' });
  manager.onError = (e) => onDone({ ok: false, error: e });
  manager.start({ duration: 6000, lang: 'zh_CN' });
}

// 输入识别文本，返回 { ok, rate, action }；action: faster | slower | preset | reset | none
function adjustByText(text) {
  const app = getAppRef();
  if (!app || !app.setSpeechRate) return { ok: false };
  const t = (text || '').toLowerCase();

  if (t.includes('正常') || t.includes('恢复') || t.includes('reset') || t.includes('默认') || t.includes('标准')) {
    const r = app.setSpeechRate(DEFAULT_RATE);
    return { ok: true, rate: r, action: 'reset' };
  }

  // 直达倍率
  if (t.includes('四倍') || t.includes('最快') || t.includes('4倍') || t.includes('4x')) {
    const r = app.setSpeechRate(4.0);
    return { ok: true, rate: r, action: 'preset' };
  }
  if (t.includes('三倍') || t.includes('3倍') || t.includes('3x')) {
    const r = app.setSpeechRate(3.0);
    return { ok: true, rate: r, action: 'preset' };
  }
  if (t.includes('两倍') || t.includes('双倍') || t.includes('2倍') || t.includes('2x')) {
    const r = app.setSpeechRate(2.0);
    return { ok: true, rate: r, action: 'preset' };
  }

  // 相对调节（步进 0.25，贴合 2–4 倍习惯）
  let delta = 0;
  if (t.includes('快') || t.includes('fast') || t.includes('急') || t.includes('迅速')) delta = 0.25;
  else if (t.includes('慢') || t.includes('slow') || t.includes('缓')) delta = -0.25;

  if (delta !== 0) {
    const r = app.setSpeechRate(app.getSpeechRate() + delta);
    return { ok: true, rate: r, action: delta > 0 ? 'faster' : 'slower' };
  }
  return { ok: false, action: 'none' };
}

// 录音识别并调速；onResult({ ok, rate, action, text, error })
function listenAndAdjust(onResult) {
  runRecognition((r) => {
    if (!r.ok) { onResult && onResult({ ok: false, error: r.error }); return; }
    const adj = adjustByText(r.text);
    adj.text = r.text;
    onResult && onResult(adj);
  });
}

// 仅录音转文字；onResult({ ok, text, error })
function recognize(onResult) {
  runRecognition((r) => {
    if (!r.ok) { onResult && onResult({ ok: false, error: r.error }); return; }
    onResult && onResult({ ok: !!r.text, text: r.text });
  });
}

module.exports = { listenAndAdjust, recognize, adjustByText };
