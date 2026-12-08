// 视觉识别助手（sceread）- 上传脚本
// 用法（在能联网、可访问微信上传服务的机器/云主机上）：
//   1) npm install
//   2) 把从 mp 后台下载的「小程序代码上传密钥」重命名为 private.key 放到本目录
//   3) node upload.js
// 脚本会：① 上传前端为「上传版本」 ② 部署云函数 hunyuanVision / hunyuanReading / paddleOcr / tts
// 上传后请在 mp 后台「管理 → 版本管理」提交审核并发布。

const dns = require('dns');
// 尽量优先走 IPv4 出口：微信 CI 对 IPv6 来源支持不稳定，
// 若后台上传密钥开了 IP 白名单且只接受 IPv4，会报 -10008 invalid ip。
dns.setDefaultResultOrder('ipv4first');

const ci = require('miniprogram-ci');
const path = require('path');

const APPID = process.env.MP_APPID || 'wxYOUR_APPID';
const CLOUD_ENV = process.env.CLOUD_ENV || 'your-cloud-env-id';   // CloudBase 云环境 ID
const ROOT = path.resolve(__dirname, '..');            // 项目根目录
const PRIVATE_KEY = path.resolve(__dirname, 'private.key');
const VERSION = '1.0.10';                              // 版本号（新增共享 imageUtil 统一图片压缩：base64 卡死在 380KB 内，治 callFunction 载荷超限 data exceed max size；云端加入参体积守卫）
const DESC = '视觉识别助手';                            // 项目备注
const DEVELOPER = process.env.MP_DEVELOPER || 'your-name';         // 开发者（上传账号需为此身份）

const project = new ci.Project({
  appid: APPID,
  type: 'miniProgram',
  projectPath: ROOT,
  privateKeyPath: PRIVATE_KEY,
  env: CLOUD_ENV,
  ignores: [
    'node_modules/**/*',
    'deploy/**/*',
    'cloudfunctions/tts/node_modules/**/*'
  ]
});

async function uploadMiniProgram() {
  console.log('[1/3] 上传前端代码 ...');
  const res = await ci.upload({
    project,
    version: VERSION,
    desc: DESC,
    setting: {
      es6: true,
      enhance: true,
      minified: true,
      urlCheck: true
    }
  });
  console.log('  前端上传完成:', JSON.stringify(res));
}

async function deployFunction(name) {
  console.log('[deploy] 部署云函数', name, '...');
  await ci.cloud.uploadFunction({
    project,
    name,
    env: CLOUD_ENV,
    path: path.resolve(ROOT, 'cloudfunctions', name),
    remoteNpmInstall: false
  });
  console.log('  已部署', name);
}

async function main() {
  await uploadMiniProgram();
  console.log('[2/5] 部署 hunyuanVision ...');
  await deployFunction('hunyuanVision');
  console.log('[3/5] 部署 hunyuanReading ...');
  await deployFunction('hunyuanReading');
  console.log('[4/5] 部署 paddleOcr ...');
  await deployFunction('paddleOcr');
  console.log('[5/5] 部署 tts ...');
  await deployFunction('tts');
  console.log(`全部完成。版本 ${VERSION}（${DESC}）已由开发者 ${DEVELOPER} 上传，请到 mp 后台提交审核或发布。`);
}

main().catch((e) => {
  console.error('上传失败:', e);
  process.exit(1);
});
