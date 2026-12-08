// 统一「拍照 → 压缩 → base64」流程，保证产物一定能通过 wx.cloud.callFunction 的载荷上限。
//
// 背景（2026-11-03 真机 D1 诊断踩坑）：
//   devtest 的 D1 把 524KB 原图直接 readFile 成 base64（约 700KB）塞进 callFunction，
//   微信在**传输层**就拒绝：cloud.callFunction:fail Error: data exceed max size，
//   请求根本没到云函数 —— 所以云端一条日志都没有，OCR 逻辑压根没被执行。
//   微信官方社区口径：大字段建议 < 100KB，单次调用整体载荷约 1MB。
//
// 策略：阶梯式压缩，每一级都实测体积，超限就降一档，直到落进预算。
//   OCR 路径转灰度：文字对比度更高（利于识别），且 JPEG 的 chroma 通道变成常量，体积明显下降。
//   场景描述路径保留彩色：识别物体颜色（红灯/黄牌）必须要有颜色信息。
//
// ⚠️ 阶梯耗尽仍超限时，**明确抛出 IMAGE_TOO_LARGE**，不要让平台层抛
//    不可读的 "data exceed max size"（用户完全不知道是照片太大）。

// base64 字符数预算（≈285KB 二进制），远低于 1MB 上限，留足 JSON 开销余量
const MAX_B64_LEN = 380 * 1024;

function b64Bytes(b64) {
  return Math.ceil((b64 || '').length * 3 / 4);
}

function readFileB64(filePath) {
  return new Promise(function (resolve, reject) {
    wx.getFileSystemManager().readFile({
      filePath: filePath,
      encoding: 'base64',
      success: function (r) { resolve(r.data); },
      fail: function (e) { reject(new Error('读取图片失败：' + ((e && e.errMsg) || '未知错误'))); }
    });
  });
}

// 单级压缩：等比缩到 maxSide + (可选)灰度 + jpg 画质
// 任何一步失败都 resolve(null)，由上层决定是否降档或兜底
function compressOnce(srcPath, maxSide, quality, grayscale) {
  return new Promise(function (resolve) {
    wx.getImageInfo({
      src: srcPath,
      success: function (info) {
        let tw = info.width, th = info.height;
        if (maxSide && Math.max(tw, th) > maxSide) {
          if (tw >= th) { th = Math.round(th * maxSide / tw); tw = maxSide; }
          else { tw = Math.round(tw * maxSide / th); th = maxSide; }
        }
        if (!tw || !th) return resolve(null);

        var finish = function (tempPath) {
          if (!tempPath) return resolve(null);
          readFileB64(tempPath).then(function (b64) {
            resolve({ b64: b64, tempPath: tempPath });
          }).catch(function () { resolve(null); });
        };

        // ① 优先走 OffscreenCanvas：**保证缩放一定生效**
        //    （wx.compressImage 的 compressedWidth/compressedHeight 在部分机型与基础库上不生效，
        //      只靠它可能每一档体积都超限 → 整条链路失败）
        var canvas = null;
        try {
          canvas = wx.createOffscreenCanvas({ type: '2d', width: tw, height: th });
        } catch (e) { canvas = null; }
        if (canvas && canvas.getContext) {
          var ctx = canvas.getContext('2d');
          var img = canvas.createImage();
          img.onload = function () {
            try {
              ctx.drawImage(img, 0, 0, tw, th);
              if (grayscale) {
                // 灰度化：文字对比度更高（利于识别），JPEG 的 chroma 通道变常量 → 体积明显下降
                var data = ctx.getImageData(0, 0, tw, th);
                var d = data.data;
                for (var i = 0; i < d.length; i += 4) {
                  var g = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
                  d[i] = d[i + 1] = d[i + 2] = g;
                }
                ctx.putImageData(data, 0, 0);
              }
              wx.canvasToTempFilePath({
                canvas: canvas,
                destWidth: tw,
                destHeight: th,
                fileType: 'jpg',
                quality: quality,
                success: function (r) { finish(r.tempFilePath); },
                fail: function () { finish(null); }
              });
            } catch (e) { resolve(null); }
          };
          img.onerror = function () { resolve(null); };
          img.src = srcPath;
          return;
        }

        // ② canvas 不可用 → 退回官方 compressImage
        var opt = { src: srcPath, quality: Math.max(10, Math.round(quality * 100)) };
        if (tw !== info.width || th !== info.height) {
          if (tw >= th) opt.compressedWidth = tw; else opt.compressedHeight = th;
        }
        wx.compressImage({
          src: opt.src,
          quality: opt.quality,
          compressedWidth: opt.compressedWidth,
          compressedHeight: opt.compressedHeight,
          success: function (c) { finish(c.tempFilePath); },
          fail: function () { finish(null); }
        });
      },
      fail: function () { resolve(null); }
    });
  });
}

