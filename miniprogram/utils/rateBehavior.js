// 全局语音调速行为（Behavior），供各页面复用，避免重复。
// 包含：等效调速键(▲/▼ ±0.25)、1x/2x/3x/4x 预设、语音对话调速、实时倍率显示。
//
// ⚠️ 诚实反馈原则（2026-10-16）：插件降级通道（云 TTS 连续失败时启用）固定 1x 不变速，
//    此时严禁播报"已设为 N 倍"等虚假信息，必须如实告知"倍速暂未生效"（rateTip 处理）。
const tts = require('./tts');
const voice = require('./voiceControl');

// 变速反馈文案：action ∈ faster | slower | preset | reset
function rateTip(action, rate) {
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
}

module.exports = Behavior({
  data: {
    speechRateText: '1.50x'
  },
  methods: {
    appRate() {
      try { return getApp().getSpeechRate(); } catch (e) { return 1.5; }
    },
    updateRateText() {
      this.setData({ speechRateText: this.appRate().toFixed(2) + 'x' });
    },
    // 右侧等效调速键：上滑加速 / 下滑减速（小程序无物理音量键事件，此为替代方案）
    nudgeRate(e) {
      const dir = e.currentTarget.dataset.dir;
      const delta = dir === 'up' ? 0.25 : -0.25;
      const app = getApp();
      const r = app.setSpeechRate(app.getSpeechRate() + delta);
      this.updateRateText();
      tts.speakNotice(rateTip(dir === 'up' ? 'faster' : 'slower', r));
    },
    // 直达倍率预设（盲人群体常用 2–4 倍）
    setRatePreset(e) {
      const rate = Number(e.currentTarget.dataset.rate);
      const app = getApp();
      app.setSpeechRate(rate);
      this.updateRateText();
      tts.speakNotice(rateTip('preset', rate));
    },
    // 语音对话调速：说"快一点 / 慢一点 / 两倍 / 三倍 / 四倍 / 最快 / 正常"即可调整
    openVoiceSpeed() {
      this.setData({ statusText: '请说：快一点 / 慢一点 / 两倍 / 正常' });
      tts.speakNotice('请说，快一点、慢一点、两倍、或正常');
      voice.listenAndAdjust((res) => {
        if (!res || !res.ok) {
          this.setData({ statusText: '没听清，已保持原速' });
          return;
        }
        this.updateRateText();
        const tip = rateTip(res.action, this.appRate());
        const s = tip + '，当前 ' + this.data.speechRateText;
        this.setData({ statusText: s });
        tts.speakNotice(s);
      });
    }
  }
});
