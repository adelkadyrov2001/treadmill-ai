/**
 * Безопасное хранилище настроек, программ тренировок и истории в localStorage.
 * Все операции обёрнуты в try/catch для устойчивости в приватных режимах iOS WebKit / Bluefy.
 */

const STORAGE_KEYS = {
  PROFILE: 'fatburn_coach_profile_v1',
  API_CONFIG: 'fatburn_coach_api_v1',
  PROGRAMS: 'fatburn_coach_programs_v1',
  HISTORY: 'fatburn_coach_history_v1',
  LAST_DEVICE: 'fatburn_coach_last_ble_v1',
};

export const DEFAULT_PROFILE = {
  age: 35,
  weightKg: 85,
  restingHr: 62,
  manualZoneOverride: false,
  zoneMin: 135,
  zoneMax: 147,
  inclineStep: 1.0,
  inclineMin: 0.0,
  inclineMax: 15.0,
  speedStep: 0.1,
  speedMin: 1.0,
  speedMax: 14.0,
  voiceEnabled: true,
  beepEnabled: true,
  voiceRate: 1.0,
  keepScreenAwake: true,
  freeStartIncline: 4.0,
  freeStartSpeed: 4.0,
};

export const DEFAULT_API_CONFIG = {
  apiKey: '',
  primaryModel: 'gemini-4-hydrogen',
  fallbackModel: 'gemini-3.5-flash-lite',
  periodicIntervalSec: 240,
  coachStyle: 'balanced', // 'calm' | 'balanced' | 'energetic'
  migratedToV12: true,
};

export const DEFAULT_PROGRAMS = [
  {
    id: 'preset_interval_impulse',
    name: 'Дорожка Impulse: Интервалы 2% / 10%',
    description: 'Разминка, 4 круга чередования подъёма 10% и отдыха 2% на скорости 4.0 км/ч, заминка.',
    isBuiltin: true,
    steps: [
      { label: 'Разминка', durationMin: 3, incline: 2.0, speed: 4.0 },
      { label: 'Подъём (круг 1)', durationMin: 3, incline: 10.0, speed: 4.0 },
      { label: 'Спуск (круг 1)', durationMin: 3, incline: 2.0, speed: 4.0 },
      { label: 'Подъём (круг 2)', durationMin: 3, incline: 10.0, speed: 4.0 },
      { label: 'Спуск (круг 2)', durationMin: 3, incline: 2.0, speed: 4.0 },
      { label: 'Подъём (круг 3)', durationMin: 3, incline: 10.0, speed: 4.0 },
      { label: 'Спуск (круг 3)', durationMin: 3, incline: 2.0, speed: 4.0 },
      { label: 'Подъём (круг 4)', durationMin: 3, incline: 10.0, speed: 4.0 },
      { label: 'Заминка', durationMin: 4, incline: 1.0, speed: 3.5 },
    ],
  },
  {
    id: 'preset_steady_fatmax',
    name: 'Ровное жиросжигание (40 мин)',
    description: 'Плавный выход в уклон 8% на скорости 4.2 км/ч с удержанием Зоны 2.',
    isBuiltin: true,
    steps: [
      { label: 'Разминка', durationMin: 5, incline: 2.0, speed: 3.8 },
      { label: 'Плавный набор', durationMin: 5, incline: 5.0, speed: 4.0 },
      { label: 'Основная FatMax', durationMin: 25, incline: 8.0, speed: 4.2 },
      { label: 'Заминка', durationMin: 5, incline: 1.0, speed: 3.4 },
    ],
  },
  {
    id: 'preset_hill_ladder',
    name: 'Лестница в гору (35 мин)',
    description: 'Ступенчатый подъём наклона 3% → 6% → 9% → 12% без перехода на бег.',
    isBuiltin: true,
    steps: [
      { label: 'Старт', durationMin: 5, incline: 3.0, speed: 4.0 },
      { label: 'Ступень 1', durationMin: 8, incline: 6.0, speed: 4.0 },
      { label: 'Ступень 2', durationMin: 10, incline: 9.0, speed: 4.0 },
      { label: 'Пик уклона', durationMin: 7, incline: 12.0, speed: 3.8 },
      { label: 'Заминка', durationMin: 5, incline: 1.0, speed: 3.3 },
    ],
  },
];

function safeGet(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return structuredCloneCompat(fallback);
    const parsed = JSON.parse(raw);
    return parsed;
  } catch (err) {
    console.warn(`[Storage] Ошибка чтения ${key}:`, err);
    return structuredCloneCompat(fallback);
  }
}

function safeSet(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.warn(`[Storage] Ошибка записи ${key}:`, err);
    return false;
  }
}

function structuredCloneCompat(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function loadProfile() {
  const saved = safeGet(STORAGE_KEYS.PROFILE, DEFAULT_PROFILE);
  return { ...DEFAULT_PROFILE, ...saved };
}

export function saveProfile(profile) {
  return safeSet(STORAGE_KEYS.PROFILE, { ...DEFAULT_PROFILE, ...profile });
}

export function loadApiConfig() {
  const saved = safeGet(STORAGE_KEYS.API_CONFIG, DEFAULT_API_CONFIG);
  const merged = { ...DEFAULT_API_CONFIG, ...saved };
  if (!saved.migratedToV12) {
    merged.primaryModel = 'gemini-4-hydrogen';
    merged.migratedToV12 = true;
    safeSet(STORAGE_KEYS.API_CONFIG, merged);
  }
  return merged;
}

export function saveApiConfig(config) {
  return safeSet(STORAGE_KEYS.API_CONFIG, { ...DEFAULT_API_CONFIG, ...config });
}

export function loadPrograms() {
  const saved = safeGet(STORAGE_KEYS.PROGRAMS, null);
  if (!Array.isArray(saved) || saved.length === 0) {
    return structuredCloneCompat(DEFAULT_PROGRAMS);
  }
  return saved;
}

export function savePrograms(programs) {
  return safeSet(STORAGE_KEYS.PROGRAMS, programs);
}

export function loadHistory() {
  const saved = safeGet(STORAGE_KEYS.HISTORY, []);
  return Array.isArray(saved) ? saved : [];
}

export function appendHistoryRecord(record) {
  const history = loadHistory();
  const next = [record, ...history].slice(0, 50);
  safeSet(STORAGE_KEYS.HISTORY, next);
  return next;
}

export function clearHistory() {
  return safeSet(STORAGE_KEYS.HISTORY, []);
}

export function saveLastBleInfo(info) {
  return safeSet(STORAGE_KEYS.LAST_DEVICE, info);
}

export function loadLastBleInfo() {
  return safeGet(STORAGE_KEYS.LAST_DEVICE, null);
}
