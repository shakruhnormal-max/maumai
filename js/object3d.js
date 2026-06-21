/* ============================================================
   OBJECT3D.JS  —  создание псевдо-3D объектов через Three.js
   Режим A: прямоугольная экструдированная пластина (DoubleSide — обе стороны видны)
   Режим B: экструзия по альфа-маске — контур из пикселей, форма облегает картинку
   ============================================================ */
window.Object3D = (function () {

  const { state } = App;

  /* ---- загрузка текстуры из dataURL ---- */
  function loadTexture(dataURL) {
    return new Promise((resolve) => {
      const loader = new THREE.TextureLoader();
      loader.load(dataURL, (tex) => {
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.anisotropy = 4;
        resolve(tex);
      });
    });
  }

  /* ---- загрузить Image из dataURL ---- */
  function loadImage(dataURL) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.src = dataURL;
    });
  }

  /* ---- построить mesh для объекта ---- */
  async function buildMesh(obj) {
    if (obj._mesh && state.scene) {
      state.scene.remove(obj._mesh);
      obj._mesh = null;
    }

    // Используем processedURL если удаление фона включено
    const url = (obj.useBgRemove && obj.processedURL) ? obj.processedURL : obj.imageURL;
    if (!url) return null;

    const tex = await loadTexture(url);
    obj._texture = tex;

    const imgW = tex.image.width;
    const imgH = tex.image.height;
    const aspect = imgW / imgH;

    const objH = 1;
    const objW = aspect;
    const depth = (obj.thickness / Math.max(imgW, imgH)) * objH * 5;

    const group = new THREE.Group();

    if (obj.mode === 'A') {
      // --- Режим A: BoxGeometry — обе стороны с текстурой, DoubleSide ---
      const geo = new THREE.BoxGeometry(objW, objH, depth);

      // Единый материал DoubleSide для лица и спины — обе стороны рендерятся
      const matFace = new THREE.MeshLambertMaterial({
        map: tex,
        transparent: true,
        alphaTest: 0.05,
        side: THREE.DoubleSide,
      });
      const matSide = new THREE.MeshLambertMaterial({
        color: _sampleEdgeColor(tex),
        transparent: true,
        opacity: 1.0,
      });

      // BoxGeometry порядок материалов: right, left, top, bottom, front, back
      // front (idx 4) и back (idx 5) — текстурный DoubleSide
      // Остальные — боковины цвет из краёв
      const materials = [matSide, matSide, matSide, matSide, matFace, matFace];
      const mesh = new THREE.Mesh(geo, materials);
      group.add(mesh);

    } else {
      // --- Режим B: форма облегает вырезанный объект по альфа-контуру ---
      const img = tex.image;
      const shape = await _buildAlphaShape(img, objW, objH);

      // Если не удалось построить форму — фолбек на PlaneGeometry
      const geoFront = shape
        ? new THREE.ShapeGeometry(shape)
        : new THREE.PlaneGeometry(objW, objH);

      // Для ShapeGeometry нужно настроить UV-маппинг
      if (shape) {
        _setShapeUV(geoFront, objW, objH);
      }

      const matDoubleSide = new THREE.MeshLambertMaterial({
        map: tex,
        transparent: true,
        alphaTest: 0.05,
        side: THREE.DoubleSide,
      });

      // Лицевая плоскость
      const front = new THREE.Mesh(geoFront, matDoubleSide);
      front.position.z = depth / 2;
      group.add(front);

      // Задняя — та же геометрия (DoubleSide покрывает обе стороны)
      const geoBack = geoFront.clone();
      const back = new THREE.Mesh(geoBack, matDoubleSide);
      back.position.z = -depth / 2;
      group.add(back);

      // Боковины — тонкие полосы по контуру формы
      if (shape && depth > 0.001) {
        _addShapeSides(group, shape, objW, objH, depth, _sampleEdgeColor(tex));
      }
    }

    _applyTransform(group, obj);
    if (state.scene) state.scene.add(group);
    obj._mesh = group;
    return group;
  }

  /* ---- построить THREE.Shape по альфа-маске изображения ---- */
  async function _buildAlphaShape(img, objW, objH) {
    try {
      // Рисуем изображение на временный canvas для чтения пикселей
      const c = document.createElement('canvas');
      // Уменьшаем разрешение для производительности (макс 256px)
      const scale = Math.min(1, 256 / Math.max(img.width, img.height));
      const cw = Math.max(4, Math.round(img.width * scale));
      const ch = Math.max(4, Math.round(img.height * scale));
      c.width = cw; c.height = ch;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, cw, ch);
      const data = ctx.getImageData(0, 0, cw, ch).data;

      // Порог прозрачности — пиксель считается "заполненным" если alpha > 10
      const ALPHA_THRESH = 10;

      // Marchings squares — обход контура по сетке
      // Генерируем бинарную карту
      const grid = new Uint8Array(cw * ch);
      for (let i = 0; i < cw * ch; i++) {
        grid[i] = data[i * 4 + 3] > ALPHA_THRESH ? 1 : 0;
      }

      // Найдём стартовую точку на контуре (первый непрозрачный пиксель)
      let startX = -1, startY = -1;
      outer:
      for (let y = 0; y < ch; y++) {
        for (let x = 0; x < cw; x++) {
          if (grid[y * cw + x] === 1) {
            startX = x; startY = y;
            break outer;
          }
        }
      }

      if (startX < 0) return null; // полностью прозрачное изображение

      // Простой обход контура: собираем точки по внешней границе
      const points = _traceContour(grid, cw, ch, startX, startY);
      if (!points || points.length < 3) return null;

      // Упрощаем контур (Ramer–Douglas–Peucker)
      const simplified = _rdpSimplify(points, 1.5);
      if (simplified.length < 3) return null;

      // Переводим пиксельные координаты в нормализованные Three.js координаты
      // Пиксель (0,0) = левый верх → Three.js (-objW/2, +objH/2)
      const shape = new THREE.Shape();
      const firstPt = _pixelToThree(simplified[0], cw, ch, objW, objH);
      shape.moveTo(firstPt.x, firstPt.y);
      for (let i = 1; i < simplified.length; i++) {
        const pt = _pixelToThree(simplified[i], cw, ch, objW, objH);
        shape.lineTo(pt.x, pt.y);
      }
      shape.closePath();

      return shape;
    } catch (e) {
      console.warn('Alpha shape build failed:', e);
      return null;
    }
  }

  /* ---- обход контура по битовой карте ---- */
  function _traceContour(grid, w, h, sx, sy) {
    const points = [];
    // 8 направлений для обхода: право, право-низ, низ, лево-низ, лево, лево-верх, верх, право-верх
    const dx = [1, 1, 0, -1, -1, -1, 0, 1];
    const dy = [0, 1, 1, 1, 0, -1, -1, -1];

    let x = sx, y = sy;
    let dir = 0; // начальное направление — вправо

    const visited = new Set();
    const maxSteps = w * h * 2;
    let steps = 0;

    do {
      const key = `${x},${y}`;
      if (visited.has(key) && x === sx && y === sy && points.length > 4) break;
      visited.add(key);
      points.push({ x, y });

      // Ищем следующий пиксель контура
      let found = false;
      // Начинаем поиск с направления "назад" + 45° (правило правой руки)
      const startDir = (dir + 6) % 8;
      for (let i = 0; i < 8; i++) {
        const d = (startDir + i) % 8;
        const nx = x + dx[d];
        const ny = y + dy[d];
        if (nx >= 0 && nx < w && ny >= 0 && ny < h && grid[ny * w + nx] === 1) {
          x = nx; y = ny; dir = d;
          found = true;
          break;
        }
      }
      if (!found) break;
      steps++;
    } while (steps < maxSteps);

    return points;
  }

  /* ---- алгоритм упрощения Ramer–Douglas–Peucker ---- */
  function _rdpSimplify(points, epsilon) {
    if (points.length <= 2) return points;
    let maxDist = 0, maxIdx = 0;
    const first = points[0], last = points[points.length - 1];
    for (let i = 1; i < points.length - 1; i++) {
      const d = _pointLineDistance(points[i], first, last);
      if (d > maxDist) { maxDist = d; maxIdx = i; }
    }
    if (maxDist > epsilon) {
      const left = _rdpSimplify(points.slice(0, maxIdx + 1), epsilon);
      const right = _rdpSimplify(points.slice(maxIdx), epsilon);
      return [...left.slice(0, -1), ...right];
    }
    return [first, last];
  }

  function _pointLineDistance(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    if (dx === 0 && dy === 0) return Math.hypot(p.x - a.x, p.y - a.y);
    const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy);
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  /* ---- перевод пиксельных координат в Three.js ---- */
  function _pixelToThree(pt, imgW, imgH, objW, objH) {
    return {
      x: (pt.x / imgW - 0.5) * objW,
      y: -(pt.y / imgH - 0.5) * objH,
    };
  }

  /* ---- настройка UV для ShapeGeometry ---- */
  function _setShapeUV(geo, objW, objH) {
    const pos = geo.attributes.position;
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      uvs[i * 2]     = pos.getX(i) / objW + 0.5;
      uvs[i * 2 + 1] = pos.getY(i) / objH + 0.5;
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }

  /* ---- добавить боковины по контуру Shape ---- */
  function _addShapeSides(group, shape, objW, objH, depth, color) {
    const mat = new THREE.MeshLambertMaterial({ color, transparent: true });
    const pts = shape.getPoints(0); // точки контура
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      const segLen = Math.hypot(b.x - a.x, b.y - a.y);
      if (segLen < 0.001) continue;

      const geo = new THREE.PlaneGeometry(segLen, depth);
      const seg = new THREE.Mesh(geo, mat);

      // Позиция по центру отрезка
      seg.position.x = (a.x + b.x) / 2;
      seg.position.y = (a.y + b.y) / 2;
      seg.position.z = 0;

      // Поворот вдоль ребра
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      seg.rotation.z = angle;
      // Перпендикулярно плоскости
      seg.rotation.x = Math.PI / 2;

      group.add(seg);
    }
  }

  /* ---- взять средний цвет краёв текстуры ---- */
  function _sampleEdgeColor(tex) {
    try {
      const img = tex.image;
      const c = document.createElement('canvas');
      c.width = img.width; c.height = img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      const ctx = c.getContext('2d');
      const sample = (x, y) => {
        const d = ctx.getImageData(x, y, 1, 1).data;
        return [d[0], d[1], d[2]];
      };
      // Сэмплируем точки по периметру
      const points = [
        sample(0, 0), sample(img.width-1, 0),
        sample(0, img.height-1), sample(img.width-1, img.height-1),
        sample(Math.floor(img.width/2), 0),
        sample(0, Math.floor(img.height/2)),
        sample(img.width-1, Math.floor(img.height/2)),
        sample(Math.floor(img.width/2), img.height-1),
      ];
      const avg = points.reduce((a, b) => [a[0]+b[0], a[1]+b[1], a[2]+b[2]], [0,0,0]);
      return new THREE.Color(avg[0]/points.length/255, avg[1]/points.length/255, avg[2]/points.length/255);
    } catch {
      return new THREE.Color(0x888888);
    }
  }

  /* ---- применить трансформации ---- */
  function _applyTransform(mesh, obj) {
    const { state: s } = App;
    const vw = s.videoWidth || 1280;
    const vh = s.videoHeight || 720;

    mesh.position.x = (obj.x / vw - 0.5) * 2 * (vw / vh);
    mesh.position.y = -(obj.y / vh - 0.5) * 2;
    mesh.position.z = 0;

    mesh.scale.setScalar(obj.scale);

    mesh.rotation.x = THREE.MathUtils.degToRad(obj.rotX);
    mesh.rotation.y = THREE.MathUtils.degToRad(obj.rotY);
    mesh.rotation.z = THREE.MathUtils.degToRad(obj.rotZ);
  }

  function updateTransform(obj) {
    if (!obj._mesh) return;
    _applyTransform(obj._mesh, obj);
  }

  function updateOpacity(obj, opacity) {
    if (!obj._mesh) return;
    obj._mesh.traverse(child => {
      if (child.isMesh) {
        const mats = Array.isArray(child.material) ? child.material : [child.material];
        mats.forEach(m => { m.opacity = opacity; });
      }
    });
  }

  function updateVisibility(obj) {
    if (!obj._mesh) return;
    obj._mesh.visible = obj.visible;
  }

  function animateTick(obj, dt) {
    if (!obj._mesh) return;

    const t = App.state.currentTime;
    let opacity = obj.opacity;

    if (t < obj.startTime || t > obj.endTime) {
      obj._mesh.visible = false;
      return;
    }
    obj._mesh.visible = obj.visible;

    if (obj.fadeInEnd > obj.fadeInStart && t >= obj.fadeInStart && t <= obj.fadeInEnd) {
      const p = (t - obj.fadeInStart) / (obj.fadeInEnd - obj.fadeInStart);
      opacity *= Math.min(1, p);
    } else if (t < obj.fadeInEnd) {
      opacity = 0;
    }

    if (obj.fadeOutEnd > obj.fadeOutStart && t >= obj.fadeOutStart && t <= obj.fadeOutEnd) {
      const p = (t - obj.fadeOutStart) / (obj.fadeOutEnd - obj.fadeOutStart);
      opacity *= Math.max(0, 1 - p);
    } else if (t > obj.fadeOutStart && obj.fadeOutEnd > obj.fadeOutStart) {
      opacity = 0;
    }

    updateOpacity(obj, Math.max(0, Math.min(1, opacity)));

    if (obj.autoRotX) obj._mesh.rotation.x += THREE.MathUtils.degToRad(obj.rotSpeedX * obj.rotDirX * dt);
    if (obj.autoRotY) obj._mesh.rotation.y += THREE.MathUtils.degToRad(obj.rotSpeedY * obj.rotDirY * dt);
    if (obj.autoRotZ) obj._mesh.rotation.z += THREE.MathUtils.degToRad(obj.rotSpeedZ * obj.rotDirZ * dt);
  }

  async function rebuild(obj) {
    await buildMesh(obj);
  }

  return { buildMesh, updateTransform, updateOpacity, updateVisibility, animateTick, rebuild };
})();
