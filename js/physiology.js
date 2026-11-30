/**
 * Физиологические расчёты и фильтрация пульса:
 * - Целевая зона жиросжигания FatMax (Зона 2: 60–70% резерва ЧСС по Танака/Карвонену)
 * - Метаболическая модель ходьбы по дорожке ACSM Walking Equation
 * - Фильтрация артефактов оптического датчика Mi Band 10 (медиана + EMA)
 */

/**
 * Расчёт границ пульсовых зон по Танака + Карвонену.
 */
export function computeHeartRateZones(profile) {
  const age = clampNumber(Number(profile.age) || 35, 14, 90);
  const restingHr = clampNumber(Number(profile.restingHr) || 62, 38, 110);
  const hrMax = Math.round(208 - 0.7 * age);
  const hrr = Math.max(30, hrMax - restingHr);

  const calcZoneMin = Math.round(restingHr + 0.6 * hrr);
  const calcZoneMax = Math.round(restingHr + 0.7 * hrr);

  const zoneMin = profile.manualZoneOverride
    ? clampNumber(Number(profile.zoneMin) || calcZoneMin, 80, hrMax - 15)
    : calcZoneMin;
  const zoneMax = profile.manualZoneOverride
    ? clampNumber(Number(profile.zoneMax) || calcZoneMax, zoneMin + 6, hrMax - 5)
    : calcZoneMax;

  const warmMin = profile.manualZoneOverride
    ? Math.max(75, zoneMin - 10)
    : Math.round(restingHr + 0.5 * hrr);
  const highLimit = profile.manualZoneOverride
    ? Math.min(hrMax - 5, zoneMax + 11)
    : Math.round(restingHr + 0.8 * hrr);

  return {
    hrMax,
    hrr,
    zoneMin,
    zoneMax,
    targetMid: Math.round((zoneMin + zoneMax) / 2),
    warmMin,
    highLimit,
  };
}

/**
 * Уравнение ACSM для ходьбы на беговой дорожке (с учётом наклона).
 * Скорость в км/ч, наклон в %, масса тела в кг.
 */
export function computeTreadmillMetrics(speedKmh, inclinePct, weightKg) {
  const v = Math.max(0.5, Number(speedKmh) || 0);
  const g = Math.max(0, Number(inclinePct) || 0);
  const m = clampNumber(Number(weightKg) || 85, 35, 220);

  const speedMetersPerMin = v * (1000 / 60); // 16.667 * v
  const vo2 = 3.5 + 0.1 * speedMetersPerMin + 1.8 * speedMetersPerMin * (g / 100);
  const kcalPerMin = (vo2 * m) / 200;
  const kcalPerHour = kcalPerMin * 60;
  // ~4-6 уд/мин прироста на 1% наклона при ходьбе; точная метаболическая добавка на 1% наклона:
  const vo2Per1PctIncline = 1.8 * speedMetersPerMin * 0.01;

  return {
    speedMetersPerMin,
    vo2,
    kcalPerMin,
    kcalPerHour,
    vo2Per1PctIncline,
  };
}

/**
 * Оценка доли жирового окисления в зависимости от текущей зоны пульса.
 * В Зоне 2 (FatMax) вклад жиров максимальный (~60–65% от общих энергозатрат),
 * при уходе в высокий пульс доля жиров падает в пользу гликогена.
 */
export function estimateFatShareByHr(hr, zones) {
  if (!hr || hr <= 0) return 0.5;
  if (hr < zones.warmMin) return 0.55;
  if (hr <= zones.zoneMax) return 0.62;
  if (hr <= zones.highLimit) return 0.42;
  return 0.22;
}

/**
 * Определение статуса текущей зоны пульса.
 */
