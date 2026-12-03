/**
 * Движок тренировки на дорожке Impulse (v2.1):
 * - Режимы 'free' и 'program' с предупреждением за 15с и Smart Guard
 * - Таймер стабилизации ЧСС 90с после смены нагрузки
 * - Память последних советов внутри сессии + передача истории прошлых тренировок (прогрессия)
 * - Замер восстановления пульса за 60 секунд после финиша (HRR-60 — маркер ЦНС и готовности к хаммаму)
 */

import {
  classifyHrZone,
  clampNumber,
  computeHeartRateZones,
  computeTreadmillMetrics,
  estimateFatShareByHr,
  HeartRateFilter,
} from './physiology.js?v=8';

export class WorkoutEngine {
  constructor({
    getProfile,
    getApiConfig,
    getHistory,
    audio,
    coach,
    onTick,
    onCoachAdvice,
    onCoachLoading,
    onEnterRecovery,
    onFinish,
  }) {
    this.getProfile = getProfile;
    this.getApiConfig = getApiConfig;
    this.getHistory = getHistory;
    this.audio = audio;
    this.coach = coach;
    this.onTick = onTick;
    this.onCoachAdvice = onCoachAdvice;
    this.onCoachLoading = onCoachLoading;
    this.onEnterRecovery = onEnterRecovery;
    this.onFinish = onFinish;

    this.hrFilter = new HeartRateFilter();
    this.ticker = null;
    this.resetState();
  }

