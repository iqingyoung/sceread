// 「视觉识别助手」读书看报页
// 交互流程：点「开始读书」→ 语音提示"请将镜头对准内容，保持稳定"
//           → 加速度计检测静止 2 秒 → 自动 takePhoto → 识别 → 朗读
// 「直接拍摄」按钮兜底：跳过静止检测立即拍（盲人用户感觉时机合适时可手动触发）。
// 注：takePhoto 需隐私声明审核通过后才能正常工作。

const { StillnessDetector } = require('../../utils/accelerometer');
const tts = require('../../utils/tts');
const voice = require('../../utils/voiceControl');
const rateBehavior = require('../../utils/rateBehavior');
const { ensureCameraAuth } = require('../../utils/cameraAuth');
const imageUtil = require('../../utils/imageUtil');


Page({
  behaviors: [rateBehavior],

  data: {
    statusText: '点击「开始读书」并将镜头对准内容',
    resultText: '',
    running: false,
    contentType: '',
    continuous: false,
    pageNo: 0,
    canAsk: false,
    // 系统读屏通道（>2.4x 档）：由 utils/tts.js 写入，交给旁白/TalkBack 用系统倍速朗读
    ariaText: ''
  },

  cameraCtx: null,
  detector: null,
  _capturing: false,
  lastImageBase64: '',

  onLoad() {
    this.updateRateText();
  },

  onReady() {
    this.cameraCtx = wx.createCameraContext();
  },

  onUnload() {
    this.stopReading();
  },

  onCameraError(e) {
    console.error('[camera] 错误', e);
    this.setData({ statusText: '摄像头不可用：' + (e.detail && e.detail.errMsg || '') });
    tts.speakNotice('摄像头不可用，请检查权限');
  },

  onCameraReady() {
    console.log('[camera] 相机初始化完成 (bindinitdone)');
  },

  // 用户点击「开始读书」→ 权限预检 + 语音引导 + 启动静止检测
  // 入口不写 async/await，避免 regeneratorRuntime 缺失时按钮"假死"。
  startReading() {
    if (this.data.running) return;
    console.log('[reading] 点击「开始读书」，开始相机权限预检（手势内）');
    ensureCameraAuth().then((ok) => {
      if (!ok) {
        this.setData({ running: false, statusText: '未获得摄像头权限，请在设置中开启后重试' });
        tts.speakNotice('未获得摄像头权限，请在设置中开启');
        return;
      }
      console.log('[reading] 相机权限 OK，启动静止检测');
      this.setData({ running: true, resultText: '', statusText: '请将镜头对准书本或药盒，保持稳定' });
      tts.speakNotice('请将镜头对准内容，保持稳定');

      this.detector = new StillnessDetector({
        holdMs: 2000,
        threshold: 0.6,
        onStable: () => this.captureAndRead(),
        onMoving: () => this.setData({ statusText: '检测到移动，请保持稳定' })
      });
      this.detector.start();
    });
  },

  // 兜底：直接拍摄识别（跳过静止检测，盲人用户感觉时机合适时手动触发）
  // 入口不写 async/await，避免 regeneratorRuntime 缺失时按钮"假死"。
  forceCapture() {
    if (this._capturing) return;
    console.log('[reading] 点击「直接拍摄」，开始相机权限预检（手势内）');
    ensureCameraAuth().then((ok) => {
      if (!ok) {
        this.setData({ statusText: '未获得摄像头权限，请在设置中开启后重试' });
        tts.speakNotice('未获得摄像头权限，请在设置中开启');
        return;
      }
      if (this.detector) { this.detector.stop(); this.detector = null; }
      this.captureAndRead();
    });
  },

  // 静止达标后自动拍照（或被 forceCapture 直接调用）
  captureAndRead() {
    if (this._capturing) return;
    this._capturing = true;
    if (!this.cameraCtx) {
      this.setData({ statusText: '相机未就绪，请重试' });
      tts.speakNotice('相机未就绪');
      this._capturing = false;
      return;
    }
    console.log('[reading] 开始拍照');
    this.setData({ statusText: '正在拍摄…' });
    tts.speakNotice('正在拍摄');
    console.log('[reading] cameraCtx 存在，调用 takePhoto');

    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        console.error('[reading] 拍照超时');
        this.setData({ statusText: '拍照超时：相机可能未授权或被占用', running: false });
        tts.speakNotice('拍照超时，请检查相机权限');
        this._capturing = false;
      }
    }, 12000);

    this.cameraCtx.takePhoto({
      quality: 'high',
      success: (res) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._recognize(res.tempImagePath);
      },
      fail: (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        console.error('[camera] takePhoto fail', err);
        const msg = (err && err.errMsg) ? err.errMsg : '未知错误';
        this.setData({ statusText: '拍照失败：' + msg, running: false });
        tts.speakNotice('拍照失败，请重试');
        this._capturing = false;
      }
    });
  },

  _recognize(filePath) {
    const tPhoto = Date.now();
    console.log('[reading] 拍照成功', filePath);
    this.setData({ statusText: '识别中…' });
    this.fileToBase64(filePath).then((base64) => {
      const tCompress = Date.now();
      console.log('[timing] 拍照→base64压缩 ' + (tCompress - tPhoto) + 'ms');
      this.lastImageBase64 = base64;
      this.setData({ statusText: '调用识别接口…' });
      tts.speakNotice('正在识别文字，请稍候');
      const visionCall = require('../../utils/visionCall');
      return visionCall.callReading(base64, undefined, (t) => {
        console.log('[vision]', t);
        this.setData({ statusText: t });
      }).then((rr) => {
        const tResult = Date.now();
        console.log('[timing] 压缩→识别结果 ' + (tResult - tCompress) + 'ms（含云函数+模型推理）');
        if (rr.error) {
          const t = this.visionErrorText(rr.error);
          this.setData({ statusText: t, running: false });
          tts.speak(t);
          return;
        }
        this.applyResult(rr.result || {});
      });
    }).catch((e) => {
      console.error('识别失败', e);
      const msg = (e && (e.errMsg || e.message)) ? (e.errMsg || e.message) : '未知错误';
      this.setData({ statusText: '识别失败：' + msg, running: false });
      tts.speakNotice('识别失败，请重试');
    }).then(() => {
      this._capturing = false;
    });
  },

  // 按内容类型差异化播报策略
  applyResult(result) {
    const type = result.content_type || '其他';
    const title = (result.title || '').trim();
    const author = (result.author || '').trim();
    const content = (result.content || '').trim();
    const rows = result.rows || 0;
    const cols = result.cols || 0;
    const fields = result.fields || {};

    let text = '';
    if (type === '药品') {
      text = `药名：${title}。`;
      const fOrder = ['药品用法', '用药频次', '适应症', '不良反应'];
      let fText = '';
      for (const k of fOrder) {
        if (fields[k] && String(fields[k]).trim()) fText += `${k}：${fields[k]}。`;
      }
      if (!fText && content) fText = content;
      text += fText;
    } else if (type === '表格') {
      text = `这是表格，共 ${rows} 行 ${cols} 列。${content}`;
    } else if (type === '书籍' || type === '报纸') {
      const head = (title ? `标题：${title}。` : '') + (author ? `来源：${author}。` : '');
      text = head + content;
    } else {
      text = (title ? `标题：${title}。` : '') + content;
    }

    const hasFields = Object.keys(fields).some(k => fields[k] && String(fields[k]).trim());
    const isEmpty = !title && !content && !hasFields;
    if (isEmpty) {
      this.setData({
        resultText: '',
        statusText: '未识别到文字内容，请重新拍摄',
        running: false,
        contentType: '',
        canAsk: false
      });
      tts.speakNotice('未识别到文字内容，请重新拍摄');
      return;
    }

    const pageNo = this.data.pageNo + 1;
    const lead = this.data.continuous
      ? '已识别成功，请放下手机，翻页后点继续。'
      : '已识别成功，请放下手机。';
    // 顺序修正：先提示放下手机，再朗读识别内容（用户此刻仍举着手机）
    let tailNote = '';
    if (result._truncated) {
      tailNote = '。内容较长，已读取前 ' + (result._totalLen || '') + ' 字中的部分；如需剩余内容，请重新拍摄局部后继续。';
    }
    const full = lead + '。' + text + tailNote;

    this.setData({ resultText: text, statusText: lead, running: false, contentType: type, pageNo, canAsk: true });
    tts.speak(full);
  },

  visionErrorText(err) {
    if (!err) return '';
    const code = err.Code || '';
    const msg = err.Message || '';
    if (/InvalidAPIKey|Authentication|401/.test(code)) {
      return '视觉接口鉴权失败，请检查 MiMo 的 API Key（环境变量 MIMO_API_KEY）是否已配置';
    }
    if (/RateLimit|429|quota|额度|限流/.test(code) || /quota|额度|限流/.test(msg)) {
      return '视觉接口调用过于频繁或额度不足，请稍后重试';
    }
    return '识别服务异常：' + (msg || code || '未知错误');
  },

  // 语音提问：用同一张图片查询
  askQuestion() {
    if (this.data.running) return;
    if (!this.lastImageBase64) {
      this.setData({ statusText: '请先完成一次识别' });
      tts.speakNotice('请先完成一次识别');
      return;
    }
    this.setData({ statusText: '请说出你的问题，例如：一次几粒，一天几次', canAsk: false });
    tts.speakNotice('请说出你的问题');
    voice.recognize((res) => {
      if (!res || !res.ok || !res.text) {
        this.setData({ statusText: '没听清，请重试', canAsk: true });
        return;
      }
      const q = res.text;
      this.setData({ running: true, statusText: '查询中：' + q });
      const visionCall = require('../../utils/visionCall');
      visionCall.callReading(this.lastImageBase64, q, (t) => this.setData({ statusText: t })).then((rr) => {
        if (rr.error) {
          const t = this.visionErrorText(rr.error);
          this.setData({ statusText: t, canAsk: true, running: false });
          tts.speak(t);
          return;
        }
        const a = rr.answer || '图片中未找到该信息，请勿自行判断';
        this.setData({ statusText: a, canAsk: true, running: false });
        tts.speak(a);
      }).catch((e) => {
        console.error('askQuestion 失败', e);
        const msg = (e && (e.errMsg || e.message)) ? (e.errMsg || e.message) : '未知错误';
        this.setData({ statusText: '查询失败：' + msg, canAsk: true, running: false });
        tts.speakNotice('查询失败，请重试');
      });
    });
  },

  continuePage() {
    if (this.data.running) return;
    this.startReading();
  },

  toggleContinuous() {
    const v = !this.data.continuous;
    this.setData({ continuous: v });
    tts.speak(v ? '已开启连续模式' : '已关闭连续模式');
  },

  fileToBase64(path) {
    // 统一走 imageUtil：灰度 + 阶梯压缩，保证 base64 不超 callFunction 载荷上限（约 1MB）。
    // ⚠️ 旧实现的三条兜底路径都会直接 readFile 原图（手机原图 2–3MB），
    //    必然触发平台层 "data exceed max size"，请求根本到不了云函数。
    return imageUtil.prepareForOcr(path).then((img) => {
      console.log('[img] OCR 压缩完成：' + Math.round(img.bytes / 1024) + 'KB（档位 ' + img.level +
        '，base64 ' + Math.round(img.b64Len / 1024) + 'KB）');
      return img.b64;
    });
  },

  stopReading() {
    if (this.detector) {
      this.detector.stop();
      this.detector = null;
    }
    this._capturing = false;
    this.setData({ running: false, statusText: '已停止' });
  },

  goBack() {
    wx.navigateBack({ delta: 1 });
  },

  testVoice() {
    tts.test();
  },

  // 长按「测试语音」进入调速方案自测页（体验版专用，1.0.4 提审前连同该页一起删除）
  openDevtest() {
    wx.navigateTo({ url: '/pages/devtest/devtest' });
  }
});
