/**
 * ИИ-агент тренера на базе Gemini Interactions API (v1beta/interactions).
 * Поддерживает строгий JSON Schema output, автоматический фоллбэк 3.8-flash -> 3.5-flash-lite
 * и детерминированный оффлайн-тренер при отсутствии сети или API-ключа.
 */

const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

// Цепочка бесплатных моделей (Free Tier): если выбранная временно вернула 503/429, пробуем следующую
const FREE_TIER_CASCADE = [
  'gemini-4-hydrogen',
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
];

const COACH_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    voice_text: {
      type: 'string',
      description: 'Короткая живая фраза для озвучки в наушники на русском языке (1-2 предложения, до 25 слов).',
    },
    action: {
      type: 'string',
      enum: ['keep', 'adjust_up', 'adjust_down', 'praise', 'warning'],
      description: 'Тип рекомендации тренера по текущей нагрузке.',
    },
    suggested_incline: {
      type: 'number',
      description: 'Рекомендуемый наклон дорожки в % (с шагом дорожки, например 8.0).',
    },
    suggested_speed: {
      type: 'number',
      description: 'Рекомендуемая скорость дорожки в км/ч (с округлением до 0.1, например 4.0).',
    },
    coach_note: {
      type: 'string',
      description: 'Краткая поясняющая строка для карточки на экране (до 70 символов).',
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

export class GeminiCoachClient {
  constructor(getApiConfig) {
    this.getApiConfig = getApiConfig;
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
   * Проверка ключа прямо из экрана настроек (с авто-резервом при 503 перегрузке серверов).
   */
  async testConnection(apiKey, model = 'gemini-4-hydrogen') {
    const trimmed = (apiKey || '').trim();
    if (!trimmed) {
      throw new Error('Введите API-ключ Google AI Studio.');
    }

    const candidates = buildModelChain(model);
    let firstErr = null;

    for (const candidate of candidates) {
      const payload = {
        model: candidate,
        system_instruction: 'Отвечай кратко на русском.',
        input: 'Скажи ровно: «Связь с тренером Gemini установлена».',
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
        if (candidate !== model) {
          return `${text.trim()} (${model} перегружена 503 → ответила резервная ${candidate})`;
        }
        return `${text.trim()} (модель: ${candidate})`;
      } catch (err) {
        if (!firstErr) firstErr = err;
        if (!isRetriableModelError(err)) {
          throw err;
        }
      }
    }

    throw firstErr || new Error('Все бесплатные модели временно перегружены (503).');
  }

  /**
   * Получение подсказки в реальном времени во время тренировки.
   */
  async requestLiveAdvice(context) {
    if (this.inFlight) {
      return null;
    }

    const config = this.getApiConfig();
    const apiKey = (config.apiKey || '').trim();
    if (!apiKey) {
      return {
        ...buildOfflineAdvice(context),
        source: 'offline_no_key',
      };
    }

    this.inFlight = true;
    try {
      const systemInstruction = buildCoachSystemPrompt(config.coachStyle);
      const userPayload = JSON.stringify(context);
      const primary = config.primaryModel || 'gemini-4-hydrogen';
      const candidates = buildModelChain(primary, config.fallbackModel);

      let lastErr = null;
      for (const candidate of candidates) {
        try {
          const result = await this._callStructured(
            apiKey,
            candidate,
            systemInstruction,
            userPayload,
            COACH_RESPONSE_SCHEMA
          );
          this.callCount += 1;
          this.lastModelUsed = candidate;
          this.lastError = null;
          return { ...normalizeAdvice(result, context), source: candidate };
        } catch (err) {
          lastErr = err;
          if (!isRetriableModelError(err)) {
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
    const apiKey = (config.apiKey || '').trim();
    if (!apiKey) {
      return buildOfflineSummary(summaryContext);
    }

    const systemInstruction =
      'Ты спортивный физиолог. Дай краткий, точный разбор тренировки по жиросжиганию на беговой дорожке на русском языке (без воды, с цифрами).';
    const candidates = buildModelChain(config.primaryModel || 'gemini-4-hydrogen', config.fallbackModel);

    for (const candidate of candidates) {
      try {
        const parsed = await this._callStructured(
          apiKey,
          candidate,
          systemInstruction,
          JSON.stringify(summaryContext),
          SUMMARY_RESPONSE_SCHEMA
        );
        return { ...parsed, source: candidate };
      } catch (err) {
        if (!isRetriableModelError(err)) break;
      }
    }
    return buildOfflineSummary(summaryContext);
  }

  async _callStructured(apiKey, model, systemInstruction, inputText, schema) {
    const body = {
      model,
      system_instruction: systemInstruction,
      input: inputText,
      generation_config: {
        thinking_level: 'low',
        max_output_tokens: 450,
      },
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema,
      },
    };

    const data = await this._postInteraction(apiKey, body, 11000);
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
        throw new Error(`HTTP ${response.status}: ${details.slice(0, 180)}`);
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

function buildModelChain(primary, secondary = null) {
  const ordered = [primary, secondary, ...FREE_TIER_CASCADE].filter(Boolean);
  return [...new Set(ordered)];
}

function isRetriableModelError(err) {
  const msg = String(err?.message || err);
  return (
    msg.includes('503') ||
    msg.includes('429') ||
    msg.includes('500') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('Таймаут')
  );
}

function buildCoachSystemPrompt(coachStyle = 'balanced') {
  const tone =
    coachStyle === 'energetic'
      ? 'Тон: бодрый, мотивирующий, энергичный.'
      : coachStyle === 'calm'
        ? 'Тон: спокойный, уверенный, рассудительный.'
        : 'Тон: чёткий, дружелюбный персональный тренер.';

  return [
    'Ты персональный ИИ-тренер по жиросжиганию на примитивной беговой дорожке Impulse (без авто-управления, пользователь меняет наклон и скорость кнопками вручную).',
    tone,
    'Цель тренировки: удерживать пульс в целевой зоне жиросжигания FatMax (Зона 2), не сваливаясь в анаэробный перегруз.',
    'Правила рекомендаций:',
    '1. Учитывай физиологическую инерцию пульса: после смены нагрузки пульс стабилизируется 60-90 секунд. Если stabilisation_cooldown_sec > 0 или пульс уже уверенно движется к зоне (hr_slope_30s), НЕ предлагай резкую коррекцию.',
    '2. На дорожке Impulse шаг наклона задан в incline_step (обычно 1%), шаг скорости в speed_step (0.1 км/ч). Меняй преимущественно наклон на 1-2% за раз (1% наклона при 4 км/ч даёт ~+4..6 уд/мин), скорость меняй мягко (±0.2..0.3 км/ч) только если наклон уже на пределе или неудобен.',
    '3. Никогда не превышай limits (incline_min..incline_max, speed_min..speed_max).',
    '4. Пиши voice_text максимально естественно для голосовой озвучки в наушники: без символов %, скобок и слэшей — словами (например: «наклон восемь», «скорость четыре и два»). Длина 1-2 коротких предложения.',
    '5. Если event == "USER_EASY" — можно чуть прибавить нагрузку при низком/среднем пульсе; если "USER_HARD" — снизить наклон на 1-2% и поддержать.',
  ].join('\n');
}

/**
 * Извлечение текста из нового REST-ответа Interactions API (steps) и fallback на legacy (outputs).
 */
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
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(cleaned);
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
    voice_text: String(raw?.voice_text || 'Держи текущий темп, всё под контролем.').trim(),
    action,
    suggested_incline: Number(clampedInc.toFixed(1)),
    suggested_speed: Number(clampedSpd.toFixed(1)),
    coach_note: String(raw?.coach_note || 'Контроль пульса').trim(),
  };
}

/**
 * Детерминированный оффлайн-тренер: работает, если нет интернета, ключа или лимита.
 */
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
      voice_text: `Старт тренировки. Держи наклон ${inc} и скорость ${spd}, спокойно врабатываемся.`,
      action: 'keep',
      suggested_incline: inc,
      suggested_speed: spd,
      coach_note: 'Разминка и плавный вход в зону',
    };
  }

  if (ctx.event === 'USER_HARD') {
    const nextInc = Math.max(minInc, inc - step * 2);
    return {
      voice_text: `Сбавляем нагрузку. Уменьши наклон до ${nextInc}, дыши глубже и ровнее.`,
      action: 'adjust_down',
      suggested_incline: nextInc,
      suggested_speed: spd,
      coach_note: `Снижение уклона до ${nextInc}% по самочувствию`,
    };
  }

  if (hr <= 0) {
    return {
      voice_text: 'Сигнал пульса потерян, проверь браслет и трансляцию пульса.',
      action: 'warning',
      suggested_incline: inc,
      suggested_speed: spd,
      coach_note: 'Нет сигнала ЧСС с браслета',
    };
  }

  if (hr > zMax + 5) {
    const drop = hr > zMax + 12 ? step * 2 : step;
    const nextInc = Math.max(minInc, inc - drop);
    const nextSpd = nextInc === inc ? Math.max(ctx.limits?.speedMin ?? 2, Number((spd - 0.3).toFixed(1))) : spd;
    return {
      voice_text: `Пульс ${hr}, вышли выше зоны жиросжигания. Поставь наклон ${nextInc} и скорость ${nextSpd}.`,
      action: 'adjust_down',
      suggested_incline: nextInc,
      suggested_speed: nextSpd,
      coach_note: `Оффлайн-коррекция: возврат в ${zMin}–${zMax} уд/мин`,
    };
  }

  if (hr < zMin - 4 && (ctx.stabilization_cooldown_sec || 0) <= 0) {
    const add = hr < zMin - 12 ? step * 2 : step;
    const nextInc = Math.min(maxInc, inc + add);
    const nextSpd = nextInc === inc ? Math.min(ctx.limits?.speedMax ?? 10, Number((spd + 0.3).toFixed(1))) : spd;
    return {
      voice_text: `Пульс ${hr}, пока ниже целевой зоны. Прибавь наклон до ${nextInc}, скорость ${nextSpd}.`,
      action: 'adjust_up',
      suggested_incline: nextInc,
      suggested_speed: nextSpd,
      coach_note: `Оффлайн-коррекция: вход в зону ${zMin}–${zMax}`,
    };
  }

  return {
    voice_text: `Отличный ход, пульс ${hr} точно в зоне жиросжигания. Продолжай в том же темпе.`,
    action: 'praise',
    suggested_incline: inc,
    suggested_speed: spd,
    coach_note: `Стабильно в Зоне FatMax (${zMin}–${zMax})`,
  };
}

function buildOfflineSummary(ctx) {
  return {
    headline: `Тренировка завершена: ${ctx.duration_min} мин`,
    analysis: `Средний пульс ${ctx.avg_hr} уд/мин, в целевой зоне жиросжигания ${ctx.zone_pct}% времени. Расчётный расход ${ctx.total_kcal} ккал (около ${ctx.fat_grams} г жира).`,
    next_workout_tip:
      ctx.zone_pct >= 65
        ? 'Отличное попадание в зону. В следующий раз добавьте 3–5 минут к основной части.'
        : 'На старте выходите на рабочий уклон чуть быстрее или корректируйте наклон на 1–2% при выходе из коридора.',
    source: 'offline',
  };
}
