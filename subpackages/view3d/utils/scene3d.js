/**
 * Three.js 场景渲染控制器（适配微信小程序 WebGL Canvas 与 threejs-miniprogram r108）
 *
 * 特点：
 * - 按需渲染（手势/滑块/阻尼运动时渲染，静止后自动停帧省电）
 * - Z 轴夸大倍率、层间爆炸视图、单层厚度/高度/透明度/显隐全部 O(1) 实时更新，无需重建几何
 * - 支持 X / Y 实时截面剖切（Clipping Plane）
 * - 支持深色科研 / 白底论文双主题、顶面轮廓增强与基底开关
 * - 显式 dispose() 清理所有 GPU Buffer/Material/Renderer，避免 iOS WebGL 上下文泄漏
 */

const { computeLayerTransform } = require('./stackup');
const { createOrbitCamera } = require('./orbit-camera');

function setGeomAttr(geom, name, attr) {
  if (typeof geom.setAttribute === 'function') {
    geom.setAttribute(name, attr);
  } else if (typeof geom.addAttribute === 'function') {
    geom.addAttribute(name, attr);
  }
}

function disposeObjectTree(obj) {
  if (!obj) return;
  if (typeof obj.traverse === 'function') {
    obj.traverse((child) => {
      if (child.geometry && typeof child.geometry.dispose === 'function') {
        child.geometry.dispose();
      }
      if (child.material) {
        if (Array.isArray(child.material)) {
          for (let i = 0; i < child.material.length; i++) {
            if (child.material[i] && typeof child.material[i].dispose === 'function') {
              child.material[i].dispose();
            }
          }
        } else if (typeof child.material.dispose === 'function') {
          child.material.dispose();
        }
      }
    });
  }
}

