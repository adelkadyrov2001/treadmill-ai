/**
 * ИИ-агент тренера и анализатор состава тела PICOOC на базе Gemini Interactions API (v2.0).
 * Включает:
 * - Умный повтор запроса (retry 1.35с при секундных 503 пиках)
 * - Правильную лесенку моделей по убыванию интеллекта: 4-hydrogen -> 3.8-flash -> 3.6-flash -> 3.5-flash-lite
 * - Персональное био-досье (рекомпозиция, ГСПГ/инсулин, режим после силовой / перед хаммамом)
 * - Мультимодальное распознавание и физиологический разбор скриншотов умных весов PICOOC
 */

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

const SMART_MODEL_LADDER = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
];

const COACH_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    voice_text: {
      type: 'string',
      description: 'Короткая живая фраза для озвучки в наушники на русском языке (1-2 предложения, до 26 слов, числа и проценты словами или просто цифрами без спецсимволов).',
    },
    action: {
      type: 'string',
      enum: ['keep', 'adjust_up', 'adjust_down', 'praise', 'warning'],
      description: 'Тип рекомендации тренера по текущей нагрузке.',
    },
    suggested_incline: {
      type: 'number',
      description: 'Рекомендуемый наклон дорожки в % (с шагом дорожки, например 7.0).',
    },
    suggested_speed: {
      type: 'number',
      description: 'Рекомендуемая скорость дорожки в км/ч (с округлением до 0.1, например 4.0).',
    },
    coach_note: {
      type: 'string',
      description: 'Краткая поясняющая строка для карточки на экране (до 75 символов).',
    },
  },
  required: ['voice_text', 'action', 'suggested_incline', 'suggested_speed', 'coach_note'],
};

const SUMMARY_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    headline: { type: 'string' },
    analysis: { type: 'string' },
    next_workout_tip: { type: 'string' },
  },
  required: ['headline', 'analysis', 'next_workout_tip'],
};

const PICOOC_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    measured_date: {
      type: 'string',
      description: 'Дата замера в формате YYYY-MM-DD (если на скриншоте нет года — используй 2026; если даты нет совсем — сегодняшнюю).',
    },
    weight_kg: { type: 'number', description: 'Вес тела в кг (например 108.0).' },
    body_fat_pct: { type: 'number', description: 'Телесный жир в % (или 0, если нет на скриншоте).' },
    water_pct: { type: 'number', description: 'Вода в организме в % (или 0, если нет на скриншоте).' },
    muscle_mass_kg: { type: 'number', description: 'Мышцы в кг или % как указано (или 0, если нет).' },
    visceral_fat: { type: 'number', description: 'Индекс висцерального жира (или 0, если нет).' },
    bmr_kcal: { type: 'number', description: 'СООБ / базовый обмен веществ в ккал (или 0, если нет).' },
    bmi: { type: 'number', description: 'ИМТ (или 0, если нет).' },
    water_vs_fat_verdict: {
      type: 'string',
      description: 'Короткий главный вывод (1-2 предложения): что изменилось на самом деле — вода/гликоген/отёк или жир/мышцы.',
    },
    detailed_analysis: {
      type: 'string',
      description: 'Подробный разбор динамики с цифрами относительно прошлых замеров и контекста пользователя (до 5 предложений).',
    },
    action_plan_3days: {
      type: 'string',
      description: 'Конкретный план на 3-5 дней по питанию (калории/белок/вода), добавкам и кардио на дорожке без резких голодовок.',
    },
  },
  required: [
    'measured_date',
    'weight_kg',
    'body_fat_pct',
    'water_pct',
    'bmr_kcal',
    'bmi',
    'water_vs_fat_verdict',
    'detailed_analysis',
    'action_plan_3days',
  ],
};

export class GeminiCoachClient {
  constructor(getApiConfig, getProfile) {
    this.getApiConfig = getApiConfig;
    this.getProfile = getProfile;
    this.inFlight = false;
    this.callCount = 0;
    this.lastModelUsed = null;
    this.lastError = null;
  }

  resetSessionStats() {
    this.callCount = 0;
    this.lastError = null;
  }

