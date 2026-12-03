/**
 * Безопасное хранилище профиля, персонального био-контекста, замеров PICOOC,
 * настроек Gemini API, программ тренировок и истории в localStorage (v2.0).
 */

const STORAGE_KEYS = {
  PROFILE: 'fatburn_coach_profile_v1',
  API_CONFIG: 'fatburn_coach_api_v1',
  PROGRAMS: 'fatburn_coach_programs_v1',
  HISTORY: 'fatburn_coach_history_v1',
  PICOOC: 'fatburn_coach_picooc_v1',
  LAST_DEVICE: 'fatburn_coach_last_ble_v1',
};

export const DEFAULT_BIO_DOSSIER = [
  'Мужчина, 25 лет (20.11.2001), рост 182 см. Сидячая удалённая работа программистом 1С.',
  'Тренировки: силовые с контролируемым объёмом и запасом повторений (беречь ЦНС/связки, акцент на грудные) + ходьба в горку на дорожке Impulse, периодически хаммам/сауна.',
  'Рекомпозиция: целевой калораж 2100–2200 ккал/сут, белок 160–180 г/сут, без сладких напитков (чай со стевией). Избегать резких голодовок и качелей после праздников/отёков.',
  'Метаболизм и анализы (09.2026): низкий ГСПГ (SHBG), контроль инсулинорезистентности, АГА. Ровное кардио в Зоне 2 (122–138 уд/мин) без кортизолового перегруза.',
  'Добавки: цитруллин, магний, омега-3, витамин D3, инозитол.',
].join(' ');

export const DEFAULT_PROFILE = {
  age: 25,
  heightCm: 182,
  weightKg: 108.0,
  restingHr: 64,
  manualZoneOverride: true,
  zoneMin: 122,
  zoneMax: 138,
  sessionContext: 'post_strength', // 'post_strength' | 'cardio_only' | 'pre_sauna'
  targetKcalDay: 2150,
  targetProteinG: 170,
  bioDossier: DEFAULT_BIO_DOSSIER,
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
  freeStartIncline: 5.0,
  freeStartSpeed: 4.0,
  migratedToV20: true,
};

export const DEFAULT_API_CONFIG = {
  apiKey: '',
  primaryModel: 'gemini-4-hydrogen',
  fallbackModel: 'gemini-3.8-flash',
  periodicIntervalSec: 240,
  coachStyle: 'balanced', // 'calm' | 'balanced' | 'energetic'
  migratedToV20: true,
};

export const INITIAL_PICOOC_RECORDS = [
  {
    id: 'picooc_20261130',
    measuredDate: '2026-11-30',
    weightKg: 108.0,
    bodyFatPct: 27.7,
    waterPct: 53.4,
    muscleMassKg: null,
    visceralFat: null,
    bmrKcal: 2056,
    bmi: 32.6,
    note: 'После перерыва и праздников (задержка воды, гликоген, ЖКТ, отёк мышц)',
    verdict: 'Скачок с рабочего коридора 105–107 кг обусловлен преимущественно задержкой воды и гликогена — резкое урезание калорий не требуется.',
  },
  {
    id: 'picooc_20261126',
    measuredDate: '2026-11-26',
    weightKg: 107.7,
    bodyFatPct: 27.6,
    waterPct: 53.3,
    muscleMassKg: null,
    visceralFat: null,
    bmrKcal: 2055,
    bmi: 32.5,
    note: 'Замер PICOOC после праздничных дней',
    verdict: '',
  },
  {
    id: 'picooc_20261020',
    measuredDate: '2026-10-20',
    weightKg: 106.0,
    bodyFatPct: null,
    waterPct: null,
    muscleMassKg: null,
    visceralFat: null,
    bmrKcal: null,
    bmi: 32.0,
    note: 'Средний рабочий вес (сентябрь–ноябрь 2026, рекомпозиция)',
    verdict: '',
  },
  {
    id: 'picooc_20260825',
    measuredDate: '2026-08-25',
    weightKg: 102.0,
    bodyFatPct: null,
    waterPct: null,
    muscleMassKg: null,
    visceralFat: null,
    bmrKcal: null,
    bmi: 30.8,
    note: 'Предыдущий зафиксированный минимум (талия ~101 см)',
    verdict: '',
  },
];

