/**
 * 专为微信小程序触摸事件设计的无 DOM 球面轨道相机控制器
 *
 * 坐标系：Three.js 右手 Y-up
 * - theta：绕 Y 轴水平方位角（rad）
 * - phi：与 +Y 轴的夹角（rad），限幅在 [0.06, Math.PI * 0.495]，防止越过极点翻转或钻到衬底下方太深
 * - radius：相机到 target 的距离
 * 支持单指旋转、双指捏合缩放 + 双指平移、阻尼惯性与科研常用预设视角。
 */

const MIN_PHI = 0.05;
const MAX_PHI = Math.PI * 0.495;
const MIN_RADIUS = 12;
const MAX_RADIUS = 480;
const DAMPING = 0.84;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function createOrbitCamera(opts) {
  const o = opts || {};
  const defaultState = {
    theta: typeof o.theta === 'number' ? o.theta : Math.PI * 0.24,
    phi: typeof o.phi === 'number' ? o.phi : Math.PI * 0.31,
    radius: typeof o.radius === 'number' ? o.radius : 138,
    targetX: 0,
    targetY: typeof o.targetY === 'number' ? o.targetY : 4,
    targetZ: 0,
  };

  const state = Object.assign({}, defaultState);
  const vel = { dTheta: 0, dPhi: 0 };
  const gesture = {
    mode: 'none', // 'none' | 'rotate' | 'pinch'
    lastX: 0,
    lastY: 0,
    lastDist: 0,
    lastMidX: 0,
    lastMidY: 0,
  };

  function getTouchList(e) {
    if (!e) return [];
    if (Array.isArray(e.touches) && e.touches.length) return e.touches;
    if (e.detail && Array.isArray(e.detail.touches)) return e.detail.touches;
    return [];
  }

  function touchXY(t) {
    if (!t) return { x: 0, y: 0 };
    const x = typeof t.clientX === 'number' ? t.clientX : typeof t.x === 'number' ? t.x : t.pageX || 0;
    const y = typeof t.clientY === 'number' ? t.clientY : typeof t.y === 'number' ? t.y : t.pageY || 0;
    return { x, y };
  }

  function onTouchStart(e) {
    const touches = getTouchList(e);
    vel.dTheta = 0;
    vel.dPhi = 0;
    if (touches.length === 1) {
      const p = touchXY(touches[0]);
      gesture.mode = 'rotate';
      gesture.lastX = p.x;
      gesture.lastY = p.y;
      return true;
    }
    if (touches.length >= 2) {
      const p0 = touchXY(touches[0]);
      const p1 = touchXY(touches[1]);
      gesture.mode = 'pinch';
      gesture.lastDist = Math.hypot(p1.x - p0.x, p1.y - p0.y) || 1;
      gesture.lastMidX = (p0.x + p1.x) * 0.5;
      gesture.lastMidY = (p0.y + p1.y) * 0.5;
      return true;
    }
    gesture.mode = 'none';
    return false;
  }

  function panByScreenDelta(dx, dy, viewportH) {
    const h = Math.max(200, viewportH || 500);
    const scale = (state.radius * 1.15) / h;
    // 相机右向量 = (cos(theta), 0, -sin(theta))
    const rx = Math.cos(state.theta);
    const rz = -Math.sin(state.theta);
    // 相机前方水平投影 = (-sin(theta), 0, -cos(theta))
    const fx = -Math.sin(state.theta);
    const fz = -Math.cos(state.theta);

    const moveRight = -dx * scale;
    const moveFwd = dy * scale;
    state.targetX = clamp(state.targetX + rx * moveRight + fx * moveFwd, -140, 140);
    state.targetZ = clamp(state.targetZ + rz * moveRight + fz * moveFwd, -140, 140);
  }

  function onTouchMove(e, viewportW, viewportH) {
    const touches = getTouchList(e);
    if (!touches.length) return false;
    const w = Math.max(200, viewportW || 375);
    const h = Math.max(200, viewportH || 500);

    if (touches.length === 1) {
      const p = touchXY(touches[0]);
      if (gesture.mode !== 'rotate') {
        gesture.mode = 'rotate';
        gesture.lastX = p.x;
        gesture.lastY = p.y;
        return false;
      }
      const dx = p.x - gesture.lastX;
      const dy = p.y - gesture.lastY;
      gesture.lastX = p.x;
      gesture.lastY = p.y;

      const dTheta = (-dx / w) * Math.PI * 1.45;
      const dPhi = (-dy / h) * Math.PI * 1.15;
      state.theta += dTheta;
      state.phi = clamp(state.phi + dPhi, MIN_PHI, MAX_PHI);
      vel.dTheta = dTheta * 0.65;
      vel.dPhi = dPhi * 0.65;
      return true;
    }

    if (touches.length >= 2) {
      const p0 = touchXY(touches[0]);
      const p1 = touchXY(touches[1]);
      const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y) || 1;
      const midX = (p0.x + p1.x) * 0.5;
      const midY = (p0.y + p1.y) * 0.5;

      if (gesture.mode !== 'pinch') {
        gesture.mode = 'pinch';
        gesture.lastDist = dist;
        gesture.lastMidX = midX;
        gesture.lastMidY = midY;
        return false;
      }

      const ratio = gesture.lastDist / dist;
      if (isFinite(ratio) && ratio > 0.25 && ratio < 4) {
        state.radius = clamp(state.radius * ratio, MIN_RADIUS, MAX_RADIUS);
      }
      panByScreenDelta(midX - gesture.lastMidX, midY - gesture.lastMidY, h);
      gesture.lastDist = dist;
      gesture.lastMidX = midX;
      gesture.lastMidY = midY;
      vel.dTheta = 0;
      vel.dPhi = 0;
      return true;
    }
    return false;
  }

  function onTouchEnd(e) {
    const touches = getTouchList(e);
    if (touches.length === 1) {
      const p = touchXY(touches[0]);
      gesture.mode = 'rotate';
      gesture.lastX = p.x;
      gesture.lastY = p.y;
    } else {
      gesture.mode = 'none';
    }
  }

  /**
   * 推进一帧惯性阻尼；返回 true 表示相机仍在运动、需要继续重绘
   */
  function stepInertia() {
    if (gesture.mode !== 'none') return false;
    if (Math.abs(vel.dTheta) < 0.00035 && Math.abs(vel.dPhi) < 0.00035) {
      vel.dTheta = 0;
      vel.dPhi = 0;
      return false;
    }
    state.theta += vel.dTheta;
    state.phi = clamp(state.phi + vel.dPhi, MIN_PHI, MAX_PHI);
    vel.dTheta *= DAMPING;
    vel.dPhi *= DAMPING;
    return true;
  }

  function setPreset(name, targetY) {
    vel.dTheta = 0;
    vel.dPhi = 0;
    gesture.mode = 'none';
    state.targetX = 0;
    state.targetZ = 0;
    if (typeof targetY === 'number' && isFinite(targetY)) {
      state.targetY = targetY;
    } else {
      state.targetY = defaultState.targetY;
    }
    if (name === 'top') {
      state.theta = 0;
      state.phi = MIN_PHI;
      state.radius = 132;
    } else if (name === 'front') {
      state.theta = 0;
      state.phi = Math.PI * 0.44;
      state.radius = 135;
    } else if (name === 'side') {
      state.theta = Math.PI * 0.5;
      state.phi = Math.PI * 0.44;
      state.radius = 135;
    } else if (name === 'iso' || name === 'reset') {
      state.theta = defaultState.theta;
      state.phi = defaultState.phi;
      state.radius = defaultState.radius;
    }
  }

  function zoomBy(factor) {
    if (!(factor > 0)) return;
    state.radius = clamp(state.radius * factor, MIN_RADIUS, MAX_RADIUS);
  }

  function getCameraPose() {
    const sinPhi = Math.sin(state.phi);
    const cosPhi = Math.cos(state.phi);
    const x = state.targetX + state.radius * sinPhi * Math.sin(state.theta);
    const y = state.targetY + state.radius * cosPhi;
    const z = state.targetZ + state.radius * sinPhi * Math.cos(state.theta);
    return {
      position: { x, y, z },
      target: { x: state.targetX, y: state.targetY, z: state.targetZ },
    };
  }

  function applyToCamera(camera) {
    if (!camera) return;
    const pose = getCameraPose();
    camera.position.set(pose.position.x, pose.position.y, pose.position.z);
    camera.lookAt(pose.target.x, pose.target.y, pose.target.z);
  }

  return {
    state,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    stepInertia,
    setPreset,
    zoomBy,
    getCameraPose,
    applyToCamera,
  };
}

module.exports = {
  createOrbitCamera,
  MIN_PHI,
  MAX_PHI,
  MIN_RADIUS,
  MAX_RADIUS,
};