  /**
   * Проверка ключа из экрана настроек с повтором при 503 и честной лесенкой моделей.
   */
  async testConnection(apiKey, model = 'gemini-4-hydrogen') {
    const trimmed = (apiKey || '').trim();
    if (!trimmed) {
      throw new Error('Введите API-ключ Google AI Studio.');
    }

    const attempts = buildAttemptPlan(model);
    let firstErr = null;

    for (const item of attempts) {
      if (item.delayMs > 0) {
        await sleep(item.delayMs);
      }
      const payload = {
        model: item.model,
        system_instruction: 'Отвечай кратко на русском.',
        input: 'Скажи ровно: «Связь с персональным тренером Gemini установлена».',
        generation_config: {
          thinking_level: 'low',
          max_output_tokens: 300,
        },
      };

      try {
        const raw = await this._postInteraction(trimmed, payload, 12000);
        const text = extractInteractionText(raw);
        if (!text) {
          throw new Error('API ответил без текстового результата.');
        }
        if (item.model !== model) {
          return `${text.trim()} (${model} занята → сработала ${item.model})`;
        }
        return `${text.trim()} (${item.model}${item.isRetry ? ', со 2-й попытки' : ''})`;
      } catch (err) {
        if (!firstErr) firstErr = err;
        if (!isFallbackEligibleError(err)) {
          throw err;
        }
      }
    }

    throw firstErr || new Error('Серверы бесплатного тарифа сейчас перегружены (503).');
  }