export const DEFAULT_PROGRAMS = [
  {
    id: 'preset_post_strength_z2',
    name: 'После силовой: Удержание 122–138 (30 мин)',
    description: 'Бережёт ЦНС и мышцы после зала: плавный уклон 6–8% на 4.0 км/ч для чувствительности к инсулину и слива отёков.',
    isBuiltin: true,
    steps: [
      { label: 'Вход после зала', durationMin: 4, incline: 3.0, speed: 3.8 },
      { label: 'Рабочий уклон 1', durationMin: 10, incline: 6.0, speed: 4.0 },
      { label: 'Рабочий уклон 2', durationMin: 12, incline: 8.0, speed: 4.0 },
      { label: 'Плавная заминка', durationMin: 4, incline: 2.0, speed: 3.5 },
    ],
  },
  {
    id: 'preset_interval_impulse',
    name: 'Дорожка Impulse: Интервалы 2% / 10%',
    description: 'Разминка, 4 круга чередования подъёма 10% и отдыха 2% на скорости 4.0 км/ч, заминка (контроль потолка 138–140).',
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
    id: 'preset_hour_fatburn_60',
    name: 'Часовое жиросжигание: Горка 60 мин (122–138)',
    description: '60 мин (~580 ккал): волна уклонов 5–8% с разгрузкой икр на экваторе и защитой от кардиодрейфа во 2-й половине.',
    isBuiltin: true,
    steps: [
      { label: 'Плавный вход (суставы)', durationMin: 5, incline: 2.0, speed: 3.8 },
      { label: 'Выход в зону 122–138', durationMin: 7, incline: 5.0, speed: 4.0 },
      { label: 'Рабочий подъём 1', durationMin: 12, incline: 7.0, speed: 4.0 },
      { label: 'Разгрузка голеней', durationMin: 4, incline: 4.0, speed: 4.1 },
      { label: 'Рабочий подъём 2 (пик)', durationMin: 12, incline: 8.0, speed: 4.0 },
      { label: 'Плато с учётом кардиодрейфа', durationMin: 14, incline: 6.0, speed: 4.0 },
      { label: 'Плавная заминка', durationMin: 6, incline: 1.0, speed: 3.4 },
    ],
  },
  {
    id: 'preset_steady_fatmax',
    name: 'Отдельное кардио: Горка 45 мин',
    description: 'Длительная аэробная сессия в выходной день для расхода ~480 ккал без ударной нагрузки.',
    isBuiltin: true,
    steps: [
      { label: 'Разминка', durationMin: 5, incline: 2.0, speed: 3.8 },
      { label: 'Набор высоты', durationMin: 8, incline: 5.0, speed: 4.0 },
      { label: 'Основное плато', durationMin: 27, incline: 7.0, speed: 4.1 },
      { label: 'Заминка', durationMin: 5, incline: 1.0, speed: 3.4 },
    ],
  },
];