// OCR 阶梯：灰度，兼顾识别质量与体积
const OCR_LADDER = [
  { maxSide: 1280, quality: 0.62, grayscale: true },
  { maxSide: 1280, quality: 0.50, grayscale: true },
  { maxSide: 1100, quality: 0.45, grayscale: true },
  { maxSide: 960,  quality: 0.40, grayscale: true },
  { maxSide: 820,  quality: 0.35, grayscale: true },
  { maxSide: 700,  quality: 0.30, grayscale: false },
  { maxSide: 560,  quality: 0.28, grayscale: false },
  { maxSide: 448,  quality: 0.25, grayscale: false }
];

// 场景描述阶梯：彩色（要认颜色），分辨率可以低一些
const SCENE_LADDER = [
  { maxSide: 960, quality: 0.70, grayscale: false },
  { maxSide: 800, quality: 0.60, grayscale: false },
  { maxSide: 640, quality: 0.50, grayscale: false },
  { maxSide: 512, quality: 0.45, grayscale: false },
  { maxSide: 448, quality: 0.40, grayscale: false }
];

function tooLarge(len) {
  var e = new Error('照片太大（压缩后约 ' + Math.round(len / 1024) + 'KB，超过 ' +
    Math.round(MAX_B64_LEN / 1024) + 'KB 上限），请靠近拍摄或换一张照片');
  e.code = 'IMAGE_TOO_LARGE';
  return e;
}

/**
 * 压缩图片并转 base64，保证长度不超预算。
 * @param {string} srcPath 本地图片路径
 * @param {object} opts { ladder, maxB64Len, onStep(p, result) }
 * @returns {Promise<{b64:string, bytes:number, b64Len:number, level:string}>}
 */
function prepareImage(srcPath, opts) {
  var o = opts || {};
  var ladder = o.ladder || OCR_LADDER;
  var budget = o.maxB64Len || MAX_B64_LEN;
  var onStep = o.onStep;
  var idx = 0;
  var best = null;

  function step() {
    if (idx >= ladder.length) return finish();
    var p = ladder[idx++];
    return compressOnce(srcPath, p.maxSide, p.quality, p.grayscale).then(function (r) {
      if (r && r.b64) {
        if (!best || r.b64.length < best.b64.length) best = r;
        onStep && onStep(p, r);
        if (r.b64.length <= budget) {
          return {
            b64: r.b64,
            bytes: b64Bytes(r.b64),
            b64Len: r.b64.length,
            level: p.maxSide + 'px/q' + p.quality + (p.grayscale ? '/灰' : '/彩')
          };
        }
      }
      return step();
    });
  }

  function finish() {
    // 阶梯里有成功产物：用最小的那个（在预算内就更好，超了也报错得准）
    if (best) {
      if (best.b64.length <= budget) {
        return {
          b64: best.b64,
          bytes: b64Bytes(best.b64),
          b64Len: best.b64.length,
          level: '降档'
        };
      }
      throw tooLarge(best.b64.length);
    }
    // 一级都没成功（getImageInfo 失败等）：退回读原图，再判体积
    return readFileB64(srcPath).then(function (b64) {
      if (b64.length > budget) throw tooLarge(b64.length);
      return {
        b64: b64,
        bytes: b64Bytes(b64),
        b64Len: b64.length,
        level: '原图'
      };
    });
  }

  return step();
}

// OCR 用（灰度）
function prepareForOcr(srcPath, opts) {
  var o = opts || {};
  o.ladder = o.ladder || OCR_LADDER;
  return prepareImage(srcPath, o);
}

// 场景描述用（彩色）
function prepareForScene(srcPath, opts) {
  var o = opts || {};
  o.ladder = o.ladder || SCENE_LADDER;
  return prepareImage(srcPath, o);
}

// 调用前体积预检：超限直接抛可读错误，别让平台抛 "data exceed max size"
function assertPayloadOk(b64, label) {
  var len = (b64 || '').length;
  if (len > MAX_B64_LEN) {
    throw tooLarge(len);
  }
  return len;
}

module.exports = {
  prepareImage: prepareImage,
  prepareForOcr: prepareForOcr,
  prepareForScene: prepareForScene,
  assertPayloadOk: assertPayloadOk,
  b64Bytes: b64Bytes,
  MAX_B64_LEN: MAX_B64_LEN,
  OCR_LADDER: OCR_LADDER,
  SCENE_LADDER: SCENE_LADDER
};
