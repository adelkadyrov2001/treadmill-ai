/**
 * Canvas-график пульса в реальном времени с подсвеченным коридором жиросжигания (Зона 2 / FatMax).
 */

export function drawHeartRateChart(canvas, timeline, zones) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(260, Math.round(rect.width || 320));
  const height = Math.max(120, Math.round(rect.height || 140));

  if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
    canvas.width = width * dpr;
    canvas.height = height * dpr;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, width, height);

  const padL = 36;
  const padR = 10;
  const padT = 10;
  const padB = 20;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const validPoints = (timeline || []).filter((p) => p.hr > 0);
  const hrs = validPoints.map((p) => p.hr);
  const minY = Math.min(zones.zoneMin - 18, ...(hrs.length ? hrs : [90])) - 4;
  const maxY = Math.max(zones.zoneMax + 15, ...(hrs.length ? hrs : [165])) + 4;
  const rangeY = Math.max(30, maxY - minY);

  const toY = (hr) => padT + plotH - ((hr - minY) / rangeY) * plotH;

  // Коридор целевой зоны жиросжигания
  const yTop = toY(zones.zoneMax);
  const yBot = toY(zones.zoneMin);
  ctx.fillStyle = 'rgba(34, 197, 94, 0.16)';
  ctx.fillRect(padL, yTop, plotW, Math.max(2, yBot - yTop));

  // Границы коридора
  ctx.strokeStyle = 'rgba(34, 197, 94, 0.55)';
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 4]);
  [zones.zoneMax, zones.zoneMin].forEach((val) => {
    const y = toY(val);
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
  });
  ctx.setLineDash([]);

  // Подписи оси Y
  ctx.fillStyle = '#94a3b8';
  ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(zones.zoneMax), padL - 6, yTop);
  ctx.fillText(String(zones.zoneMin), padL - 6, yBot);

  if (validPoints.length < 2) {
    ctx.fillStyle = '#64748b';
    ctx.textAlign = 'center';
    ctx.fillText('График появится после первых секунд пульса', padL + plotW / 2, padT + plotH / 2);
    ctx.restore();
    return;
  }

  const maxSec = Math.max(60, validPoints[validPoints.length - 1].sec);
  const toX = (sec) => padL + (sec / maxSec) * plotW;

  // Линия пульса
  ctx.beginPath();
  validPoints.forEach((pt, idx) => {
    const x = toX(pt.sec);
    const y = toY(pt.hr);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2.4;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Текущая точка
  const last = validPoints[validPoints.length - 1];
  const lx = toX(last.sec);
  const ly = toY(last.hr);
  ctx.beginPath();
  ctx.arc(lx, ly, 4.5, 0, Math.PI * 2);
  ctx.fillStyle = last.hr >= zones.zoneMin && last.hr <= zones.zoneMax ? '#22c55e' : '#f59e0b';
  ctx.fill();

  // Метки времени внизу
  ctx.fillStyle = '#64748b';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText('0:00', padL, height - 2);
  ctx.textAlign = 'right';
  ctx.fillText(`${Math.floor(maxSec / 60)} мин`, padL + plotW, height - 2);

  ctx.restore();
}
