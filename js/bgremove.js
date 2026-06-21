/* ============================================================
   BGREMOVE.JS  —  удаление фона (без сторонних ML-библиотек)
   Реализует 4 режима: цветовой ключ, светлый/тёмный фон, alpha-edge
   ============================================================ */
window.BgRemove = (function () {

  let _keyColor = { r: 255, g: 255, b: 255 }; // ключевой цвет (для color-key)
  let _threshold = 30;
  let _method = 'color';
  let _sourceCanvas = null;
  let _resultCanvas = null;
  let _pendingResolve = null;
  let _targetObj = null;

  const modal = document.getElementById('bgr-modal');
  const srcCanvas = document.getElementById('bgr-source');
  const resCanvas = document.getElementById('bgr-result');
  const thresholdInput = document.getElementById('bgr-threshold');
  const thresholdVal = document.getElementById('bgr-threshold-val');
  const methodSel = document.getElementById('bgr-method');

  /* --- открыть модал для объекта --- */
  function open(obj) {
    return new Promise((resolve) => {
      _pendingResolve = resolve;
      _targetObj = obj;

      const img = new Image();
      img.onload = () => {
        srcCanvas.width = img.width;
        srcCanvas.height = img.height;
        resCanvas.width = img.width;
        resCanvas.height = img.height;

        srcCanvas.getContext('2d').drawImage(img, 0, 0);
        _preview();
      };
      img.src = obj.imageURL;

      modal.classList.add('open');
    });
  }

  /* --- удалить фон с дефолтными параметрами (быстро, без UI) --- */
  function removeAuto(imageURL, threshold = 30, method = 'edge') {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        _process(ctx, img.width, img.height, method, threshold, { r: 255, g: 255, b: 255 });
        resolve(c.toDataURL('image/png'));
      };
      img.src = imageURL;
    });
  }

  /* --- превью --- */
  function _preview() {
    const w = srcCanvas.width, h = srcCanvas.height;
    const rctx = resCanvas.getContext('2d');

    // Рисуем шахматный фон (чтобы прозрачность была видна)
    rctx.clearRect(0, 0, w, h);
    const TILE = 16;
    for (let ty = 0; ty < h; ty += TILE) {
      for (let tx = 0; tx < w; tx += TILE) {
        rctx.fillStyle = ((Math.floor(tx / TILE) + Math.floor(ty / TILE)) % 2 === 0) ? '#555' : '#333';
        rctx.fillRect(tx, ty, TILE, TILE);
      }
    }

    // Копируем исходное изображение на временный canvas
    const tmpCanvas = document.createElement('canvas');
    tmpCanvas.width = w; tmpCanvas.height = h;
    const tmpCtx = tmpCanvas.getContext('2d');
    tmpCtx.drawImage(srcCanvas, 0, 0);

    // Применяем удаление фона на временном canvas
    _process(tmpCtx, w, h, _method, _threshold, _keyColor);

    // Рисуем результат поверх шахматного фона
    rctx.drawImage(tmpCanvas, 0, 0);

    // Сохраняем временный canvas как текущий результат для экспорта
    resCanvas._processedCanvas = tmpCanvas;
  }

  /* --- основная обработка --- */
  function _process(ctx, w, h, method, threshold, keyColor) {
    const imageData = ctx.getImageData(0, 0, w, h);
    const data = imageData.data;
    const t = threshold;

    for (let i = 0; i < data.length; i += 4) {
      const r = data[i], g = data[i+1], b = data[i+2];
      let remove = false;

      if (method === 'color') {
        const dr = Math.abs(r - keyColor.r);
        const dg = Math.abs(g - keyColor.g);
        const db = Math.abs(b - keyColor.b);
        remove = (dr + dg + db) / 3 < t;
      } else if (method === 'bright') {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        remove = lum > (255 - t * 2);
      } else if (method === 'dark') {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        remove = lum < (t * 2);
      } else if (method === 'edge') {
        // уже прозрачные пиксели оставить прозрачными, остальные по яркости краёв
        if (data[i+3] < 128) remove = true;
        else {
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          remove = lum > (255 - t);
        }
      }

      if (remove) data[i+3] = 0;
    }

    // мягкий феатеринг: размыть края альфа-канала
    _featherAlpha(data, w, h, 2);
    ctx.putImageData(imageData, 0, 0);
  }

  /* --- простой feather (размытие альфа-маски 1px) --- */
  function _featherAlpha(data, w, h, radius) {
    // легкий pass — только сглаживаем резкие края
    const alpha = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) alpha[i] = data[i * 4 + 3];

    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const idx = y * w + x;
        if (alpha[idx] > 0 && alpha[idx] < 255) {
          // уже граничный пиксель — оставить как есть
        } else if (alpha[idx] === 255) {
          // проверить соседей
          const neighbors = [
            alpha[(y-1)*w+x], alpha[(y+1)*w+x],
            alpha[y*w+(x-1)], alpha[y*w+(x+1)],
          ];
          const hasTransparent = neighbors.some(a => a === 0);
          if (hasTransparent) data[idx * 4 + 3] = 180; // мягкий край
        }
      }
    }
  }

  /* --- события модала --- */
  srcCanvas.addEventListener('click', (e) => {
    const rect = srcCanvas.getBoundingClientRect();
    const sx = (e.clientX - rect.left) * srcCanvas.width / rect.width;
    const sy = (e.clientY - rect.top) * srcCanvas.height / rect.height;
    const ctx = srcCanvas.getContext('2d');
    const px = ctx.getImageData(Math.floor(sx), Math.floor(sy), 1, 1).data;
    _keyColor = { r: px[0], g: px[1], b: px[2] };
    _preview();
  });

  thresholdInput.addEventListener('input', () => {
    _threshold = parseInt(thresholdInput.value);
    thresholdVal.textContent = _threshold;
    _preview();
  });

  methodSel.addEventListener('change', () => {
    _method = methodSel.value;
    _preview();
  });

  document.getElementById('bgr-preview-btn').addEventListener('click', _preview);

  document.getElementById('bgr-apply-btn').addEventListener('click', () => {
    if (!_pendingResolve) return;
    // Используем processedCanvas (без шахматного фона) для финального результата
    const exportCanvas = resCanvas._processedCanvas || resCanvas;
    const dataURL = exportCanvas.toDataURL('image/png');
    _pendingResolve(dataURL);
    _pendingResolve = null;
    modal.classList.remove('open');
  });

  document.getElementById('bgr-cancel-btn').addEventListener('click', () => {
    if (_pendingResolve) _pendingResolve(null);
    _pendingResolve = null;
    modal.classList.remove('open');
  });

  return { open, removeAuto };
})();
