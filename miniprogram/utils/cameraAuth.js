// 相机权限预检工具
// 必须在「用户手势（bindtap）」调用栈内同步发起 wx.authorize，
// 否则 iOS 会静默拦截、不弹窗（体验版典型卡死原因）。
// 返回 Promise<boolean>：true=已授权可继续；false=未授权（已引导去设置仍失败）。

function ensureCameraAuth() {
  return new Promise((resolve) => {
    // 关键：同步发起授权，保持在手势调用栈内
    wx.authorize({
      scope: 'scope.camera',
      success: () => {
        console.log('[cameraAuth] 授权成功 / 已授权');
        resolve(true);
      },
      fail: (e) => {
        console.warn('[cameraAuth] authorize 失败', JSON.stringify(e));
        // authorize 失败：可能是从未授权（部分基础库直接 fail）或被用户拒绝
        wx.getSetting({
          success: (res) => {
            if (res.authSetting['scope.camera'] === true) {
              return resolve(true);
            }
            // 曾被拒绝或未决定 → 引导去设置页手动开启
            wx.showModal({
              title: '需要摄像头权限',
              content: '视觉识别功能需要使用摄像头，请在设置中开启后重试。',
              confirmText: '去设置',
              cancelText: '取消',
              success: (r) => {
                if (r.confirm) {
                  wx.openSetting({
                    success: (s) => {
                      const ok = s.authSetting['scope.camera'] === true;
                      console.log('[cameraAuth] openSetting 结果:', ok);
                      resolve(ok);
                    },
                    fail: () => resolve(false)
                  });
                } else {
                  resolve(false);
                }
              },
              fail: () => resolve(false)
            });
          },
          fail: () => resolve(false)
        });
      }
    });
  });
}

module.exports = { ensureCameraAuth };
