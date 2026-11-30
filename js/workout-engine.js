/**
 * Движок тренировки на дорожке Impulse:
 * - Режим 'free': свободное удержание зоны FatMax
 * - Режим 'program': пошаговая программа (время + наклон + скорость) с предупреждением за 15с и Smart Guard
 * - Таймер стабилизации 90с после смены нагрузки
 */

import {
  classifyHrZone,
  clampNumber,
  computeHeartRateZones,
  computeTreadmillMetrics,
  estimateFatShareByHr,
  HeartRateFilter,
} from './physiology.js?v=5';

export class WorkoutEngine {
  constructor({ getProfile, getApiConfig, audio, coach, onTick, onCoachAdvice, onCoachLoading, onFinish }) {
    this.getProfile = getProfile;
    this.getApiConfig = getApiConfig;
    this.audio = audio;
    this.coach = coach;
    this.onTick = onTick;
    this.onCoachAdvice = onCoachAdvice;
    this.onCoachLoading = onCoachLoading;
    this.onFinish = onFinish;

    this.hrFilter = new HeartRateFilter();
    this.ticker = null;
    this.resetState();
  }

  resetState() {
    const profile = this.getProfile();
    this.status = 'idle'; // 'idle' | 'running' | 'paused'
    this.mode = 'free'; // 'free' | 'program'
    this.program = null;
    this.stepIndex = 0;
    this.stepElapsedSec = 0;
    this.stepWarned15s = false;
    this.stepWarned3s = false;

    this.incline = Number(profile.freeStartIncline) || 4.0;
    this.speed = Number(profile.freeStartSpeed) || 4.0;

    this.elapsedSec = 0;
    this.inZoneSec = 0;
    this.totalKcal = 0;
    this.fatKcal = 0;
    this.hrSum = 0;
    this.hrSamplesCount = 0;
    this.maxHr = 0;
    this.baselineZoneHr = null; // для оценки кардиодрейфа

    this.stabilizationCooldownSec = 0;
    this.outOfZoneStreakSec = 0;
    this.lastAiCallElapsedSec = -999;
    this.lastTickMs = 0;

    this.timeline = []; // { sec, hr, incline, speed }
    this.latestAdvice = null;
    this.hrFilter.reset();
  }

  start({ mode, program = null, startIncline, startSpeed }) {
    this.resetState();
    const profile = this.getProfile();
    this.mode = mode;
    this.program = program;

    if (mode === 'program' && program?.steps?.length > 0) {
      this.stepIndex = 0;
      this.stepElapsedSec = 0;
      this.incline = Number(program.steps[0].incline);
      this.speed = Number(program.steps[0].speed);
    } else {
      this.incline = Number(startIncline ?? profile.freeStartIncline) || 4.0;
      this.speed = Number(startSpeed ?? profile.freeStartSpeed) || 4.0;
    }

    this.status = 'running';
    this.stabilizationCooldownSec = 60;
    this.coach.resetSessionStats();
    this.lastTickMs = Date.now();

    if (this.ticker) clearInterval(this.ticker);
    this.ticker = setInterval(() => this._tick(), 1000);

    this._emitTick();
    this._triggerCoach('WORKOUT_START', { force: true });
  }

  pause() {
    if (this.status !== 'running') return;
    this.status = 'paused';
    this._emitTick();
  }

  resume() {
    if (this.status !== 'paused') return;
    this.status = 'running';
    this.lastTickMs = Date.now();
    this._emitTick();
  }

  async stopAndFinish() {
    if (this.status === 'idle') return null;
    this.status = 'idle';
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }

    const profile = this.getProfile();
    const zones = computeHeartRateZones(profile);
    const avgHr = this.hrSamplesCount > 0 ? Math.round(this.hrSum / this.hrSamplesCount) : 0;
    const zonePct = this.elapsedSec > 0 ? Math.round((this.inZoneSec / this.elapsedSec) * 100) : 0;
    const fatGrams = Math.round((this.fatKcal / 9) * 10) / 10;

    const summaryPayload = {
      mode: this.mode,
      program_name: this.program?.name || 'Свободное жиросжигание',
      duration_min: Math.max(1, Math.round(this.elapsedSec / 60)),
      duration_sec: this.elapsedSec,
      avg_hr: avgHr,
      max_hr: this.maxHr,
      zone_min: zones.zoneMin,
      zone_max: zones.zoneMax,
      zone_pct: zonePct,
      total_kcal: Math.round(this.totalKcal),
      fat_grams: fatGrams,
      ai_calls: this.coach.callCount,
      timeline: this.timeline,
    };

