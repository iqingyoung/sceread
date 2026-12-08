// 静止检测：监听加速度，计算滑动窗口方差，低于阈值持续 holdMs 视为静止（可用于触发拍照）
class StillnessDetector {
  constructor({ holdMs = 2000, threshold = 0.6, windowSize = 20, onStable, onMoving } = {}) {
    this.holdMs = holdMs;
    this.threshold = threshold;
    this.windowSize = windowSize;
    this.onStable = onStable;
    this.onMoving = onMoving;
    this.buffer = [];
    this.stableSince = 0;
    this.running = false;
    this._handler = this._onChange.bind(this);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.buffer = [];
    this.stableSince = 0;
    wx.startAccelerometer({ interval: 'game' });
    wx.onAccelerometerChange(this._handler);
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    wx.offAccelerometerChange(this._handler);
    wx.stopAccelerometer();
  }

  _onChange(e) {
    const mag = Math.sqrt(e.x * e.x + e.y * e.y + e.z * e.z);
    this.buffer.push(mag);
    if (this.buffer.length > this.windowSize) this.buffer.shift();
    if (this.buffer.length < this.windowSize) return;

    const mean = this.buffer.reduce((a, b) => a + b, 0) / this.buffer.length;
    const variance = this.buffer.reduce((a, b) => a + (b - mean) * (b - mean), 0) / this.buffer.length;

    const now = Date.now();
    if (variance < this.threshold) {
      if (this.stableSince === 0) this.stableSince = now;
      if (now - this.stableSince >= this.holdMs) {
        this.stableSince = 0;
        this.stop();
        if (this.onStable) this.onStable();
      }
    } else {
      this.stableSince = 0;
      if (this.onMoving) this.onMoving();
    }
  }
}

module.exports = { StillnessDetector };
