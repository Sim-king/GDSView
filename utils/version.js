/**
 * 版本信息
 *
 * 有两套号码，不要混：
 *  - 上传版本号（微信后台显示的那个 1.0.x）：由上传流程分配，代码改不了，
 *    但真机运行时会通过 getAccountInfoSync 注入进来
 *  - 语义版本 VERSION：我们自己维护，用于更新日志分组
 *
 * 对外显示一律用「上传版本号」，这样小程序里看到的和微信里看到的完全一致。
 * 开发版/预览面板拿不到上传版本，退回语义版本，并标注「开发版」。
 */

const VERSION = '1.13.0';
const BUILD = '2026-12-06';

function getRuntime() {
  try {
    const info = wx.getAccountInfoSync();
    const mp = (info && info.miniProgram) || {};
    return {
      version: mp.version || '',
      envVersion: mp.envVersion || '',
    };
  } catch (e) {
    return { version: '', envVersion: '' };
  }
}

function envLabel(envVersion) {
  if (envVersion === 'trial') return '体验版';
  if (envVersion === 'release') return '正式版';
  return '开发版';
}

/** 对外版本号：真机取微信注入的上传版本，拿不到时用语义版本 */
function getDisplayVersion() {
  const rt = getRuntime();
  return rt.version || VERSION;
}

/** 首页/图层面板底部显示的完整标签 */
function getVersionLabel() {
  const rt = getRuntime();
  return 'v' + getDisplayVersion() + ' · ' + envLabel(rt.envVersion);
}

module.exports = {
  VERSION,
  BUILD,
  getDisplayVersion,
  getVersionLabel,
};
