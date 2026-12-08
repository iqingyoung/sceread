// 「视觉识别助手」首页 - 场景描述
// 交互流程：点「场景描述」→ 语音提示"请确认静止安全，举手机至正前方"
//           → 加速度计检测静止 2 秒 → 自动 takePhoto → 识别 → 朗读
// 注：takePhoto 需隐私声明审核通过后才能正常工作（mp后台「设置→服务内容声明→用户隐私保护指引」）。

const { StillnessDetector } = require('../../utils/accelerometer');
const tts = require('../../utils/tts');
const voice = require('../../utils/voiceControl');
const { ensureCameraAuth } = require('../../utils/cameraAuth');
const imageUtil = require('../../utils/imageUtil');

Page({
  data: {
    statusText: '点击「场景描述」开始',
    resultText: '',
    running: false,
    speechRateText: '1.50x',
    // 系统读屏通道（>2.4x 档）：由 utils/tts.js 写入，交给旁白/TalkBack 用系统倍速朗读
    ariaText: ''
  },

  cameraCtx: null,
  detector: null,
  _capturing: false,

  onLoad() {
    this.updateRateText();
  },

  onReady() {
    this.cameraCtx = wx.createCameraContext();
  },

  onUnload() {
    this.stopScene();
  },

  onHide() {
    this.stopScene();
  },

  goReading() {
    wx.navigateTo({ url: '/pages/reading/reading' });
  },

  onCameraError(e) {
    console.error('[camera] 错误', e);
    this.setData({ statusText: '摄像头不可用：' + (e.detail && e.detail.errMsg || '') });
    tts.speakNotice('摄像头不可用，请检查权限');
  },

  onCameraReady() {
    console.log('[camera] 相机初始化完成 (bindinitdone)');
  },

  // 用户点击「场景描述」→ 权限预检 + 语音引导 + 启动静止检测
  // 入口不写 async/await，避免 regeneratorRuntime 缺失时按钮"假死"；
  // ensureCameraAuth 本身是基于回调的 Promise，无需运行时即可执行。
  startScene() {
    if (this.data.running) return;
    console.log('[index] 点击「场景描述」，开始相机权限预检（手势内）');
    ensureCameraAuth().then((ok) => {
      if (!ok) {
        this.setData({ running: false, statusText: '未获得摄像头权限，请在设置中开启后重试' });
        tts.speakNotice('未获得摄像头权限，请在设置中开启');
        return;
      }
      console.log('[index] 相机权限 OK，启动静止检测');
      this.setData({ running: true, resultText: '', statusText: '请确认静止安全，举手机至正前方' });
      tts.speakNotice('请确认处于静止安全状态，举起手机到正前方');

      this.detector = new StillnessDetector({
        holdMs: 2000,
        threshold: 0.6,
        onStable: () => this.captureAndDescribe(),
        onMoving: () => this.setData({ statusText: '检测到移动，请先站稳' })
      });
      this.detector.start();
    });
  },

  stopScene() {
    if (this.detector) {
      this.detector.stop();
      this.detector = null;
    }
    this._capturing = false;
    this.setData({ running: false, statusText: '已停止' });
  },

  // 静止达标后自动拍照
  captureAndDescribe() {
    if (this._capturing) return;
    this._capturing = true;
    if (!this.cameraCtx) {
      this.setData({ statusText: '相机未就绪，请重试' });
      tts.speakNotice('相机未就绪');
      this._capturing = false;
      return;
    }
    console.log('[capture] 静止达标，开始拍照');
    this.setData({ statusText: '正在拍摄…' });
    tts.speakNotice('正在拍摄');
    console.log('[index] cameraCtx 存在，调用 takePhoto');

    // 拍照超时兜底
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        console.error('[capture] 拍照超时（12秒无回调）');
        this.setData({ statusText: '拍照超时：相机可能未授权或被占用' });
        tts.speakNotice('拍照超时，请检查相机权限');
        this.setData({ running: false });
        this._capturing = false;
      }
    }, 12000);

    this.cameraCtx.takePhoto({
      quality: 'normal',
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
    console.log('[capture] 拍照成功', filePath);
    this.setData({ statusText: '处理图片中…' });
    this.fileToBase64(filePath).then((base64) => {
      const tCompress = Date.now();
      console.log('[timing] 拍照→base64压缩 ' + (tCompress - tPhoto) + 'ms');
      this.setData({ statusText: '调用识别接口…' });
      tts.speakNotice('正在识别环境，请稍候');
      let visionCall;
      try { visionCall = require('../../utils/visionCall'); }
      catch (modErr) {
        console.error('require visionCall 失败', modErr);
        this.setData({ statusText: '模块加载失败：' + (modErr.message || modErr), running: false });
        this._capturing = false;
        return;
      }
      return visionCall.callScene(base64, (t) => {
        console.log('[vision]', t);
        this.setData({ statusText: t });
      }).then((result) => {
        const tResult = Date.now();
        console.log('[timing] 压缩→识别结果 ' + (tResult - tCompress) + 'ms（含云函数+模型推理）');
        if (result.error) {
          const t = this.visionErrorText(result.error);
          this.setData({ statusText: t, running: false });
          tts.speakNotice(t);
          return;
        }
        const items = result.items || [];
        const text = this.formatItems(items);
        const lead = '已识别完成，请放下手机，下面为您描述周围环境。';
        this.setData({ resultText: text, statusText: '识别完成', running: false });
        // 顺序修正：先提示放下手机（引导语走 notice 通道，1x 固定倍速确保听得清），
        // 再朗读场景描述（正文走 speak 通道，跟随用户设定的倍速）
        tts.speakNotice(lead).then(() => tts.speak(text));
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

  fileToBase64(path) {
    // 统一走 imageUtil：彩色 + 阶梯压缩，保证 base64 不超 callFunction 载荷上限（约 1MB）。
    // ⚠️ 旧实现的兜底路径会直接 readFile 原图（手机原图 2–3MB），
    //    必然触发平台层 "data exceed max size"，请求根本到不了云函数。
    return imageUtil.prepareForScene(path).then((img) => {
      console.log('[img] 场景压缩完成：' + Math.round(img.bytes / 1024) + 'KB（档位 ' + img.level +
        '，base64 ' + Math.round(img.b64Len / 1024) + 'KB）');
      return img.b64;
    });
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

  formatItems(items) {
    if (!items || !items.length) return '未识别到明显物体，请重新拍摄';
    const order = { '高': 0, '中': 1, '低': 2 };
    const sorted = [...items].sort(
      (a, b) => (order[a.danger] != null ? order[a.danger] : 9) - (order[b.danger] != null ? order[b.danger] : 9)
    );
    const parts = sorted.map((it) => {
      const dist = it.distance ? `（${it.distance}）` : '';
      return `${it.position}${it.object}${dist}`;
    });
    return '注意，' + parts.join('，') + '。';
  },

  // ===== 全局语音调速 =====
  // ⚠️ 诚实反馈：插件降级通道（云 TTS 连续失败时启用）固定 1x 不变速，
  //    此时严禁播报"已设为 N 倍"等虚假信息，必须如实告知（_rateTip 处理）。
  // 注：倍速由云端 SF speed 直传生成（最高 4x），前端不再本地变速，故无本地上限提示。
  _rateTip(action, rate) {
    const degraded = tts.getChannel() === 'plugin' && Math.abs(rate - 1) > 0.01;
    if (degraded) return '网络语音通道不可用，倍速暂未生效，恢复后自动生效';
    // >2.4x 档：内容改由系统读屏（旁白/TalkBack）朗读，倍速由系统设置决定，不是 app 能控制的
    if (tts.usesReader(rate)) {
      return '已切换为系统读屏播报，若无声请确认已开启旁白或 TalkBack，倍速请在系统里设置';
    }
    if (action === 'reset') return '已恢复正常语速';
    if (action === 'faster') return '语速已加快';
    if (action === 'slower') return '语速已减慢';
    return '已设为 ' + rate.toFixed(1) + ' 倍语速';
  },

  appRate() {
    try { return getApp().getSpeechRate(); } catch (e) { return 1.5; }
  },

  updateRateText() {
    this.setData({ speechRateText: this.appRate().toFixed(2) + 'x' });
  },

  nudgeRate(e) {
    const dir = e.currentTarget.dataset.dir;
    const delta = dir === 'up' ? 0.25 : -0.25;
    const app = getApp();
    const r = app.setSpeechRate(app.getSpeechRate() + delta);
    this.updateRateText();
    tts.speakNotice(this._rateTip(dir === 'up' ? 'faster' : 'slower', r));
  },

  setRatePreset(e) {
    const rate = Number(e.currentTarget.dataset.rate);
    const app = getApp();
    app.setSpeechRate(rate);
    this.updateRateText();
    tts.speakNotice(this._rateTip('preset', rate));
  },

  openVoiceSpeed() {
    this.setData({ statusText: '请说：快一点 / 慢一点 / 两倍 / 正常' });
    tts.speakNotice('请说，快一点、慢一点、两倍、或正常');
    voice.listenAndAdjust((res) => {
      if (!res || !res.ok) {
        this.setData({ statusText: '没听清，已保持原速' });
        return;
      }
      this.updateRateText();
      const tip = this._rateTip(res.action, this.appRate());
      const s = tip + '，当前 ' + this.data.speechRateText;
      this.setData({ statusText: s });
      tts.speakNotice(s);
    });
  }
});