    this.audio.speak('Тренировка завершена. Отличная работа, формирую итоговый разбор.', { cue: 'step' });
    this._emitTick();

    const aiSummary = await this.coach.requestWorkoutSummary(summaryPayload);
    const fullRecord = {
      id: `w_${Date.now()}`,
      createdAt: new Date().toISOString(),
      ...summaryPayload,
      aiSummary,
    };

    this.onFinish?.(fullRecord);
    return fullRecord;
  }

  /**
   * Поступление сырого пульса от BLE или симулятора.
   */
  pushRawHeartRate(rawHr, nowMs = Date.now()) {
    const smoothed = this.hrFilter.push(rawHr, nowMs);
    if (smoothed && this.status !== 'running') {
      this._emitTick();
    }
    return smoothed;
  }

  /**
   * Ручное изменение наклона или скорости (на дорожке Impulse + нажатие кнопки в приложении).
   */
  adjustLoad({ inclineDelta = 0, speedDelta = 0, setIncline = null, setSpeed = null, fromCoach = false }) {
    const profile = this.getProfile();
    const nextInc = setIncline !== null ? Number(setIncline) : this.incline + inclineDelta;
    const nextSpd = setSpeed !== null ? Number(setSpeed) : this.speed + speedDelta;

    const clampedInc = clampNumber(
      Math.round(nextInc / profile.inclineStep) * profile.inclineStep,
      profile.inclineMin,
      profile.inclineMax
    );
    const clampedSpd = clampNumber(
      Math.round(nextSpd * 10) / 10,
      profile.speedMin,
      profile.speedMax
    );

    const changed = clampedInc !== this.incline || clampedSpd !== this.speed;
    this.incline = Number(clampedInc.toFixed(1));
    this.speed = Number(clampedSpd.toFixed(1));

    if (changed) {
      // Включаем 90с окно физиологической адаптации ЧСС
      this.stabilizationCooldownSec = 90;
      this.outOfZoneStreakSec = 0;
      if (fromCoach && this.latestAdvice) {
        this.latestAdvice = { ...this.latestAdvice, applied: true };
        this.onCoachAdvice?.(this.latestAdvice);
      }
    }
    this._emitTick();
  }

  /**
   * Быстрая реакция пользователя: «Легко» / «Тяжело» / «Спросить тренера».
   */
  sendQuickFeedback(kind) {
    if (this.status !== 'running') return;
    const eventMap = {
      easy: 'USER_EASY',
      hard: 'USER_HARD',
      ask: 'USER_ASK',
    };
    this._triggerCoach(eventMap[kind] || 'USER_ASK', { force: true });
  }

  _tick() {
    if (this.status !== 'running') return;

    const now = Date.now();
    const dt = Math.max(1, Math.min(3, Math.round((now - this.lastTickMs) / 1000)));
    this.lastTickMs = now;

    const profile = this.getProfile();
    const zones = computeHeartRateZones(profile);
    const hrStats = this.hrFilter.getStats(now);
    const hr = hrStats.current;

    for (let s = 0; s < dt; s += 1) {
      this.elapsedSec += 1;
      if (this.stabilizationCooldownSec > 0) {
        this.stabilizationCooldownSec -= 1;
      }

      if (hr > 0) {
        this.hrSum += hr;
        this.hrSamplesCount += 1;
        if (hr > this.maxHr) this.maxHr = hr;
        if (hr >= zones.zoneMin && hr <= zones.zoneMax) {
          this.inZoneSec += 1;
          if (this.baselineZoneHr === null && this.elapsedSec >= 300) {
            this.baselineZoneHr = hrStats.avg60s || hr;
          }
        }
      }

      // Калории по ACSM Walking Equation
      const tm = computeTreadmillMetrics(this.speed, this.incline, profile.weightKg);
      const kcalSec = tm.kcalPerMin / 60;
      this.totalKcal += kcalSec;
      this.fatKcal += kcalSec * estimateFatShareByHr(hr, zones);

      // Логика интервальных шагов
      if (this.mode === 'program' && this.program?.steps?.length > 0) {
        this._advanceProgramSecond();
      }
    }

    // Сохраняем точки для графика каждые 5 секунд
    if (this.timeline.length === 0 || this.elapsedSec - this.timeline[this.timeline.length - 1].sec >= 5) {
      this.timeline.push({
        sec: this.elapsedSec,
        hr,
        incline: this.incline,
        speed: this.speed,
      });
    }

    // Контроль выхода из зоны жиросжигания
    this._evaluateZoneAndCoach(hr, hrStats, zones);
    this._emitTick();
  }

  _advanceProgramSecond() {
    const steps = this.program.steps;
    const currentStep = steps[this.stepIndex];
    if (!currentStep) return;

    this.stepElapsedSec += 1;
    const stepTotalSec = Math.max(10, Math.round(Number(currentStep.durationMin) * 60));
    const remainingSec = stepTotalSec - this.stepElapsedSec;
    const nextStep = steps[this.stepIndex + 1];

    if (nextStep && remainingSec <= 15 && remainingSec > 10 && !this.stepWarned15s) {
      this.stepWarned15s = true;
      this.audio.speak(
        `Через 15 секунд следующий шаг: ${nextStep.label}. Поставь наклон ${nextStep.incline} и скорость ${nextStep.speed}.`,
        { cue: 'countdown' }
      );
    }

    if (remainingSec <= 3 && remainingSec >= 1 && !this.stepWarned3s) {
      this.stepWarned3s = true;
      this.audio.playCue('countdown');
    }

    if (remainingSec <= 0) {
      if (nextStep) {
        this.stepIndex += 1;
        this.stepElapsedSec = 0;
        this.stepWarned15s = false;
        this.stepWarned3s = false;
        this.incline = Number(nextStep.incline);
        this.speed = Number(nextStep.speed);
        this.stabilizationCooldownSec = 90;
        this.outOfZoneStreakSec = 0;

        this.audio.speak(
          `Новый шаг: ${nextStep.label}. Наклон ${this.incline}, скорость ${this.speed}.`,
          { cue: 'step' }
        );
        this._triggerCoach('STEP_CHANGED', { force: false });
      } else {
        // Финал программы
        this.stopAndFinish();
      }
    }
  }

  _evaluateZoneAndCoach(hr, hrStats, zones) {
    const apiConfig = this.getApiConfig();
    const periodicSec = clampNumber(Number(apiConfig.periodicIntervalSec) || 240, 120, 480);

    if (hr > 0 && (hr < zones.zoneMin || hr > zones.zoneMax)) {
      this.outOfZoneStreakSec += 1;
    } else {
      this.outOfZoneStreakSec = 0;
    }

    // 1. Экстренная перегрузка (> highLimit) — предупреждаем даже во время cooldown
    if (hr > zones.highLimit && this.outOfZoneStreakSec >= 20) {
      if (this.elapsedSec - this.lastAiCallElapsedSec >= 60) {
        this._triggerCoach('HR_OVERLOAD', { force: true });
        return;
      }
    }

    // 2. Устойчивый выход из зоны FatMax вне окна адаптации (90с)
    if (
      this.stabilizationCooldownSec <= 0 &&
      this.outOfZoneStreakSec >= 40 &&
      this.elapsedSec - this.lastAiCallElapsedSec >= 90
    ) {
      // Не дёргаем, если пульс уже быстро возвращается к зоне
      const movingTowardZone =
        (hr < zones.zoneMin && hrStats.slope30s >= 2.5) ||
        (hr > zones.zoneMax && hrStats.slope30s <= -2.5);

      if (!movingTowardZone) {
        this._triggerCoach('HR_OUT_OF_ZONE', { force: false });
        return;
      }
    }

    // 3. Плановый чек-ин тренера (раз в 4 минуты)
    if (this.elapsedSec >= 90 && this.elapsedSec - this.lastAiCallElapsedSec >= periodicSec) {
      this._triggerCoach('PERIODIC_COACH', { force: false });
    }
  }

  async _triggerCoach(event, { force = false } = {}) {
    if (this.status !== 'running') return;
    if (!force && this.elapsedSec - this.lastAiCallElapsedSec < 45) return;

    this.lastAiCallElapsedSec = this.elapsedSec;
    const profile = this.getProfile();
    const zones = computeHeartRateZones(profile);
    const hrStats = this.hrFilter.getStats(Date.now());
    const tm = computeTreadmillMetrics(this.speed, this.incline, profile.weightKg);

    const currentStep =
      this.mode === 'program' && this.program?.steps?.[this.stepIndex]
        ? this.program.steps[this.stepIndex]
        : null;
    const stepRemainingSec = currentStep
      ? Math.max(0, Math.round(currentStep.durationMin * 60) - this.stepElapsedSec)
      : null;

    const context = {
      event,
      mode: this.mode,
      session_context: profile.sessionContext || 'post_strength',
      weight_kg: profile.weightKg || 108,
      elapsed_min: Math.round((this.elapsedSec / 60) * 10) / 10,
      hr_current: hrStats.current,
      hr_avg_60s: hrStats.avg60s,
      hr_slope_30s: hrStats.slope30s,
      cardio_drift_bpm:
        this.baselineZoneHr && hrStats.avg60s ? hrStats.avg60s - this.baselineZoneHr : 0,
      zone_min: zones.zoneMin,
      zone_max: zones.zoneMax,
      zone_target_mid: zones.targetMid,
      current_incline: this.incline,
      current_speed: this.speed,
      kcal_per_min: Math.round(tm.kcalPerMin * 10) / 10,
      stabilization_cooldown_sec: this.stabilizationCooldownSec,
      current_step: currentStep ? `${currentStep.label} (осталось ${Math.ceil(stepRemainingSec / 60)} мин)` : 'свободный режим',
      limits: {
        inclineStep: profile.inclineStep,
        inclineMin: profile.inclineMin,
        inclineMax: profile.inclineMax,
        speedMin: profile.speedMin,
        speedMax: profile.speedMax,
      },
    };

    this.onCoachLoading?.(true, event);
    let advice = null;
    try {
      advice = await this.coach.requestLiveAdvice(context);
    } finally {
      this.onCoachLoading?.(false, event);
    }
    if (!advice || this.status !== 'running') return;

    const enriched = {
      ...advice,
      event,
      timestamp: new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      applied:
        advice.suggested_incline === this.incline && advice.suggested_speed === this.speed,
    };
    this.latestAdvice = enriched;
    this.onCoachAdvice?.(enriched);

    const cueMap = {
      adjust_up: 'up',
      adjust_down: 'down',
      warning: 'alert',
      praise: null,
      keep: null,
    };
    this.audio.speak(enriched.voice_text, { cue: cueMap[enriched.action] ?? null });
  }

  _emitTick() {
    const profile = this.getProfile();
    const zones = computeHeartRateZones(profile);
    const hrStats = this.hrFilter.getStats(Date.now());
    const tm = computeTreadmillMetrics(this.speed, this.incline, profile.weightKg);
    const zoneInfo = classifyHrZone(hrStats.current, zones);

    const currentStep =
      this.mode === 'program' && this.program?.steps?.[this.stepIndex]
        ? this.program.steps[this.stepIndex]
        : null;
    const nextStep =
      this.mode === 'program' && this.program?.steps?.[this.stepIndex + 1]
        ? this.program.steps[this.stepIndex + 1]
        : null;
    const stepTotalSec = currentStep ? Math.round(Number(currentStep.durationMin) * 60) : 0;
    const stepRemainingSec = currentStep ? Math.max(0, stepTotalSec - this.stepElapsedSec) : 0;

    this.onTick?.({
      status: this.status,
      mode: this.mode,
      elapsedSec: this.elapsedSec,
      inZoneSec: this.inZoneSec,
      zonePct: this.elapsedSec > 0 ? Math.round((this.inZoneSec / this.elapsedSec) * 100) : 0,
      hr: hrStats.current,
      hrStats,
      zones,
      zoneInfo,
      incline: this.incline,
      speed: this.speed,
      kcalPerMin: tm.kcalPerMin,
      kcalPerHour: tm.kcalPerHour,
      totalKcal: Math.round(this.totalKcal),
      fatGrams: Math.round((this.fatKcal / 9) * 10) / 10,
      stabilizationCooldownSec: this.stabilizationCooldownSec,
      currentStep,
      nextStep,
      stepIndex: this.stepIndex,
      stepsTotal: this.program?.steps?.length || 0,
      stepRemainingSec,
      stepTotalSec,
      timeline: this.timeline,
      aiCalls: this.coach.callCount,
      lastModel: this.coach.lastModelUsed,
    });
  }
}