  resetState() {
    const profile = this.getProfile();
    this.status = 'idle'; // 'idle' | 'running' | 'paused' | 'recovery'
    this.mode = 'free'; // 'free' | 'program'
    this.program = null;
    this.stepIndex = 0;
    this.stepElapsedSec = 0;
    this.stepWarned15s = false;
    this.stepWarned3s = false;

    this.incline = Number(profile.freeStartIncline) || 5.0;
    this.speed = Number(profile.freeStartSpeed) || 4.0;

    this.elapsedSec = 0;
    this.inZoneSec = 0;
    this.totalKcal = 0;
    this.fatKcal = 0;
    this.hrSum = 0;
    this.hrSamplesCount = 0;
    this.inclineSum = 0;
    this.speedSum = 0;
    this.maxHr = 0;
    this.baselineZoneHr = null;

    this.stabilizationCooldownSec = 0;
    this.outOfZoneStreakSec = 0;
    this.lastAiCallElapsedSec = -999;
    this.lastTickMs = 0;

    // Фаза замера восстановления HRR-60
    this.recoveryRemainingSec = 0;
    this.hrAtStop = 0;
    this.finalizing = false;

    this.timeline = []; // { sec, hr, incline, speed }
    this.recentAdvices = []; // последние 3 реплики ИИ за текущую тренировку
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
      this.incline = Number(startIncline ?? profile.freeStartIncline) || 5.0;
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

  /**
   * Нажатие «Завершить»: если есть сигнал пульса — запускает 60-сек замер HRR-60,
   * иначе сразу сохраняет тренировку.
   */
  async stopAndFinish() {
    if (this.status === 'idle' || this.finalizing) return null;
    if (this.status === 'recovery') {
      return this.skipRecoveryAndFinalize();
    }

    const currentHr = this.hrFilter.getStats(Date.now()).current;
    if (currentHr > 0 && this.elapsedSec >= 30) {
      this.status = 'recovery';
      this.recoveryRemainingSec = 60;
      this.hrAtStop = currentHr;
      this.incline = 0.0;
      this.speed = 1.5;
      this.lastTickMs = Date.now();

      if (!this.ticker) {
        this.ticker = setInterval(() => this._tick(), 1000);
      }

      this.onEnterRecovery?.();
      this.audio.speak(
        `Основная часть завершена, пульс ${currentHr}. Останови дорожку или иди очень медленно — замеряю восстановление пульса за шестьдесят секунд.`,
        { cue: 'step' }
      );
      this._emitTick();
      return null;
    }

    return this._finalizeWorkout({ skippedRecovery: true });
  }

  async skipRecoveryAndFinalize() {
    if (this.status !== 'recovery' || this.finalizing) return null;
    return this._finalizeWorkout({ skippedRecovery: true });
  }

  async _finalizeWorkout({ skippedRecovery = false } = {}) {
    if (this.finalizing) return null;
    this.finalizing = true;
    this.status = 'idle';
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }

    const profile = this.getProfile();
    const zones = computeHeartRateZones(profile);
    const currentHr = this.hrFilter.getStats(Date.now()).current;

    const avgHr = this.hrSamplesCount > 0 ? Math.round(this.hrSum / this.hrSamplesCount) : 0;
    const avgIncline = this.elapsedSec > 0 ? Math.round((this.inclineSum / this.elapsedSec) * 10) / 10 : this.incline;
    const avgSpeed = this.elapsedSec > 0 ? Math.round((this.speedSum / this.elapsedSec) * 10) / 10 : this.speed;
    const zonePct = this.elapsedSec > 0 ? Math.round((this.inZoneSec / this.elapsedSec) * 100) : 0;
    const fatGrams = Math.round((this.fatKcal / 9) * 10) / 10;

    let hrr60 = null;
    let hrrVerdict = null;
    if (!skippedRecovery && this.hrAtStop > 0 && currentHr > 0) {
      hrr60 = Math.max(0, this.hrAtStop - currentHr);
      hrrVerdict = classifyHrr60(hrr60);
    }

    const pastWorkouts = this._buildPastWorkoutsSummary();

    const summaryPayload = {
      mode: this.mode,
      session_context: profile.sessionContext || 'post_strength',
      program_name: this.program?.name || 'Свободное жиросжигание',
      duration_min: Math.max(1, Math.round(this.elapsedSec / 60)),
      duration_sec: this.elapsedSec,
      avg_hr: avgHr,
      max_hr: this.maxHr,
      avg_incline: avgIncline,
      avg_speed: avgSpeed,
      zone_min: zones.zoneMin,
      zone_max: zones.zoneMax,
      zone_pct: zonePct,
      total_kcal: Math.round(this.totalKcal),
      fat_grams: fatGrams,
      hr_at_stop: this.hrAtStop || null,
      hr_after_60s: !skippedRecovery && currentHr > 0 ? currentHr : null,
      hrr_60: hrr60,
      hrr_verdict: hrrVerdict,
      past_workouts: pastWorkouts,
      ai_calls: this.coach.callCount,
    };

    const spokenEnd = hrr60 !== null
      ? `Замер окончен. Пульс снизился на ${hrr60} ударов. Формирую отчёт.`
      : 'Тренировка сохранена, формирую итоговый разбор.';
    this.audio.speak(spokenEnd, { cue: 'step' });
    this._emitTick();

    const aiSummary = await this.coach.requestWorkoutSummary(summaryPayload);
    const fullRecord = {
      id: `w_${Date.now()}`,
      createdAt: new Date().toISOString(),
      ...summaryPayload,
      timeline: this.timeline,
      aiSummary,
    };

    this.finalizing = false;
    this.onFinish?.(fullRecord);
    return fullRecord;
  }

  pushRawHeartRate(rawHr, nowMs = Date.now()) {
    const smoothed = this.hrFilter.push(rawHr, nowMs);
    if (smoothed && this.status !== 'running') {
      this._emitTick();
    }
    return smoothed;
  }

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