function createScene3DController(opts) {
  const THREE = opts.THREE;
  const canvas = opts.canvas;
  let width = Math.max(1, opts.width || 360);
  let height = Math.max(1, opts.height || 480);
  const dpr = Math.min(2, Math.max(1, opts.dpr || 1));

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: false,
    preserveDrawingBuffer: true,
  });
  if (typeof renderer.setPixelRatio === 'function') renderer.setPixelRatio(dpr);
  if (typeof renderer.setSize === 'function') renderer.setSize(width, height, false);
  renderer.localClippingEnabled = true;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(36, width / height, 0.5, 2500);
  const orbit = createOrbitCamera({ radius: 136, targetY: 6 });
  orbit.applyToCamera(camera);

  // 三点柔和科研照明
  const ambientLight = new THREE.AmbientLight(0xffffff, 0.55);
  const hemiLight = new THREE.HemisphereLight(0xf8fafc, 0x334155, 0.42);
  const keyLight = new THREE.DirectionalLight(0xffffff, 0.82);
  keyLight.position.set(85, 145, 75);
  const fillLight = new THREE.DirectionalLight(0xdbeafe, 0.36);
  fillLight.position.set(-90, 80, -75);

  scene.add(ambientLight);
  scene.add(hemiLight);
  scene.add(keyLight);
  scene.add(fillLight);

  const rootGroup = new THREE.Group();
  scene.add(rootGroup);

  let gridHelper = null;
  let substrateMesh = null;
  let substrateEdge = null;
  let layerHandles = [];
  let currentMetrics = null;
  let currentStackup = null;
  let currentControls = {
    theme: 'dark', // 'dark' | 'light'
    zScale: 1,
    explode: 0,
    showEdges: true,
    showSubstrate: true,
    showGrid: true,
    clipAxis: 'none', // 'none' | 'x' | 'y'
    clipPos: 0, // [-1, 1]
  };

  const clipPlane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 1000);
  let rafId = null;
  let rafMode = 'none'; // 'canvas' | 'timeout'
  let disposed = false;

  function scheduleRender() {
    if (disposed || rafId !== null) return;
    const cb = () => {
      rafId = null;
      rafMode = 'none';
      if (disposed) return;
      const moving = orbit.stepInertia();
      orbit.applyToCamera(camera);
      renderer.render(scene, camera);
      if (moving) scheduleRender();
    };
    if (canvas && typeof canvas.requestAnimationFrame === 'function') {
      rafMode = 'canvas';
      rafId = canvas.requestAnimationFrame(cb);
    } else {
      rafMode = 'timeout';
      rafId = setTimeout(cb, 16);
    }
  }

  function renderNow() {
    if (disposed) return;
    orbit.applyToCamera(camera);
    renderer.render(scene, camera);
  }

  function rebuildGrid(theme) {
    if (gridHelper) {
      scene.remove(gridHelper);
      disposeObjectTree(gridHelper);
      gridHelper = null;
    }
    const isLight = theme === 'light';
    const c1 = isLight ? 0xcbd5e1 : 0x334155;
    const c2 = isLight ? 0xe2e8f0 : 0x1e293b;
    gridHelper = new THREE.GridHelper(160, 16, c1, c2);
    gridHelper.visible = !!currentControls.showGrid;
    scene.add(gridHelper);
  }

  function applyTheme(theme) {
    const isLight = theme === 'light';
    currentControls.theme = isLight ? 'light' : 'dark';
    const bgHex = isLight ? 0xffffff : 0x0f172a;
    scene.background = new THREE.Color(bgHex);
    if (typeof renderer.setClearColor === 'function') {
      renderer.setClearColor(bgHex, 1);
    }
    ambientLight.intensity = isLight ? 0.68 : 0.52;
    hemiLight.intensity = isLight ? 0.46 : 0.38;
    keyLight.intensity = isLight ? 0.78 : 0.86;
    fillLight.intensity = isLight ? 0.32 : 0.40;

    rebuildGrid(currentControls.theme);
    const edgeColor = isLight ? 0x1e293b : 0xf8fafc;
    const edgeOpacity = isLight ? 0.34 : 0.24;
    for (let i = 0; i < layerHandles.length; i++) {
      const h = layerHandles[i];
      if (h.edgeMat) {
        h.edgeMat.color.setHex(edgeColor);
        h.edgeMat.opacity = edgeOpacity;
      }
    }
    if (substrateEdge && substrateEdge.material) {
      substrateEdge.material.color.setHex(isLight ? 0x64748b : 0x94a3b8);
    }
    updateGridY();
    scheduleRender();
  }

  function updateClippingPlanes() {
    const axis = currentControls.clipAxis;
    const pos = Math.max(-1, Math.min(1, Number(currentControls.clipPos) || 0));
    const active = axis === 'x' || axis === 'y';
    const halfSpan = currentMetrics
      ? Math.max(currentMetrics.sceneWidth, currentMetrics.sceneDepth) * 0.56
      : 56;
    if (axis === 'x') {
      // 保留 x <= pos * halfSpan
      clipPlane.normal.set(-1, 0, 0);
      clipPlane.constant = pos * halfSpan;
    } else if (axis === 'y') {
      // layoutY 对应 3D -z；保留 z >= -pos * halfSpan（即 layoutY <= pos * halfSpan）
      clipPlane.normal.set(0, 0, 1);
      clipPlane.constant = pos * halfSpan;
    }
    const planes = active ? [clipPlane] : [];
    for (let i = 0; i < layerHandles.length; i++) {
      const h = layerHandles[i];
      h.material.clippingPlanes = planes;
      h.material.needsUpdate = true;
      if (h.edgeMat) {
        h.edgeMat.clippingPlanes = planes;
        h.edgeMat.needsUpdate = true;
      }
    }
    if (substrateMesh && substrateMesh.material) {
      substrateMesh.material.clippingPlanes = planes;
      substrateMesh.material.needsUpdate = true;
    }
    if (substrateEdge && substrateEdge.material) {
      substrateEdge.material.clippingPlanes = planes;
      substrateEdge.material.needsUpdate = true;
    }
  }

  function updateGridY() {
    if (!gridHelper) return;
    if (substrateMesh && substrateMesh.visible) {
      const subH = substrateMesh.scale.y || 2;
      gridHelper.position.y = substrateMesh.position.y - subH * 0.5 - 0.15;
    } else {
      gridHelper.position.y = -0.25;
    }
    gridHelper.visible = !!currentControls.showGrid;
  }

  function clearModel() {
    while (rootGroup.children.length > 0) {
      const child = rootGroup.children[0];
      rootGroup.remove(child);
      disposeObjectTree(child);
    }
    layerHandles = [];
    substrateMesh = null;
    substrateEdge = null;
  }

  /**
   * 装载 mesh-builder 输出的网格数据包
   */
  function loadMeshes(meshData, stackup, controls) {
    clearModel();
    currentMetrics = meshData.metrics;
    currentStackup = stackup;
    if (controls) {
      currentControls = Object.assign({}, currentControls, controls);
    }

    const isLight = currentControls.theme === 'light';
    const edgeColor = isLight ? 0x1e293b : 0xf8fafc;
    const edgeOpacity = isLight ? 0.34 : 0.24;

    // 1) 创建衬底块（BoxGeometry 1×1×1，靠 scale 动态匹配）
    const subW = Math.max(12, currentMetrics.sceneWidth * 1.14);
    const subD = Math.max(12, currentMetrics.sceneDepth * 1.14);
    const subGeo = new THREE.BoxGeometry(subW, 1, subD);
    const subSpec = (stackup && stackup.substrate) || { color: '#94a3b8', opacity: 0.35 };
    const subMat = new THREE.MeshPhongMaterial({
      color: new THREE.Color(subSpec.color || '#94a3b8'),
      transparent: true,
      opacity: typeof subSpec.opacity === 'number' ? subSpec.opacity : 0.35,
      shininess: 18,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    substrateMesh = new THREE.Mesh(subGeo, subMat);
    substrateMesh.renderOrder = 1;
    rootGroup.add(substrateMesh);

    if (typeof THREE.EdgesGeometry === 'function') {
      const subEdgeGeo = new THREE.EdgesGeometry(subGeo);
      const subEdgeMat = new THREE.LineBasicMaterial({
        color: isLight ? 0x64748b : 0x94a3b8,
        transparent: true,
        opacity: 0.35,
      });
      substrateEdge = new THREE.LineSegments(subEdgeGeo, subEdgeMat);
      substrateMesh.add(substrateEdge);
    }

    // 2) 为每个图层创建 Group + 合并分块 Mesh + 可选顶面轮廓线
    const entryMap = Object.create(null);
    const stackLayers = (stackup && stackup.layers) || [];
    for (let i = 0; i < stackLayers.length; i++) {
      entryMap[stackLayers[i].key] = stackLayers[i];
    }

    for (let i = 0; i < meshData.layers.length; i++) {
      const lm = meshData.layers[i];
      const entry = entryMap[lm.key] || {
        key: lm.key,
        color: lm.color,
        z0Um: i * 0.4,
        thicknessUm: 0.28,
        opacity: 0.94,
        visible: true,
        order: i,
      };
      const group = new THREE.Group();
      const mat = new THREE.MeshPhongMaterial({
        color: new THREE.Color(entry.color || lm.color || '#2563eb'),
        specular: new THREE.Color(0x2a2f3a),
        shininess: 28,
        transparent: entry.opacity < 0.99,
        opacity: entry.opacity,
        depthWrite: entry.opacity >= 0.85,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });

      for (let c = 0; c < lm.chunks.length; c++) {
        const chunk = lm.chunks[c];
        const geo = new THREE.BufferGeometry();
        setGeomAttr(geo, 'position', new THREE.BufferAttribute(chunk.positions, 3));
        setGeomAttr(geo, 'normal', new THREE.BufferAttribute(chunk.normals, 3));
        geo.setIndex(new THREE.BufferAttribute(chunk.indices, 1));
        const mesh = new THREE.Mesh(geo, mat);
        mesh.renderOrder = 10 + i;
        group.add(mesh);
      }

      let edgeLines = null;
      let edgeMat = null;
      if (lm.edgePositions && lm.edgePositions.length >= 6) {
        const edgeGeo = new THREE.BufferGeometry();
        setGeomAttr(edgeGeo, 'position', new THREE.BufferAttribute(lm.edgePositions, 3));
        edgeMat = new THREE.LineBasicMaterial({
          color: edgeColor,
          transparent: true,
          opacity: edgeOpacity,
        });
        edgeLines = new THREE.LineSegments(edgeGeo, edgeMat);
        edgeLines.renderOrder = 100 + i;
        group.add(edgeLines);
      }

      rootGroup.add(group);
      layerHandles.push({
        key: lm.key,
        group,
        material: mat,
        edgeLines,
        edgeMat,
      });
    }

    applyTheme(currentControls.theme);
    updateStackupAndControls(stackup, currentControls);
    setPresetView('iso');
  }

  /**
   * 实时更新工艺层叠与视图参数（O(1)，无需重建 BufferGeometry）
   */
  function updateStackupAndControls(stackup, patchControls) {
    if (stackup) currentStackup = stackup;
    if (patchControls) {
      const prevTheme = currentControls.theme;
      currentControls = Object.assign({}, currentControls, patchControls);
      if (patchControls.theme && patchControls.theme !== prevTheme) {
        applyTheme(currentControls.theme);
      }
    }
    if (!currentMetrics || !currentStackup) return;

    const entryMap = Object.create(null);
    const list = currentStackup.layers || [];
    for (let i = 0; i < list.length; i++) entryMap[list[i].key] = list[i];

    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < layerHandles.length; i++) {
      const h = layerHandles[i];
      const entry = entryMap[h.key];
      if (!entry) continue;
      const tf = computeLayerTransform(entry, currentMetrics, currentControls);
      h.group.visible = entry.visible !== false;
      h.group.position.y = tf.yPos;
      h.group.scale.y = tf.yHeight;
      if (entry.visible !== false) {
        if (tf.yPos < minY) minY = tf.yPos;
        if (tf.yTop > maxY) maxY = tf.yTop;
      }

      if (entry.color) h.material.color.set(entry.color);
      const op = typeof entry.opacity === 'number' ? entry.opacity : 0.94;
      h.material.opacity = op;
      h.material.transparent = op < 0.99;
      h.material.depthWrite = op >= 0.85;
      h.material.needsUpdate = true;

      if (h.edgeLines) {
        h.edgeLines.visible = !!currentControls.showEdges;
      }
    }

    if (!isFinite(minY)) {
      minY = 0;
      maxY = 12;
    }

    if (substrateMesh) {
      const subSpec = currentStackup.substrate || {};
      const showSub = !!currentControls.showSubstrate && subSpec.visible !== false;
      substrateMesh.visible = showSub;
      const subThickUm = Math.max(0.2, subSpec.thicknessUm || 1.2);
      const effScale =
        currentMetrics.umToScene *
        currentMetrics.defaultZExaggeration *
        Math.max(0.2, Math.min(8, currentControls.zScale || 1));
      const subH = Math.max(1.4, Math.min(18, subThickUm * effScale * 0.65));
      substrateMesh.scale.y = subH;
      substrateMesh.position.y = minY - subH * 0.5 - 0.12;
      if (subSpec.color) substrateMesh.material.color.set(subSpec.color);
      if (typeof subSpec.opacity === 'number') {
        substrateMesh.material.opacity = subSpec.opacity;
      }
    }

    // 记录模型中心高度供预设视角瞄准
    currentMetrics.centerY = (minY + maxY) * 0.5;
    updateGridY();
    updateClippingPlanes();
    scheduleRender();
  }

  function setPresetView(name) {
    const cy = currentMetrics && isFinite(currentMetrics.centerY) ? currentMetrics.centerY : 6;
    orbit.setPreset(name, cy);
    scheduleRender();
  }

  function resize(newW, newH) {
    width = Math.max(1, newW || width);
    height = Math.max(1, newH || height);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    if (typeof renderer.setSize === 'function') {
      renderer.setSize(width, height, false);
    }
    scheduleRender();
  }

  function onTouchStart(e) {
    if (orbit.onTouchStart(e)) scheduleRender();
  }

  function onTouchMove(e) {
    if (orbit.onTouchMove(e, width, height)) scheduleRender();
  }

  function onTouchEnd(e) {
    orbit.onTouchEnd(e);
    scheduleRender();
  }

  function zoomBy(factor) {
    orbit.zoomBy(factor);
    scheduleRender();
  }

  function dispose() {
    disposed = true;
    if (rafId !== null) {
      if (rafMode === 'canvas' && canvas && typeof canvas.cancelAnimationFrame === 'function') {
        canvas.cancelAnimationFrame(rafId);
      } else if (rafMode === 'timeout') {
        clearTimeout(rafId);
      }
      rafId = null;
      rafMode = 'none';
    }
    clearModel();
    if (gridHelper) {
      scene.remove(gridHelper);
      disposeObjectTree(gridHelper);
      gridHelper = null;
    }
    if (typeof renderer.dispose === 'function') {
      renderer.dispose();
    }
  }

  return {
    orbit,
    loadMeshes,
    updateStackupAndControls,
    applyTheme,
    setPresetView,
    zoomBy,
    resize,
    renderNow,
    onTouchStart,
    onTouchMove,
    onTouchEnd,
    dispose,
  };
}

module.exports = {
  createScene3DController,
};
