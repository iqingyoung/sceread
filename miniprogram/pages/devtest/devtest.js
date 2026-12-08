// 调速方案真机自测页（仅体验版使用，正式提审前删除）
// 用途：验证新架构「云端按倍速原生合成 → 前端 1x 播放」
//   A. 云端 ×rate 直传合成（SF speed 直传，精确不变调）→ WebAudio 1x 播放
//   B. 同一段音频用 InnerAudioContext 播放（基线对照，确认音频本身没问题）
//   C. 系统读屏（旁白 / TalkBack）扫读 aria 文本
//   D. OCR 通道诊断（拍照 → paddleOcr → 耗时/来源/字数/标签残留）
const imageUtil = require('../../utils/imageUtil.js');
const TEXT = '正前方约五米处有一位行人正在靠近，请注意靠右慢行。前方两米有台阶，请抬脚。';

Page({
  data: {
    rate: 1.5,
    logs: [],
    waSupported: true,
    hasAudio: false,
    libVersion: '',
    playing: '',
    liveText: '（这里会显示动态文本，用来测试 aria-live）',
    srText: ''
  },

  onLoad() {
    let lib = '';
    try {
      const info = wx.getAppBaseInfo ? wx.getAppBaseInfo() : wx.getSystemInfoSync();
      lib = info.SDKVersion || '';
    } catch (e) {}
    const waSupported = typeof wx.createWebAudioContext === 'function';
    this.setData({ libVersion: lib, waSupported });
    this.log('基础库 ' + lib + '｜WebAudio ' + (waSupported ? '可用' : '不可用'));
    if (!waSupported) this.log('⚠️ 基础库 <2.19.0，WebAudio 不可用');
    this._cache = {}; // speed -> {b64}
  },

  log(msg) {
    const logs = this.data.logs.concat(msg);
    this.setData({ logs: logs.slice(-14) });
    console.log('[devtest]', msg);
  },

  onRateChange(e) {
    this.setData({ rate: e.detail.value / 10 });
  },

  // 按倍速合成一次并缓存（每倍速一次，反复试播不重复花钱）
  // 只缓存 base64 字符串；ArrayBuffer 每次现解（decodeAudioData 会消耗 buffer，不可复用）
  fetchAt(speed) {
    if (this._cache[speed]) return Promise.resolve(this._cache[speed]);
    const t0 = Date.now();
    this.log('正在云端合成 ×' + speed + ' 音频…');
    return wx.cloud.callFunction({ name: 'tts', data: { text: TEXT, speed } })
      .then((res) => {
        const r = res.result || {};
        if (!r.audio) throw new Error(r.error || '无音频返回');
        const format = r.format || 'mp3';
        this._cache[speed] = { b64: r.audio, source: r.source || 'sf', format };
        this.setData({ hasAudio: true });
        // 立刻验文件头：mp3 应为 'ID3' 或 0xFFEx，wav 应为 'RIFF'。
        // 若这里显示乱码 → 云端二进制链路被破坏（历史事故：postJSON 把 mp3 当 utf8 字符串往返）
        const head = this.headBytes(r.audio, 4);
        const actual = (typeof r.speedActual === 'number') ? r.speedActual : speed;
        this.log('✅ ×' + speed + ' 合成 ' + ((Date.now() - t0) / 1000).toFixed(2) + 's，' +
          Math.round(r.audio.length * 0.75 / 1024) + 'KB（源：' + (r.source || '?') + '｜格式：' + format +
          '｜实际倍速：' + actual + 'x｜文件头：' + head + '）');
        return this._cache[speed];
      })
      .catch((e) => {
        this.log('❌ 合成失败：' + ((e && (e.errMsg || e.message)) || e));
        throw e;
      });
  },

  // 取 base64 音频的前 n 个字节，做成可读字符串（用于快速判断文件是否有效）
  headBytes(b64, n) {
    try {
      const ab = wx.base64ToArrayBuffer(b64);
      const u8 = new Uint8Array(ab);
      let s = '';
      for (let i = 0; i < Math.min(n, u8.length); i++) {
        const c = u8[i];
        s += (c >= 32 && c < 127) ? String.fromCharCode(c) : ('\\x' + c.toString(16).padStart(2, '0'));
      }
      return s;
    } catch (e) { return '读取失败'; }
  },

  // D. OCR 通道诊断：拍照 → 直连 paddleOcr 云函数 → 报告耗时/来源/字数/标签
  // 用途：判断**线上部署的云函数是不是最新版**。
  //   _source='deepseek-ocr' + 有 _ms → 线上是新版（10-30 重写版，5–7s）
  //   无 _source / 报错            → 线上还是旧版（百度 25s+ 版），需重新部署
  diagOcr() {
    if (this._ocrBusy) return;
    this._ocrBusy = true;
    this.log('📷 请对准书页，准备拍照…');
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['camera', 'album'],
      sizeType: ['compressed'],
      success: (res) => {
        const path = (res.tempFiles && res.tempFiles[0] && res.tempFiles[0].tempFilePath) || '';
        if (!path) { this._ocrBusy = false; return this.log('❌ 未取到图片'); }
        const tCompress = Date.now();
        // ⚠️ 必须压缩：wx.cloud.callFunction 载荷约 1MB 上限，
        //    原图 base64 直接传会被平台层拒绝（data exceed max size），请求根本到不了云函数。
        imageUtil.prepareForOcr(path, {
          onStep: (p, r) => {
            this.log('   压缩 ' + p.maxSide + 'px/q' + p.quality + (p.grayscale ? '/灰' : '/彩') +
              ' → ' + Math.round(r.b64.length * 0.75 / 1024) + 'KB');
          }
        }).then((img) => {
            const b64 = img.b64;
            const t0 = Date.now();
            this.log('🔍 调用 paddleOcr 云函数…（base64 ' + Math.round(b64.length / 1024) +
              'KB / 二进制 ' + Math.round(img.bytes / 1024) + 'KB，压缩耗时 ' +
              ((Date.now() - tCompress) / 1000).toFixed(2) + 's，档位 ' + img.level + '）');
            wx.cloud.callFunction({ name: 'paddleOcr', data: { imageBase64: b64 } })
              .then((res2) => {
                const total = ((Date.now() - t0) / 1000).toFixed(2);
                const rr = res2.result || {};
                if (rr.error) {
                  this.log('❌ OCR 失败（' + total + 's）：' + (rr.error.Message || JSON.stringify(rr.error)));
                  this._ocrBusy = false;
                  return;
                }
                const txt = rr.text || '';
                const src = rr._source || '(无 _source → 线上是旧版云函数，需重新部署)';
                this.log('✅ OCR 耗时 ' + total + 's｜来源：' + src + '｜云端自报 ' + (rr._ms || '-') + 'ms');
                this.log('   输出 ' + txt.length + ' 字｜截断 ' + (rr.truncated ? '是' : '否') +
                  '｜原始 ' + (rr.totalLength || txt.length) + ' 字');
                // 残留标签检测
                const bad = [];
                if (/<\|/.test(txt)) bad.push('grounding标记');
                if (/<[a-zA-Z\/][^>]*>/.test(txt)) bad.push('HTML标签');
                if (/^\s*#{1,6}\s/m.test(txt)) bad.push('md标题');
                if (/\*\*/.test(txt)) bad.push('md加粗');
                if (/\|/.test(txt)) bad.push('md竖线');
                this.log('   标签残留：' + (bad.length ? '❌ ' + bad.join('、') : '✅ 无'));
                this.log('   前 120 字：' + txt.slice(0, 120).replace(/\n/g, ' ⏎ '));
                this._ocrBusy = false;
              })
              .catch((e) => {
                this.log('❌ 云函数调用失败：' + ((e && (e.errMsg || e.message)) || e));
                this._ocrBusy = false;
              });
        }).catch((e) => {
          this._ocrBusy = false;
          this.log('❌ 图片压缩失败：' + ((e && (e.errMsg || e.message)) || e));
        });
      },
      fail: (e) => { this._ocrBusy = false; this.log('❌ 取图失败：' + JSON.stringify(e)); }
    });
  },

  // A. 云端 ×rate 直传合成 → WebAudio 1x 播放（验证云端原生变速）
  playWebAudio() {
    const rate = this.data.rate;
    if (!this.data.waSupported) return this.log('⚠️ 当前基础库不支持 WebAudio');
    this.setData({ playing: 'web' });
    this.fetchAt(rate).then((item) => {
      if (!this._ctx) this._ctx = wx.createWebAudioContext();
      const ctx = this._ctx;
      if (ctx.state === 'suspended' && ctx.resume) ctx.resume();
      // 每次重新从 base64 解码，避免 ArrayBuffer 被 decodeAudioData detach 后复用失效
      const ab = wx.base64ToArrayBuffer(item.b64);
      ctx.decodeAudioData(ab, (buffer) => {
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        // 云端已按倍速合成，此处恒 1x 播放（不变调、不变速、不静音）
        src.connect(ctx.destination);
        src.onended = () => {
          this.setData({ playing: '' });
          this.log('▶️ WebAudio ×' + rate + ' 播放结束（时长 ' + buffer.duration.toFixed(2) + 's）');
        };
        src.start();
        this.log('▶️ WebAudio 起播 云端×' + rate + '（时长 ' + buffer.duration.toFixed(2) +
          's，应与 1x 时长不同）—— 请听语速是否真变快');
      }, (err) => {
        this.setData({ playing: '' });
        this.log('❌ decodeAudioData 失败：' + JSON.stringify(err) + '，改用 InnerAudio 兜底');
        this.playInnerFallback(item);
      });
    }).catch(() => { this.setData({ playing: '' }); });
  },

  // B1. InnerAudio 1x 基线（确认音频本身没问题，应有声）
  playInner1x() {
    this.setData({ playing: 'inner' });
    this.fetchAt(1.0).then((item) => {
      this.playInnerFallback(item, '1x 基线');
    }).catch(() => { this.setData({ playing: '' }); });
  },

  // InnerAudio 兜底：写临时文件后播放（绕开 WebAudio，用来区分「WebAudio 静音」还是「音频本身无声音」）
  playInnerFallback(item, tag) {
    const b64 = typeof item === 'string' ? item : item.b64;
    const source = (item && item.source) || 'sf';
    const format = (item && item.format) || 'mp3';
    const ext = format === 'wav' ? 'wav' : 'mp3';
    const t = tag || '兜底';
    const path = wx.env.USER_DATA_PATH + '/rate_test_' + Date.now() + '.' + ext;
    wx.getFileSystemManager().writeFile({
      filePath: path, data: b64, encoding: 'base64',
      success: () => {
        const ctx = wx.createInnerAudioContext();
        ctx.src = path;
        ctx.onEnded(() => { this.setData({ playing: '' }); this.log('▶️ InnerAudio ' + t + ' 结束'); });
        ctx.onError((e) => { this.setData({ playing: '' }); this.log('❌ InnerAudio ' + t + ' 错误：' + JSON.stringify(e)); });
        ctx.play();
        this.log('▶️ InnerAudio ' + t + ' 起播（若有声 → 音频没问题，是 WebAudio 路径静音）');
      },
      fail: (e) => { this.setData({ playing: '' }); this.log('❌ 写临时文件失败：' + JSON.stringify(e)); }
    });
  },

  stopAll() {
    try { if (this._src && this._src.stop) this._src.stop(); } catch (e) {}
    try { if (this._ctx && this._ctx.close) this._ctx.close(); } catch (e) {}
    this._ctx = null;
    this.setData({ playing: '' });
    this.log('已停止');
  },

  // C4：验证 aria-live 能否让读屏自动播报（决定"能不能自动开口"）
  changeLive() {
    const list = [
      '已识别完成，请放下手机，正在为您描述前方环境。',
      '前方三米有台阶，请抬脚慢行，注意脚下。',
      '检测到文本共一百二十字，正在为您朗读。'
    ];
    const t = list[this._liveIdx = ((this._liveIdx || 0) + 1) % list.length];
    this.setData({ liveText: t });
    this.log('C4 已更新 aria-live 文本：' + t.slice(0, 12) + '…（读屏应自动念出）');
  },

  // C5：验证「离屏 sr-only 节点 + aria-live」是否也会被读屏自动念出
  // （与正式页面 index/reading 的写法完全一致，是 3x/4x 档能否落地的关键验证点）
  changeSrLive() {
    const list = [
      '离屏节点测试第一句：读屏应该自动念出这句话。',
      '离屏节点测试第二句：如果听到了，说明离屏写法有效。',
      '离屏节点测试第三句：正式页面的三倍速四倍速就走这条路。'
    ];
    const t = list[this._srIdx = ((this._srIdx || 0) + 1) % list.length];
    this.setData({ srText: '' });
    setTimeout(() => { this.setData({ srText: t }); }, 60);
    this.log('C5 已更新离屏 aria-live 文本（读屏应自动念出）');
  },

  clearLog() {
    this.setData({ logs: [] });
  }
});
