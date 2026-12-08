App({
  globalData: {
    role: 'user',
    // 云开发环境 ID（请替换为你自己的；可在微信开发者工具「云开发」控制台查看）
    env: 'your-cloud-env-id',
    // 全局语音语速：范围 0.5–4.0（盲人群体常用 2–4 倍变调，默认 1.5 为舒适起步倍率）。
    // 持久化在 storage，重启后保持；所有 TTS 播报统一套用此倍率。
    speechRate: (function () {
      try {
        const v = wx.getStorageSync('speechRate');
        return (typeof v === 'number' && v >= 0.5 && v <= 4.0) ? v : 1.5;
      } catch (e) { return 1.5; }
    })()
  },
  onLaunch() {
    if (!wx.cloud) {
      console.error('当前基础库不支持云开发，请使用 2.2.3 以上基础库');
      return;
    }
    wx.cloud.init({
      env: this.globalData.env,
      traceUser: true
    });
    // 关闭 vConsole 调试面板：确保上传的体验版/正式版不残留调试模式
    // （vConsole 多为之前真机/远程调试时残留的设备级状态，此处启动时强制关闭）
    try { wx.setEnableDebug({ enableDebug: false }); } catch (e) {}
    // 关键：让 InnerAudioContext 不受手机静音/铃声开关影响（iPhone 静音模式下默认不出声且不报错）
    try {
      wx.setInnerAudioOption({
        obeyMuteSwitch: false,
        mixWithOther: true,
        success: () => console.log('音频选项已设为忽略静音键'),
        fail: (e) => console.warn('setInnerAudioOption 失败', e)
      });
    } catch (e) { console.warn('setInnerAudioOption 不支持', e); }
  },
  getSpeechRate() {
    return (typeof this.globalData.speechRate === 'number') ? this.globalData.speechRate : 1.0;
  },
  // 全局语速设置：clamp 到 0.5–4.0 并持久化，返回生效值
  setSpeechRate(rate) {
    const r = Math.min(4.0, Math.max(0.5, Number(rate) || 1.5));
    this.globalData.speechRate = r;
    try { wx.setStorageSync('speechRate', r); } catch (e) {}
    return r;
  }
});