export function classifyHrZone(hr, zones) {
  if (!hr || hr <= 0) {
    return { code: 'none', label: 'Нет сигнала', color: 'muted' };
  }
  if (hr < zones.warmMin) {
    return { code: 'warmup', label: 'Ниже разминки', color: 'info' };
  }
  if (hr < zones.zoneMin) {
    return { code: 'below', label: 'Ниже зоны жиросжигания', color: 'info' };
  }
  if (hr <= zones.zoneMax) {
    return { code: 'fatmax', label: 'Зона жиросжигания (FatMax)', color: 'success' };
  }
  if (hr <= zones.highLimit) {
    return { code: 'above', label: 'Выше зоны (кардио/гликоген)', color: 'warning' };
  }
  return { code: 'peak', label: 'Перегрузка — сбавьте уклон!', color: 'danger' };
}

/**
 * Подавление шума оптического датчика Mi Band 10 (резкие выбросы + сглаживание).
 */
export class HeartRateFilter {
  constructor() {
    this.reset();
  }

  reset() {
    this.rawWindow = []; // до 5 последних валидных значений
    this.emaHr = null;
    this.lastAcceptedHr = null;
    this.lastTimestamp = 0;
    this.samples1s = []; // { ts, hr } за последние 5 минут
  }

  push(rawHr, nowMs = Date.now()) {
    const hr = Math.round(Number(rawHr));
    if (!Number.isFinite(hr) || hr < 35 || hr > 225) {
      return null;
    }

    // Отсекаем артефакты запястья (> 25 уд/мин за <= 2 сек)
    if (this.lastAcceptedHr !== null && nowMs - this.lastTimestamp <= 2500) {
      const jump = Math.abs(hr - this.lastAcceptedHr);
      if (jump > 25) {
        // Постепенно подтягиваем базу только если скачок повторится подряд
        this.lastTimestamp = nowMs;
        return Math.round(this.emaHr ?? this.lastAcceptedHr);
      }
    }

    this.lastAcceptedHr = hr;
    this.lastTimestamp = nowMs;

    this.rawWindow.push(hr);
    if (this.rawWindow.length > 5) {
      this.rawWindow.shift();
    }

    const median = computeMedian(this.rawWindow);
    if (this.emaHr === null) {
      this.emaHr = median;
    } else {
      const alpha = 0.35;
      this.emaHr = alpha * median + (1 - alpha) * this.emaHr;
    }

    const smoothed = Math.round(this.emaHr);
    this.samples1s.push({ ts: nowMs, hr: smoothed });

    // Храним окно последних 6 минут для расчёта трендов и кардиодрейфа
    const cutoff = nowMs - 360000;
    while (this.samples1s.length > 0 && this.samples1s[0].ts < cutoff) {
      this.samples1s.shift();
    }

    return smoothed;
  }

  getStats(nowMs = Date.now()) {
    if (this.samples1s.length === 0) {
      return {
        current: 0,
        avg15s: 0,
        avg60s: 0,
        avg3m: 0,
        slope30s: 0,
      };
    }

    const current = this.samples1s[this.samples1s.length - 1].hr;
    const avg15s = avgInWindow(this.samples1s, nowMs - 15000, nowMs);
    const avg60s = avgInWindow(this.samples1s, nowMs - 60000, nowMs);
    const avg3m = avgInWindow(this.samples1s, nowMs - 180000, nowMs);

    // Тренд пульса за последние 30 секунд (разница средних: последние 10с - [35с..25с назад])
    const recent10 = avgInWindow(this.samples1s, nowMs - 10000, nowMs);
    const prev10 = avgInWindow(this.samples1s, nowMs - 35000, nowMs - 20000);
    const slope30s = prev10 > 0 ? Math.round((recent10 - prev10) * 10) / 10 : 0;

    return { current, avg15s, avg60s, avg3m, slope30s };
  }
}

function avgInWindow(samples, fromMs, toMs) {
  let sum = 0;
  let count = 0;
  for (let i = samples.length - 1; i >= 0; i -= 1) {
    const item = samples[i];
    if (item.ts < fromMs) break;
    if (item.ts <= toMs) {
      sum += item.hr;
      count += 1;
    }
  }
  return count > 0 ? Math.round(sum / count) : 0;
}

function computeMedian(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}