function safeGet(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return cloneCompat(fallback);
    return JSON.parse(raw);
  } catch (err) {
    console.warn(`[Storage] Ошибка чтения ${key}:`, err);
    return cloneCompat(fallback);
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

function cloneCompat(obj) {
  return JSON.parse(JSON.stringify(obj));
}

export function loadProfile() {
  const saved = safeGet(STORAGE_KEYS.PROFILE, DEFAULT_PROFILE);
  const merged = { ...DEFAULT_PROFILE, ...saved };
  if (!saved.migratedToV20) {
    // Однократная миграция под персональные данные пользователя (25 лет, 182 см, 108 кг, зона 122–138)
    merged.age = 25;
    merged.heightCm = 182;
    merged.weightKg = 108.0;
    merged.manualZoneOverride = true;
    merged.zoneMin = 122;
    merged.zoneMax = 138;
    merged.bioDossier = DEFAULT_BIO_DOSSIER;
    merged.sessionContext = merged.sessionContext || 'post_strength';
    merged.migratedToV20 = true;
    safeSet(STORAGE_KEYS.PROFILE, merged);
  }
  return merged;
}

export function saveProfile(profile) {
  return safeSet(STORAGE_KEYS.PROFILE, { ...DEFAULT_PROFILE, ...profile, migratedToV20: true });
}

export function loadApiConfig() {
  const saved = safeGet(STORAGE_KEYS.API_CONFIG, DEFAULT_API_CONFIG);
  const merged = { ...DEFAULT_API_CONFIG, ...saved };
  if (!saved.migratedToV20) {
    merged.primaryModel = 'gemini-4-hydrogen';
    merged.fallbackModel = 'gemini-3.8-flash';
    merged.migratedToV20 = true;
    safeSet(STORAGE_KEYS.API_CONFIG, merged);
  }
  return merged;
}

export function saveApiConfig(config) {
  return safeSet(STORAGE_KEYS.API_CONFIG, { ...DEFAULT_API_CONFIG, ...config, migratedToV20: true });
}

export function loadPrograms() {
  const saved = safeGet(STORAGE_KEYS.PROGRAMS, null);
  if (!Array.isArray(saved) || saved.length === 0) {
    return cloneCompat(DEFAULT_PROGRAMS);
  }
  // Автоматически добавляем любые новые встроенные пресеты, не затирая пользовательские программы
  const existingIds = new Set(saved.map((p) => p.id));
  const missingBuiltins = DEFAULT_PROGRAMS.filter((p) => !existingIds.has(p.id)).map((p) => cloneCompat(p));
  if (missingBuiltins.length > 0) {
    const updated = [...missingBuiltins, ...saved];
    safeSet(STORAGE_KEYS.PROGRAMS, updated);
    return updated;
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
  const next = [record, ...history].slice(0, 60);
  safeSet(STORAGE_KEYS.HISTORY, next);
  return next;
}

export function clearHistory() {
  return safeSet(STORAGE_KEYS.HISTORY, []);
}

export function loadPicoocRecords() {
  const saved = safeGet(STORAGE_KEYS.PICOOC, null);
  if (!Array.isArray(saved) || saved.length === 0) {
    const initial = cloneCompat(INITIAL_PICOOC_RECORDS);
    safeSet(STORAGE_KEYS.PICOOC, initial);
    return initial;
  }
  return saved;
}

export function addPicoocRecord(record) {
  const list = loadPicoocRecords();
  const next = [record, ...list]
    .sort((a, b) => String(b.measuredDate || '').localeCompare(String(a.measuredDate || '')))
    .slice(0, 60);
  safeSet(STORAGE_KEYS.PICOOC, next);
  return next;
}

export function deletePicoocRecord(id) {
  const list = loadPicoocRecords().filter((r) => r.id !== id);
  safeSet(STORAGE_KEYS.PICOOC, list);
  return list;
}

export function saveLastBleInfo(info) {
  return safeSet(STORAGE_KEYS.LAST_DEVICE, info);
}

export function loadLastBleInfo() {
  return safeGet(STORAGE_KEYS.LAST_DEVICE, null);
}

/**
 * Полный экспорт всех данных приложения в JSON-объект для сохранения в «Файлы» iPhone.
 */
export function exportAllData() {
  return {
    backupFormat: 'impulse_fatburn_backup_v2_1',
    exportedAt: new Date().toISOString(),
    profile: loadProfile(),
    apiConfig: loadApiConfig(),
    programs: loadPrograms(),
    history: loadHistory(),
    picoocRecords: loadPicoocRecords(),
  };
}

/**
 * Восстановление всех данных из файла резервной копии (.json).
 */
export function importAllData(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Некорректный формат файла бэкапа.');
  }
  if (!payload.profile && !Array.isArray(payload.history) && !Array.isArray(payload.picoocRecords)) {
    throw new Error('В файле не найдены данные приложения Impulse FatBurn.');
  }

  if (payload.profile && typeof payload.profile === 'object') {
    saveProfile(payload.profile);
  }
  if (payload.apiConfig && typeof payload.apiConfig === 'object') {
    saveApiConfig(payload.apiConfig);
  }
  if (Array.isArray(payload.programs) && payload.programs.length > 0) {
    savePrograms(payload.programs);
  }
  if (Array.isArray(payload.history)) {
    safeSet(STORAGE_KEYS.HISTORY, payload.history.slice(0, 80));
  }
  if (Array.isArray(payload.picoocRecords)) {
    safeSet(STORAGE_KEYS.PICOOC, payload.picoocRecords.slice(0, 80));
  }
  return true;
}
