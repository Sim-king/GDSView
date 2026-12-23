/**
 * 横竖屏自适应与手动 90° 旋转统一几何辅助模块
 *
 * - 支持系统自动横竖屏（pageOrientation: "auto" + onResize）
 * - 支持用户手动一键旋转（在手机锁定系统竖屏时，将整个版图与 UI 容器统一 90° 顺时针旋转至横屏）
 * - 自动在旋转前后完成物理视口坐标 <-> 逻辑舞台坐标的精确逆变换，确保触控缩放、测距吸附、标注绘制、小地图点击与抽屉手势 100% 对齐
 */

function readWindowMetrics(resizeEvent) {
  let winW = 375;
  let winH = 667;
  let dpr = 2;
  try {
    if (typeof wx !== 'undefined') {
      const info =
        typeof wx.getWindowInfo === 'function'
          ? wx.getWindowInfo()
          : typeof wx.getSystemInfoSync === 'function'
            ? wx.getSystemInfoSync()
            : null;
      if (info) {
        if (info.windowWidth > 0) winW = Math.round(info.windowWidth);
        if (info.windowHeight > 0) winH = Math.round(info.windowHeight);
        if (info.pixelRatio > 0) dpr = info.pixelRatio;
      }
    }
  } catch (e) {}

  if (resizeEvent && resizeEvent.size) {
    if (resizeEvent.size.windowWidth > 0) winW = Math.round(resizeEvent.size.windowWidth);
    if (resizeEvent.size.windowHeight > 0) winH = Math.round(resizeEvent.size.windowHeight);
  }

  let sysLandscape = winW > winH;
  if (resizeEvent && resizeEvent.deviceOrientation) {
    if (resizeEvent.deviceOrientation === 'landscape') sysLandscape = true;
    else if (resizeEvent.deviceOrientation === 'portrait') sysLandscape = false;
  }

  return { winW, winH, dpr, sysLandscape };
}

function computeLayoutState(metrics, manualRotated) {
  const winW = (metrics && metrics.winW) || 375;
  const winH = (metrics && metrics.winH) || 667;
  const dpr = (metrics && metrics.dpr) || 2;
  const sysLandscape = !!(metrics && metrics.sysLandscape);
  const rot = !!manualRotated;
  const isLandscape = rot ? !sysLandscape : sysLandscape;
  const shellW = rot ? winH : winW;
  const shellH = rot ? winW : winH;
  const shellStyle = rot
    ? 'width:' +
      shellW +
      'px;height:' +
      shellH +
      'px;right:auto;bottom:auto;transform-origin:0 0;transform:translateX(' +
      winW +
      'px) rotate(90deg);'
    : '';
  return {
    winW,
    winH,
    dpr,
    sysLandscape,
    manualRotated: rot,
    isLandscape,
    shellW,
    shellH,
    shellStyle,
  };
}

/**
 * 将 boundingClientRect() 返回的物理视口矩形还原为逻辑舞台矩形
 * 旋转 90° CW 后：物理 (x, y) = (winW - v, u) => 逻辑 width = rect.height, height = rect.width, left = rect.top, top = winW - rect.right
 */
function mapRectFromPhysical(rect, state) {
  if (!rect) return null;
  if (!state || !state.manualRotated) {
    return {
      width: rect.width || 0,
      height: rect.height || 0,
      left: typeof rect.left === 'number' ? rect.left : 0,
      top: typeof rect.top === 'number' ? rect.top : 0,
    };
  }
  const right =
    typeof rect.right === 'number' ? rect.right : (typeof rect.left === 'number' ? rect.left : 0) + (rect.width || 0);
  return {
    width: rect.height || 0,
    height: rect.width || 0,
    left: typeof rect.top === 'number' ? rect.top : 0,
    top: state.winW - right,
  };
}

/**
 * 将触摸点映射到逻辑画布/容器局部坐标 (sx, sy)
 * 未旋转时优先沿用 touch.x / touch.y；手动旋转态统一由物理 clientX / clientY 精确反算，消除不同 WebView 对旋转 canvas touch.x 的行为差异
 */
function mapTouchToLocal(touch, leftOffset, topOffset, state) {
  if (!touch) return { x: 0, y: 0 };
  if (state && state.manualRotated) {
    const cx = typeof touch.clientX === 'number' ? touch.clientX : typeof touch.pageX === 'number' ? touch.pageX : null;
    const cy = typeof touch.clientY === 'number' ? touch.clientY : typeof touch.pageY === 'number' ? touch.pageY : null;
    if (cx !== null && cy !== null) {
      const u = cy;
      const v = state.winW - cx;
      return {
        x: u - (leftOffset || 0),
        y: v - (topOffset || 0),
      };
    }
    return {
      x: typeof touch.x === 'number' ? touch.x : 0,
      y: typeof touch.y === 'number' ? touch.y : 0,
    };
  }
  if (typeof touch.x === 'number' && typeof touch.y === 'number') {
    return { x: touch.x, y: touch.y };
  }
  const cx = typeof touch.clientX === 'number' ? touch.clientX : typeof touch.pageX === 'number' ? touch.pageX : 0;
  const cy = typeof touch.clientY === 'number' ? touch.clientY : typeof touch.pageY === 'number' ? touch.pageY : 0;
  return {
    x: cx - (leftOffset || 0),
    y: cy - (topOffset || 0),
  };
}

/**
 * 获取触摸点在逻辑竖直轴（抽屉上下滑手势）上的坐标
 */
function mapClientYToLogical(touch, state) {
  if (!touch) return null;
  if (state && state.manualRotated) {
    return typeof touch.clientX === 'number' ? state.winW - touch.clientX : null;
  }
  return typeof touch.clientY === 'number' ? touch.clientY : null;
}

module.exports = {
  readWindowMetrics,
  computeLayoutState,
  mapRectFromPhysical,
  mapTouchToLocal,
  mapClientYToLogical,
};