    if (changed && this.status === 'running') {
      this.stabilizationCooldownSec = 90;
      this.outOfZoneStreakSec = 0;
      if (fromCoach && this.latestAdvice) {
        this.latestAdvice = { ...this.latestAdvice, applied: true };
        this.onCoachAdvice?.(this.latestAdvice);
      }
    }
    this._emitTick();
  }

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
    if (this.status === 'recovery') {
      this._tickRecovery();
      return;
    }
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
      this.inclineSum += this.incline;
      this.speedSum += this.speed;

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

      const tm = computeTreadmillMetrics(this.speed, this.incline, profile.weightKg);
      const kcalSec = tm.kcalPerMin / 60;
      this.totalKcal += kcalSec;
      this.fatKcal += kcalSec * estimateFatShareByHr(hr, zones);

      if (this.mode === 'program' && this.program?.steps?.length > 0) {
        this._advanceProgramSecond();
      }
    }

    if (this.timeline.length === 0 || this.elapsedSec - this.timeline[this.timeline.length - 1].sec >= 5) {
      this.timeline.push({
        sec: this.elapsedSec,
        hr,
        incline: this.incline,
        speed: this.speed,
      });
    }

    this._evaluateZoneAndCoach(hr, hrStats, zones);
    this._emitTick();
  }

  _tickRecovery() {
    const now = Date.now();
    const dt = Math.max(1, Math.min(3, Math.round((now - this.lastTickMs) / 1000)));
    this.lastTickMs = now;

    this.recoveryRemainingSec = Math.max(0, this.recoveryRemainingSec - dt);
    this._emitTick();

    if (this.recoveryRemainingSec <= 0) {
      this._finalizeWorkout({ skippedRecovery: false });
    }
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

    if (hr > zones.highLimit && this.outOfZoneStreakSec >= 20) {
      if (this.elapsedSec - this.lastAiCallElapsedSec >= 60) {
        this._triggerCoach('HR_OVERLOAD', { force: true });
        return;
      }
    }

    if (
      this.stabilizationCooldownSec <= 0 &&
      this.outOfZoneStreakSec >= 40 &&
      this.elapsedSec - this.lastAiCallElapsedSec >= 90
    ) {
      const movingTowardZone =
        (hr < zones.zoneMin && hrStats.slope30s >= 2.5) ||
        (hr > zones.zoneMax && hrStats.slope30s <= -2.5);

      if (!movingTowardZone) {
        this._triggerCoach('HR_OUT_OF_ZONE', { force: false });
        return;
      }
    }

    if (this.elapsedSec >= 90 && this.elapsedSec - this.lastAiCallElapsedSec >= periodicSec) {
      this._triggerCoach('PERIODIC_COACH', { force: false });
    }
  }

  _buildPastWorkoutsSummary() {
    const list = this.getHistory ? this.getHistory() : [];
    return (list || []).slice(0, 4).map((w) => ({
      date: String(w.createdAt || '').slice(0, 10),
      duration_min: w.duration_min,
      avg_hr: w.avg_hr,
      avg_incline: w.avg_incline ?? null,
      avg_speed: w.avg_speed ?? null,
      zone_pct: w.zone_pct,
      hrr_60: w.hrr_60 ?? null,
    }));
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
      recent_session_advices: this.recentAdvices,
      past_workouts: this._buildPastWorkoutsSummary(),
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

    // Запоминаем последние 3 реплики, чтобы ИИ не повторялся внутри тренировки
    this.recentAdvices = [
      ...this.recentAdvices.slice(-2),
      {
        at_min: context.elapsed_min,
        action: enriched.action,
        incline: enriched.suggested_incline,
        speed: enriched.suggested_speed,
        said: enriched.voice_text,
      },
    ];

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
      recoveryRemainingSec: this.recoveryRemainingSec,
      hrAtStop: this.hrAtStop,
      hrrLiveDrop: this.status === 'recovery' && this.hrAtStop > 0 && hrStats.current > 0
        ? this.hrAtStop - hrStats.current
        : 0,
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

export function classifyHrr60(dropBpm) {
  if (dropBpm >= 20) {
    return 'Отличное восстановление ЦНС (≥20 уд/мин — в хаммам можно)';
  }
  if (dropBpm >= 13) {
    return 'Нормальное восстановление (13–19 уд/мин — пейте воду, парная умеренно)';
  }
  return 'Замедленное восстановление (<13 уд/мин — утомление ЦНС или дефицит воды, хаммам лучше отложить)';
}
