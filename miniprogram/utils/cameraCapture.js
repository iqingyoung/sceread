// 基于 <camera> 组件的 onCameraFrame 实时取帧，绕过 takePhoto（体验版该 API 会静默挂起），
// 也不走 wx.chooseMedia 系统相机（体验版回调不回来）。
// 取到的帧是 RGBA 原始像素，画到隐藏的 2D canvas 后再导出为 jpg 临时文件，供后续压缩/识别使用。
//
// 用法：
//   const cap = createCameraCapture();
//   cap.start(cameraCtx);            // 在 onReady（<camera> 渲染后）调用一次
//   cap.capture().then(tempFilePath => ...).catch(err => ...);
//   cap.stop();                      // 页面卸载/停止时调用

function createCameraCapture() {
  let listener = null;
  let latest = null;        // 最近一帧 { data: ArrayBuffer, width, height }
  let canvasNode = null;
  let started = false;

  function prepareCanvas() {
    return new Promise((resolve, reject) => {
      if (canvasNode) return resolve(canvasNode);
      const q = wx.createSelectorQuery();
      q.select('#captureCanvas').fields({ node: true }).exec((res) => {
        if (res && res[0] && res[0].node) {
          canvasNode = res[0].node;
          resolve(canvasNode);
        } else {
          reject(new Error('captureCanvas 未就绪'));
        }
      });
    });
  }

  function start(cameraCtx) {
    if (!cameraCtx || started) return;
    started = true;
    listener = cameraCtx.onCameraFrame((frame) => {
      // frame: { data: ArrayBuffer, width, height }，data 为 RGBA 一维数组
      latest = frame;
    });
    if (listener && listener.start) {
      listener.start({
        success: () => console.log('[cam] onCameraFrame 已启动'),
        fail: (e) => console.error('[cam] onCameraFrame 启动失败', e)
      });
    }
    prepareCanvas().catch(() => {}); // 先预热，capture 时再重试
  }

  // 取一帧并导出为 jpg 临时文件；最多等待 8 秒直到有新帧
  // 入口立即清掉 latest，强制等到下一帧到来（避免连续拍两次返回同一帧）
  function capture() {
    latest = null;
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 8000;
      const tick = () => {
        if (latest) {
          prepareCanvas().then((canvas) => {
            try {
              const { data, width, height } = latest;
              const ctx = canvas.getContext('2d');
              canvas.width = width;
              canvas.height = height;
              const imgData = ctx.createImageData(width, height);
              // 用 Uint8ClampedArray 直接 view 到同一块内存（不复制），省一半内存
              imgData.data.set(new Uint8ClampedArray(data));
              ctx.putImageData(imgData, 0, 0);
              wx.canvasToTempFilePath({
                canvas,
                fileType: 'jpg',
                quality: 0.8,
                success: (r) => resolve(r.tempFilePath),
                fail: (e) => reject(e)
              });
            } catch (e) {
              reject(e);
            }
          }).catch(reject);
        } else if (Date.now() < deadline) {
          setTimeout(tick, 150);
        } else {
          reject(new Error('未获取到相机帧（相机可能未就绪或未授权）'));
        }
      };
      tick();
    });
  }

  function stop() {
    if (listener && listener.stop) {
      try { listener.stop(); } catch (e) { /* ignore */ }
    }
    listener = null;
    latest = null;
    started = false;
  }

  return { start, capture, stop };
}

module.exports = { createCameraCapture };
