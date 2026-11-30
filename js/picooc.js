/**
 * Обработка скриншотов и математика состава тела умных весов PICOOC.
 * Сжимает скриншот iPhone на Canvas до лёгкого JPEG (~150-220 КБ) перед отправкой в Gemini Vision.
 */

/**
 * Сжатие выбранного файла изображения в base64 JPEG (без префикса data:...).
 */
export function compressImageToBase64(file, maxSide = 1280, quality = 0.84) {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error('Файл изображения не выбран'));
      return;
    }

    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Не удалось прочитать файл скриншота'));
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => reject(new Error('Формат изображения не поддерживается браузером (сделайте обычный скриншот PNG/JPG)'));
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxSide || h > maxSide) {
            const ratio = Math.min(maxSide / w, maxSide / h);
            w = Math.max(1, Math.round(w * ratio));
            h = Math.max(1, Math.round(h * ratio));
          }

          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);

          const jpegDataUrl = canvas.toDataURL('image/jpeg', quality);
          const commaIdx = jpegDataUrl.indexOf(',');
          const base64Data = commaIdx >= 0 ? jpegDataUrl.slice(commaIdx + 1) : jpegDataUrl;

          resolve({
            base64Data,
            mimeType: 'image/jpeg',
            previewUrl: jpegDataUrl,
            width: w,
            height: h,
          });
        } catch (err) {
          reject(err);
        }
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Расчёт жировой массы (кг), сухой/безжировой массы (LBM, кг) и дельты между двумя замерами PICOOC.
 */
export function computeBodyCompBreakdown(current, previous = null) {
  if (!current || !current.weightKg) return null;

  const weight = Number(current.weightKg);
  const fatPct = current.bodyFatPct != null ? Number(current.bodyFatPct) : null;
  const fatMassKg = fatPct != null ? round1((weight * fatPct) / 100) : null;
  const leanMassKg = fatMassKg != null ? round1(weight - fatMassKg) : null;

  let deltaWeight = null;
  let deltaFatKg = null;
  let deltaLeanKg = null;

  if (previous && previous.weightKg) {
    const prevW = Number(previous.weightKg);
    deltaWeight = round1(weight - prevW);
    if (fatMassKg != null && previous.bodyFatPct != null) {
      const prevFatKg = (prevW * Number(previous.bodyFatPct)) / 100;
      const prevLeanKg = prevW - prevFatKg;
      deltaFatKg = round1(fatMassKg - prevFatKg);
      deltaLeanKg = round1(leanMassKg - prevLeanKg);
    }
  }

  return {
    weight,
    fatPct,
    fatMassKg,
    leanMassKg,
    deltaWeight,
    deltaFatKg,
    deltaLeanKg,
  };
}

/**
 * Отрисовка компактного графика веса PICOOC на Canvas.
 */
export function drawWeightChart(canvas, records) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(260, Math.round(rect.width || 320));
  const height = Math.max(115, Math.round(rect.height || 125));

  if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
    canvas.width = width * dpr;
    canvas.height = height * dpr;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const ordered = [...(records || [])]
    .filter((r) => Number(r.weightKg) > 0)
    .sort((a, b) => String(a.measuredDate || '').localeCompare(String(b.measuredDate || '')))
    .slice(-12);

  if (ordered.length < 2) {
    ctx.fillStyle = '#8b9bb4';
    ctx.font = '12px -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('Добавьте минимум 2 замера для линии тренда', width / 2, height / 2);
    ctx.restore();
    return;
  }

  const padL = 38;
  const padR = 14;
  const padT = 14;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const weights = ordered.map((r) => Number(r.weightKg));
  const minW = Math.min(...weights) - 1.2;
  const maxW = Math.max(...weights) + 1.2;
  const spanW = Math.max(2, maxW - minW);

  const toX = (i) => padL + (i / (ordered.length - 1)) * plotW;
  const toY = (w) => padT + plotH - ((w - minW) / spanW) * plotH;

  // Опорные линии
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 1;
  [minW + 0.6, (minW + maxW) / 2, maxW - 0.6].forEach((val) => {
    const y = toY(val);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
  });

  ctx.fillStyle = '#8b9bb4';
  ctx.font = '11px -apple-system, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(`${(maxW - 0.6).toFixed(0)}`, padL - 6, toY(maxW - 0.6));
  ctx.fillText(`${(minW + 0.6).toFixed(0)}`, padL - 6, toY(minW + 0.6));

  // Линия веса
  ctx.beginPath();
  ordered.forEach((r, idx) => {
    const x = toX(idx);
    const y = toY(Number(r.weightKg));
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#10b981';
  ctx.lineWidth = 2.4;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Точки и подписи крайних дат
  ordered.forEach((r, idx) => {
    const x = toX(idx);
    const y = toY(Number(r.weightKg));
    ctx.beginPath();
    ctx.arc(x, y, 3.8, 0, Math.PI * 2);
    ctx.fillStyle = idx === ordered.length - 1 ? '#38bdf8' : '#10b981';
    ctx.fill();
  });

  ctx.fillStyle = '#8b9bb4';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(shortDate(ordered[0].measuredDate), padL, height - 2);
  ctx.textAlign = 'right';
  ctx.fillText(shortDate(ordered[ordered.length - 1].measuredDate), padL + plotW, height - 2);

  ctx.restore();
}

function shortDate(iso) {
  if (!iso) return '';
  const parts = String(iso).split('-');
  return parts.length === 3 ? `${parts[2]}.${parts[1]}` : String(iso);
}

function round1(n) {
  return Math.round(n * 10) / 10;
}