  /**
   * Подсказка в прямом эфире во время тренировки с учётом био-досье и типа сессии.
   */
  async requestLiveAdvice(context) {
    if (this.inFlight) {
      return null;
    }

    const config = this.getApiConfig();
    const profile = this.getProfile ? this.getProfile() : {};
    const apiKey = (config.apiKey || '').trim();
    if (!apiKey) {
      return {
        ...buildOfflineAdvice(context),
        source: 'offline_no_key',
      };
    }

    this.inFlight = true;
    try {
      const systemInstruction = buildCoachSystemPrompt(profile, config.coachStyle);
      const userPayload = JSON.stringify(context);
      const primary = config.primaryModel || 'gemini-4-hydrogen';
      const attempts = buildAttemptPlan(primary);

      let lastErr = null;
      for (const item of attempts) {
        if (item.delayMs > 0) {
          await sleep(item.delayMs);
        }
        try {
          const result = await this._callStructured(
            apiKey,
            item.model,
            systemInstruction,
            userPayload,
            COACH_RESPONSE_SCHEMA,
            'low',
            11000
          );
          this.callCount += 1;
          this.lastModelUsed = item.model;
          this.lastError = null;
          return { ...normalizeAdvice(result, context), source: item.model };
        } catch (err) {
          lastErr = err;
          if (!isFallbackEligibleError(err)) {
            break;
          }
        }
      }
      throw lastErr || new Error('Не удалось получить ответ от моделей Gemini');
    } catch (err) {
      this.lastError = err?.message || String(err);
      console.warn('[GeminiCoach] Фоллбэк на оффлайн-тренера:', this.lastError);
      return {
        ...buildOfflineAdvice(context),
        source: 'offline_fallback',
        apiError: this.lastError,
      };
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Итоговый разбор завершённой тренировки.
   */
  async requestWorkoutSummary(summaryContext) {
    const config = this.getApiConfig();
    const profile = this.getProfile ? this.getProfile() : {};
    const apiKey = (config.apiKey || '').trim();
    if (!apiKey) {
      return buildOfflineSummary(summaryContext);
    }

    const systemInstruction = [
      'Ты спортивный физиолог и персональный наставник пользователя.',
      `Контекст пользователя: ${profile.bioDossier || ''}`,
      `Текущий вес: ${profile.weightKg || 108} кг, ориентир питания: ${profile.targetKcalDay || 2150} ккал и ${profile.targetProteinG || 170} г белка.`,
      'Сделай краткий, конкретный разбор завершённой ходьбы на дорожке:',
      '1) Удержание Зоны 2 (122–138 уд/мин), средний уклон/скорость и сравнение с past_workouts (растёт ли выносливость: например, держится ли более низкий пульс на том же наклоне).',
      '2) Если передан hrr_60 (падение пульса за 60 сек после финиша): оцени состояние ЦНС и водно-солевого баланса (>=20 отлично, можно в хаммам; 13–19 умеренно; <13 утомление/обезвоживание — парную отложить).',
      '3) Дай спокойный совет по воде/магнию/белку без призывов резко урезать еду.',
    ].join('\n');

    const attempts = buildAttemptPlan(config.primaryModel || 'gemini-4-hydrogen');

    for (const item of attempts) {
      if (item.delayMs > 0) await sleep(item.delayMs);
      try {
        const parsed = await this._callStructured(
          apiKey,
          item.model,
          systemInstruction,
          JSON.stringify(summaryContext),
          SUMMARY_RESPONSE_SCHEMA,
          'low',
          14000
        );
        return { ...parsed, source: item.model };
      } catch (err) {
        if (!isFallbackEligibleError(err)) break;
      }
    }
    return buildOfflineSummary(summaryContext);
  }

  /**
   * Мультимодальное распознавание скриншота умных весов PICOOC + физиологический анализ динамики.
   */
  async analyzePicoocImage({ base64Data, mimeType, previousRecords, profile }) {
    const config = this.getApiConfig();
    const apiKey = (config.apiKey || '').trim();
    if (!apiKey) {
      throw new Error('Сначала укажите API-ключ Gemini во вкладке «Настройки».');
    }

    const todayIso = new Date().toISOString().slice(0, 10);
    const historySnippet = (previousRecords || []).slice(0, 6).map((r) => ({
      date: r.measuredDate,
      weight_kg: r.weightKg,
      fat_pct: r.bodyFatPct,
      water_pct: r.waterPct,
      bmr: r.bmrKcal,
      note: r.note || '',
    }));

    const systemInstruction = [
      'Ты эксперт по спортивной медицине, биоимпедансометрии (весы PICOOC) и рекомпозиции тела.',
      `Досье пользователя: ${profile?.bioDossier || ''}`,
      'Твоя задача: 1) Точно считать все цифры со скриншота приложения PICOOC. 2) Сравнить с прошлыми замерами и объяснить реальную физиологию изменений.',
      'Важно: биоимпедансные весы реагируют на задержку воды, гликоген (1 г гликогена держит ~3–4 г воды), солёную/углеводную пищу в праздники и посттренировочный отёк мышц.',
      'Никогда не предлагай экстремальный дефицит или голодовки — опирайся на плановый коридор ~2100–2200 ккал, белок 160–180 г/сут, нормализацию воды/магния, учёт низкого ГСПГ/инсулинорезистентности и спокойную ходьбу в горку на пульсе 122–138 уд/мин.',
    ].join('\n');

    const promptText = [
      `Сегодняшняя дата: ${todayIso}.`,
      `Предыдущие замеры PICOOC: ${JSON.stringify(historySnippet)}.`,
      'Распознай показатели со скриншота PICOOC и верни полный JSON по схеме.',
    ].join('\n');

    const multimodalInput = [
      { type: 'text', text: promptText },
      { type: 'image', data: base64Data, mime_type: mimeType || 'image/jpeg' },
    ];

    const attempts = buildAttemptPlan(config.primaryModel || 'gemini-4-hydrogen');
    let lastErr = null;

    for (const item of attempts) {
      if (item.delayMs > 0) await sleep(item.delayMs);
      try {
        const parsed = await this._callStructured(
          apiKey,
          item.model,
          systemInstruction,
          multimodalInput,
          PICOOC_RESPONSE_SCHEMA,
          'low',
          25000,
          4096
        );
        return { ...parsed, source: item.model };
      } catch (err) {
        lastErr = err;
        if (!isFallbackEligibleError(err)) break;
      }
    }

    throw lastErr || new Error('Не удалось распознать скриншот PICOOC.');
  }

  async _callStructured(
    apiKey,
    model,
    systemInstruction,
    inputPayload,
    schema,
    thinkingLevel = 'low',
    timeoutMs = 12000,
    maxOutputTokens = 2048
  ) {
    const body = {
      model,
      system_instruction: systemInstruction,
      input: inputPayload,
      generation_config: {
        thinking_level: thinkingLevel,
        max_output_tokens: maxOutputTokens,
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema,
      },
    };

    const data = await this._postInteraction(apiKey, body, timeoutMs);
    const text = extractInteractionText(data);
    if (!text) {
      throw new Error('Пустой ответ модели Gemini');
    }
    return parseJsonRobust(text);
  }

  async _postInteraction(apiKey, body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(INTERACTIONS_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!response.ok) {
        let details = '';
        try {
          const errJson = await response.json();
          details = errJson?.error?.message || JSON.stringify(errJson);
        } catch {
          details = await response.text();
        }
        throw new Error(`HTTP ${response.status}: ${details.slice(0, 200)}`);
      }

      return await response.json();
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw new Error('Таймаут ответа Gemini API');
      }
      const msg = String(err?.message || err);
      if (msg.includes('Failed to fetch') || msg.includes('Load failed') || msg.includes('NetworkError')) {
        throw new Error('Нет связи с Google API (проверьте VPN на iPhone и интернет).');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Строит план попыток: сначала выбранная топ-модель + 1 повтор через 1.35с при секундном 503,
 * затем спуск строго по убыванию интеллекта (3.8-flash с повтором -> 3.6-flash -> 3.5-flash-lite).
 */
function buildAttemptPlan(primary) {
  const uniqueModels = [...new Set([primary, ...SMART_MODEL_LADDER].filter(Boolean))];
  const plan = [];

  uniqueModels.forEach((m, idx) => {
    plan.push({ model: m, delayMs: 0, isRetry: false });
    // Даём повторный шанс самым умным моделям перед спуском ниже
    if (idx === 0 || m === 'gemini-4-hydrogen' || m === 'gemini-3.8-flash') {
      plan.push({ model: m, delayMs: 1350, isRetry: true });
    }
  });

  return plan;
}

function isFallbackEligibleError(err) {
  const msg = String(err?.message || err);
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('500') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('not available on the Free tier') ||
    msg.includes('billing') ||
    msg.includes('Таймаут') ||
    msg.includes('Пустой ответ') ||
    msg.includes('Ответ ИИ обрезан')
  );
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildCoachSystemPrompt(profile = {}, coachStyle = 'balanced') {
  const tone =
    coachStyle === 'energetic'
      ? 'Тон: бодрый, уверенный, поддерживающий.'
      : coachStyle === 'calm'
        ? 'Тон: спокойный, вдумчивый, физиологичный.'
        : 'Тон: чёткий, свойский персональный тренер по рекомпозиции.';

  const sessionMap = {
    post_strength:
      'Контекст сессии: ХОДЬБА ПОСЛЕ СИЛОВОЙ ТРЕНИРОВКИ. Береги ЦНС и мышцы, не давай пульсу надолго уходить выше потолка зоны (138 уд/мин), чтобы не задирать кортизол и вечерний аппетит.',
    cardio_only:
      'Контекст сессии: ОТДЕЛЬНАЯ КАРДИО-СЕССИЯ. Можно уверенно работать в середине и верхней половине целевого коридора 122–138 уд/мин для повышения инсулиночувствительности.',
    pre_sauna:
      'Контекст сессии: КАРДИО ПЕРЕД ХАММАМОМ / САУНОЙ. Особое внимание к перегреву и кардиодрейфу пульса, периодически напоминай пить воду/магний и мягко снижай наклон за 5 мин до финиша.',
  };

  return [
    'Ты персональный ИИ-тренер пользователя на примитивной беговой дорожке Impulse (наклон и скорость переключаются вручную кнопками).',
    tone,
    `Личное досье атлета: ${profile.bioDossier || ''}`,
    sessionMap[profile.sessionContext] || sessionMap.post_strength,
    'Правила управления нагрузкой:',
    '1. Целевой коридор аэробного жиросжигания задан в zone_min..zone_max (базово 122–138 уд/мин). Учитывай инерцию ЧСС 60–90 секунд после смены уклона.',
    '2. При весе ~105–108 кг даже умеренный уклон 6–9% на скорости 3.8–4.2 км/ч даёт высокий расход калорий без ударной нагрузки на колени и связки. Корректируй в первую очередь наклон на 1–2% (шаг incline_step).',
    '3. Смотри в recent_session_advices (твои последние реплики за эту сессию): НИКОГДА не повторяй дословно те же фразы и не дёргай туда-сюда наклон, который только что меняли. Если в past_workouts есть прошлые тренировки — при случае коротко отметь прогресс выносливости.',
    '4. Никогда не мотивируй через чувство вины за вес или «отработку еды» — фокус на спокойном окислении жиров, чувствительности к инсулину и сохранении силовых.',
    '5. Пиши voice_text естественно для русской голосовой озвучки: 1–2 коротких предложения без символов %, слэшей и скобок (например: «наклон семь, скорость четыре»).',
  ].join('\n');
}

export function extractInteractionText(data) {
  if (!data || typeof data !== 'object') return '';

  if (Array.isArray(data.steps)) {
    for (let i = data.steps.length - 1; i >= 0; i -= 1) {
      const step = data.steps[i];
      if (step?.type === 'model_output' && Array.isArray(step.content)) {
        const textParts = step.content
          .filter((item) => item?.type === 'text' && typeof item.text === 'string')
          .map((item) => item.text);
        if (textParts.length > 0) {
          return textParts.join('\n');
        }
      }
    }
  }

  if (Array.isArray(data.outputs)) {
    for (let i = data.outputs.length - 1; i >= 0; i -= 1) {
      const out = data.outputs[i];
      if (out?.type === 'text' && typeof out.text === 'string') {
        return out.text;
      }
    }
  }

  if (typeof data.output_text === 'string') {
    return data.output_text;
  }

  return '';
}

function parseJsonRobust(text) {
  let cleaned = String(text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  // Вырезаем внешний JSON-объект { ... }, если вокруг оказался лишний текст
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  try {
    return JSON.parse(cleaned);
  } catch {
    // 1. Убираем висячие запятые перед } или ] (в iOS WebKit они дают "Property name must be a string literal")
    let repaired = cleaned.replace(/,(\s*[}\]])/g, '$1');
    // 2. Оборачиваем в кавычки незакавыченные имена ключей вида { weight_kg: 108 }
    repaired = repaired.replace(/([{,]\s*)([a-zA-Z_][a-zA-Z0-9_]*)(\s*:)/g, '$1"$2"$3');
    try {
      return JSON.parse(repaired);
    } catch (err2) {
      throw new Error(`Ответ ИИ обрезан или повреждён (${err2?.message || err2}). Попробуйте нажать ещё раз.`);
    }
  }
}

function normalizeAdvice(raw, ctx) {
  const limits = ctx.limits || { inclineMin: 0, inclineMax: 15, speedMin: 1, speedMax: 14, inclineStep: 1 };
  const stepInc = limits.inclineStep || 1;
  const rawInc = Number(raw?.suggested_incline);
  const rawSpd = Number(raw?.suggested_speed);

  const clampedInc = Number.isFinite(rawInc)
    ? Math.round(Math.min(limits.inclineMax, Math.max(limits.inclineMin, rawInc)) / stepInc) * stepInc
    : ctx.current_incline;

  const clampedSpd = Number.isFinite(rawSpd)
    ? Math.round(Math.min(limits.speedMax, Math.max(limits.speedMin, rawSpd)) * 10) / 10
    : ctx.current_speed;

  const allowedActions = ['keep', 'adjust_up', 'adjust_down', 'praise', 'warning'];
  const action = allowedActions.includes(raw?.action) ? raw.action : 'keep';

  return {
    voice_text: String(raw?.voice_text || 'Держи ровный шаг, пульс под контролем.').trim(),
    action,
    suggested_incline: Number(clampedInc.toFixed(1)),
    suggested_speed: Number(clampedSpd.toFixed(1)),
    coach_note: String(raw?.coach_note || 'Контроль зоны 122–138').trim(),
  };
}

export function buildOfflineAdvice(ctx) {
  const hr = ctx.hr_current || 0;
  const zMin = ctx.zone_min;
  const zMax = ctx.zone_max;
  const inc = ctx.current_incline;
  const spd = ctx.current_speed;
  const step = ctx.limits?.inclineStep || 1;
  const maxInc = ctx.limits?.inclineMax ?? 15;
  const minInc = ctx.limits?.inclineMin ?? 0;

  if (ctx.event === 'WORKOUT_START') {
    return {
      voice_text: `Начинаем ходьбу. Поставь наклон ${inc} и скорость ${spd}, плавно выходим в целевой коридор от ${zMin} до ${zMax}.`,
      action: 'keep',
      suggested_incline: inc,
      suggested_speed: spd,
      coach_note: `Плавный вход в зону ${zMin}–${zMax}`,
    };
  }

  if (ctx.event === 'USER_HARD') {
    const nextInc = Math.max(minInc, inc - step * 2);
    return {
      voice_text: `Бережём центральную нервную систему. Убавь наклон до ${nextInc}, дыши спокойно.`,
      action: 'adjust_down',
      suggested_incline: nextInc,
      suggested_speed: spd,
      coach_note: `Снижение уклона до ${nextInc}% без перегруза`,
    };
  }

  if (hr <= 0) {
    return {
      voice_text: 'Нет сигнала с браслета, проверь ремешок и режим трансляции пульса.',
      action: 'warning',
      suggested_incline: inc,
      suggested_speed: spd,
      coach_note: 'Ожидание сигнала ЧСС',
    };
  }

  if (hr > zMax + 4) {
    const drop = hr > zMax + 10 ? step * 2 : step;
    const nextInc = Math.max(minInc, inc - drop);
    const nextSpd = nextInc === inc ? Math.max(ctx.limits?.speedMin ?? 2, Number((spd - 0.3).toFixed(1))) : spd;
    return {
      voice_text: `Пульс ${hr}, вышли выше коридора ${zMax}. Снизь наклон до ${nextInc}, скорость ${nextSpd}, не задираем кортизол.`,
      action: 'adjust_down',
      suggested_incline: nextInc,
      suggested_speed: nextSpd,
      coach_note: `Возврат в аэробную зону ${zMin}–${zMax}`,
    };
  }

  if (hr < zMin - 4 && (ctx.stabilization_cooldown_sec || 0) <= 0) {
    const add = hr < zMin - 12 ? step * 2 : step;
    const nextInc = Math.min(maxInc, inc + add);
    const nextSpd = nextInc === inc ? Math.min(ctx.limits?.speedMax ?? 10, Number((spd + 0.2).toFixed(1))) : spd;
    return {
      voice_text: `Пульс ${hr}, есть запас до рабочей зоны. Подними наклон до ${nextInc}, скорость ${nextSpd}.`,
      action: 'adjust_up',
      suggested_incline: nextInc,
      suggested_speed: nextSpd,
      coach_note: `Выход в зону ${zMin}–${zMax} уд/мин`,
    };
  }

  return {
    voice_text: `Пульс ${hr}, ровно в твоей рабочей зоне. Идём спокойно и жжём жир без лишнего стресса.`,
    action: 'praise',
    suggested_incline: inc,
    suggested_speed: spd,
    coach_note: `Точно в коридоре ${zMin}–${zMax}`,
  };
}

function buildOfflineSummary(ctx) {
  const hrrText = ctx.hrr_60 != null
    ? ` Восстановление HRR-60: −${ctx.hrr_60} уд/мин (${ctx.hrr_verdict}).`
    : '';
  return {
    headline: `Сессия завершена: ${ctx.duration_min} мин`,
    analysis: `Средний пульс ${ctx.avg_hr} уд/мин (наклон ~${ctx.avg_incline ?? '—'}%), в зоне ${ctx.zone_min}–${ctx.zone_max}: ${ctx.zone_pct}% времени. Расход: ${ctx.total_kcal} ккал (~${ctx.fat_grams} г жира).${hrrText}`,
    next_workout_tip:
      ctx.hrr_60 !== null && ctx.hrr_60 < 13
        ? 'Пульс восстанавливается медленно: воздержитесь сегодня от хаммама, восполните воду и магний, закройте 160–180 г белка.'
        : 'Восполните воду и электролиты (магний), закройте норму белка 160–180 г без резкого урезания калорий.',
    source: 'offline',
  };
}
