// 端侧质量预检：用 camera 实时帧（RGBA 原始像素缓冲，直接遍历，不经过 canvas、也不做文档角点检测）
// 估算 亮度 / 模糊度 / 内容占比 / 偏移方向，在调用云端混元之前把关，减少无效 API 调用，
// 并给用户"向左微移 / 贴近些"等方向引导。
//
// 说明：本模块只做"是否达标可拍"的粗筛与方向引导，并不检测纸张四角/四边形边界做透视校正——
// 那种角点检测是扫描类 App 用于裁边出 PDF 的，对"AI 能不能读"的盲用场景既非必要也会增加复杂度。
// 精度有限，不替代云端识别。
//
// 重要设计：模糊（sharpness）只作为【软提示】，"画面略糊"时仍允许拍照，避免把本可识别的图误杀；
// 真正阻塞拍照的只有 亮度 / 内容占比（太远或太近）/ 内容居中 三项。另加「对焦预热」避免镜头
// 还在搜索阶段就被判糊。

const BRIGHT_LOW = 50;     // 平均灰度低于此 → 太暗
const BRIGHT_HIGH = 225;   // 高于此 → 过曝
const COVER_MIN = 0.14;    // 内容占比低于此 → 太远
const COVER_MAX = 0.90;    // 高于此 → 太近 / 溢出
const OFFSET_TH = 0.20;    // 内容质心偏离中心比例阈值 → 提示方向
const SHARP_OK = 9;        // 模糊度软阈值：低于此只提示"略糊"，不阻塞
const SHARP_STEP = 3;      // 模糊检测在中央区域使用的细采样步长（越小越灵敏、越费算力）

class QualityChecker {
  constructor({ onUpdate, interval = 300, warmup = 800 } = {}) {
    this.onUpdate = onUpdate || function () {};
    this.interval = interval;     // 每多少 ms 分析一帧
    this.warmup = warmup;         // 启动后多少 ms 内只等待对焦、不做判定
    this.running = false;
    this.listener = null;
    this.last = 0;
    this.startTime = 0;
  }

  start(cameraCtx) {
    if (this.running) return;
    if (!cameraCtx || typeof cameraCtx.onCameraFrame !== 'function') return;
    this.running = true;
    this.startTime = Date.now();
    this.listener = cameraCtx.onCameraFrame((frame) => {
      const now = Date.now();
      if (now - this.last < this.interval) return;
      this.last = now;
      // 对焦预热期：镜头通常还在搜索焦点，此时画面偏糊是正常的，只提示等待、不判定
      if (now - this.startTime < this.warmup) {
        this.onUpdate({ ok: false, warming: true, advice: '正在自动对焦，请保持稳定', brightness: 0, sharpness: 0, coverage: 0 });
        return;
      }
      this.onUpdate(this.analyze(frame));
    });
    if (this.listener && typeof this.listener.start === 'function') {
      try { this.listener.start(); } catch (e) {}
    }
  }

  stop() {
    this.running = false;
    if (this.listener && typeof this.listener.stop === 'function') {
      try { this.listener.stop(); } catch (e) {}
    }
    this.listener = null;
  }

  // 中央区域扫描：覆盖画面中部约 60% 宽、70% 高（书页通常居中），同时算模糊/占比/质心
  analyze(frame) {
    const data = frame && frame.data;
    const width = frame && frame.width;
    const height = frame && frame.height;
    if (!data || !width || !height) {
      return { ok: false, advice: '取帧异常', brightness: 0, sharpness: 0, coverage: 0 };
    }
    const buf = data instanceof Uint8Array ? data : new Uint8Array(data);

    const x0 = Math.floor(width * 0.20), x1 = Math.floor(width * 0.80);
    const y0 = Math.floor(height * 0.15), y1 = Math.floor(height * 0.85);
    const s = SHARP_STEP;

    let sumGray = 0, count = 0;
    let contentPixels = 0;
    let sx = 0, sy = 0, sc = 0;
    let sharpSum = 0, sharpCount = 0;
    const prevRow = {}; // 上一行同列 x 的灰度，用于纵向梯度

    for (let y = y0; y <= y1; y += s) {
      let lastGray = -1; // 本行上一个采样点的灰度，用于横向梯度
      for (let x = x0; x <= x1; x += s) {
        const i = (y * width + x) * 4;
        const r = buf[i], g = buf[i + 1], b = buf[i + 2];
        const gray = (r * 299 + g * 587 + b * 114) / 1000;
        sumGray += gray; count++;

        if (gray > 30 && gray < 225) { // 视为内容（非纯黑/纯白背景）
          contentPixels++;
          sx += x; sy += y; sc++;
        }

        // 二维梯度（横向 + 纵向），比单独横向更能反映文字边缘清晰度
        const upGray = prevRow[x];
        if (upGray !== undefined && lastGray >= 0) {
          sharpSum += Math.abs(gray - upGray) + Math.abs(gray - lastGray);
          sharpCount++;
        } else if (upGray !== undefined) {
          sharpSum += Math.abs(gray - upGray); sharpCount++;
        } else if (lastGray >= 0) {
          sharpSum += Math.abs(gray - lastGray); sharpCount++;
        }

        prevRow[x] = gray;
        lastGray = gray;
      }
    }

    const brightness = count ? sumGray / count : 0;
    const coverage = count ? contentPixels / count : 0;
    const sharpness = sharpCount ? sharpSum / sharpCount : 0;

    // 内容质心偏移 → 方向引导（内容偏右说明手机偏左，应提示向左移把内容拉回中心）
    let dir = '';
    if (sc) {
      const cx = sx / sc, cy = sy / sc;
      const dx = (cx - (x0 + x1) / 2) / width;
      const dy = (cy - (y0 + y1) / 2) / height;
      if (Math.abs(dx) > OFFSET_TH || Math.abs(dy) > OFFSET_TH) {
        if (Math.abs(dx) >= Math.abs(dy)) dir = dx > 0 ? '请向左微移' : '请向右微移';
        else dir = dy > 0 ? '请向上微移' : '请向下微移';
      }
    }

    // 决策：模糊只做软提示（不阻塞）；阻塞项只有 亮 / 远 / 近 / 居中
    let advice = '';
    let ok = true;
    let blurry = false;
    if (brightness < BRIGHT_LOW) { advice = '光线较暗，请移到光线更好的位置'; ok = false; }
    else if (brightness > BRIGHT_HIGH) { advice = '光线过强，请避开直射光或拉远些'; ok = false; }
    else if (coverage < COVER_MIN) { advice = '请再贴近一些，让内容充满画面'; ok = false; }
    else if (coverage > COVER_MAX) { advice = '请稍微拉远一些'; ok = false; }
    else if (dir) { advice = dir + '，让内容居中'; ok = false; }
    else if (sharpness < SHARP_OK) { advice = '画面略糊，已为你识别'; ok = true; blurry = true; }
    else { advice = '很好，保持住'; ok = true; }

    return { ok, blurry, brightness, sharpness, coverage, advice, dir, score: ok ? 1 : 0 };
  }
}

module.exports = {
  QualityChecker,
  BRIGHT_LOW, BRIGHT_HIGH, SHARP_OK, SHARP_STEP, COVER_MIN, COVER_MAX, OFFSET_TH
};
