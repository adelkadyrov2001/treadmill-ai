/**
 * Точка входа UI, тактильного отклика, анализатора PICOOC и персонального био-профиля (v2.0).
 */

import { AudioWakeManager } from './audio-wake.js?v=8';
import { BleHeartRateClient } from './ble-hr.js?v=8';
import { drawHeartRateChart } from './chart.js?v=8';
import { GeminiCoachClient } from './gemini-coach.js?v=8';
import { computeHeartRateZones } from './physiology.js?v=8';
import {
  compressImageToBase64,
  computeBodyCompBreakdown,
  drawWeightChart,
} from './picooc.js?v=8';
import {
  addPicoocRecord,
  appendHistoryRecord,
  clearHistory,
  deletePicoocRecord,
  exportAllData,
  importAllData,
  loadApiConfig,
  loadHistory,
  loadPicoocRecords,
  loadProfile,
  loadPrograms,
  saveApiConfig,
  saveLastBleInfo,
  saveProfile,
  savePrograms,
} from './storage.js?v=8';
import { WorkoutEngine } from './workout-engine.js?v=8';

let profile = loadProfile();
let apiConfig = loadApiConfig();
let programs = loadPrograms();
let history = loadHistory();
let picoocRecords = loadPicoocRecords();
let selectedMode = 'free';
let selectedProgramId = programs[0]?.id || null;
let builderSteps = [];
let latestCoachAdvice = null;
let toastTimer = null;
let activeFeedbackBtn = null;

const $ = (id) => document.getElementById(id);

const audio = new AudioWakeManager();
audio.setPreferences(profile);

const coach = new GeminiCoachClient(() => apiConfig, () => profile);

const ble = new BleHeartRateClient({
  onHeartRate: (hr, ts) => {
    pulseHeartIcon();
    engine.pushRawHeartRate(hr, ts);
  },
  onStatusChange: (state, msg) => {
    updateBleStatusUI(state, msg);
  },
  onError: (msg) => {
    $('bleCard').classList.remove('hidden');
    $('bleHintMsg').textContent = 'Подключение не выполнено';
    const box = $('bleErrorBox');
    box.textContent = msg;
    box.classList.remove('hidden');
  },
});

const engine = new WorkoutEngine({
  getProfile: () => profile,
  getApiConfig: () => apiConfig,
  getHistory: () => history,
  audio,
  coach,
  onTick: (snapshot) => renderWorkoutTick(snapshot),
  onCoachAdvice: (advice) => renderCoachAdvice(advice),
  onCoachLoading: (isLoading) => {
    $('coachThinkingBadge').classList.toggle('hidden', !isLoading);
    if (!isLoading && activeFeedbackBtn) {
      activeFeedbackBtn.classList.remove('is-loading');
      activeFeedbackBtn = null;
    }
  },
  onEnterRecovery: () => {
    ble.setDemoLoad({ incline: 0, speed: 1.5, weightKg: profile.weightKg });
    showToast('⏱ Замер восстановления ЧСС (60 сек)…');
  },
  onFinish: (record) => {
    audio.releaseWakeLock();
    history = appendHistoryRecord(record);
    renderHistoryList();
    renderSummary(record);
    showToast('✓ Тренировка сохранена в историю');
  },
});

function init() {
  bindTactileFeedback();
  bindNavigation();
  bindBleControls();
  bindWorkoutControls();
  bindPicoocControls();
  bindProgramBuilder();
  bindSettingsControls();
  bindHistoryControls();

  syncSessionContextUI();
  renderProgramsList();
  renderBuilderSteps();
  renderHistoryList();
  renderPicoocAll();
  populateSettingsForm();
  updateSelectedProgramUI();
  renderWorkoutTick(buildIdleSnapshot());

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      audio.reacquireWakeLockIfNeeded();
    }
  });
}

function bindTactileFeedback() {
  const selector = '.btn, .seg-btn, .nav-btn, .ble-pill';

  const triggerPress = (e) => {
    const el = e.target.closest(selector);
    if (!el || el.disabled || el.classList.contains('is-loading')) return;

    el.classList.add('is-pressed');
    clearTimeout(el._pressTimer);
    el._pressTimer = setTimeout(() => {
      el.classList.remove('is-pressed');
    }, 160);

    audio.unlockSync();
    audio.playTapTick();
  };

  if ('PointerEvent' in window) {
    document.addEventListener('pointerdown', triggerPress, { passive: true });
  } else {
    document.addEventListener('touchstart', triggerPress, { passive: true });
  }
}

function showToast(text) {
  const el = $('appToast');
  if (!el) return;
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('show');
  }, 1900);
}

function popElement(id) {
  const el = $(id);
  if (!el) return;
  el.classList.remove('val-pop');
  void el.offsetWidth;
  el.classList.add('val-pop');
  clearTimeout(el._popTimer);
  el._popTimer = setTimeout(() => {
    el.classList.remove('val-pop');
  }, 180);
}

function pulseHeartIcon() {
  const dot = $('heartBeatDot');
  if (!dot) return;
  dot.classList.add('beat');
  clearTimeout(dot._beatTimer);
  dot._beatTimer = setTimeout(() => {
    dot.classList.remove('beat');
  }, 180);
}

function buildIdleSnapshot() {
  const zones = computeHeartRateZones(profile);
  return {
    status: 'idle',
    mode: selectedMode,
    elapsedSec: 0,
    inZoneSec: 0,
    zonePct: 0,
    hr: 0,
    hrStats: { current: 0, avg15s: 0, avg60s: 0, avg3m: 0, slope30s: 0 },
    zones,
    zoneInfo: { code: 'none', label: 'Нет сигнала', color: 'muted' },
    incline: profile.freeStartIncline,
    speed: profile.freeStartSpeed,
    kcalPerMin: 0,
    kcalPerHour: 0,
    totalKcal: 0,
    fatGrams: 0,
    stabilizationCooldownSec: 0,
    currentStep: null,
    nextStep: null,
    stepIndex: 0,
    stepsTotal: 0,
    stepRemainingSec: 0,
    stepTotalSec: 0,
    timeline: [],
    aiCalls: 0,
  };
}

function bindNavigation() {
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === target));
      if (target === 'tab-picooc') {
        requestAnimationFrame(() => drawWeightChart($('picoocChartCanvas'), picoocRecords));
      } else if (target === 'tab-workout') {
        requestAnimationFrame(() => drawHeartRateChart($('hrChartCanvas'), engine.timeline, computeHeartRateZones(profile)));
      }
    });
  });
}

function bindBleControls() {
  $('bleStatusPill').addEventListener('click', () => {
    const workoutTab = $('tab-workout');
    if (!workoutTab.classList.contains('active')) {
      document.querySelector('[data-tab="tab-workout"]')?.click();
    }
    $('bleCard').classList.toggle('hidden');
  });

  $('btnConnectBle').addEventListener('click', async () => {
    audio.unlockSync();
    $('bleErrorBox').classList.add('hidden');
    const btn = $('btnConnectBle');
    btn.classList.add('is-loading');
    const broad = $('chkBroadBle').checked;
    try {
      const info = await ble.connectBle(broad);
      saveLastBleInfo(info);
      $('bleHintMsg').textContent = 'Сигнал пульса подключён.';
      showToast(`✓ Подключён: ${info.name}`);
      setTimeout(() => {
        $('bleCard').classList.add('hidden');
      }, 500);
    } catch {
      // показано в onError
    } finally {
      btn.classList.remove('is-loading');
    }
  });

  $('btnToggleDemo').addEventListener('click', () => {
    audio.unlockSync();
    $('bleErrorBox').classList.add('hidden');
    ble.startDemo({
      incline: engine.incline,
      speed: engine.speed,
      restingHr: profile.restingHr,
      age: profile.age,
      weightKg: profile.weightKg,
    });
    $('bleHintMsg').textContent = 'Демо-режим активен (нажмите на статус сверху для отключения).';
    showToast('✓ Включён симулятор Демо-пульса');
    setTimeout(() => {
      $('bleCard').classList.add('hidden');
    }, 450);
  });

  $('btnDisconnectBle').addEventListener('click', () => {
    ble.disconnect();
    $('bleErrorBox').classList.add('hidden');
    $('bleHintMsg').textContent = 'На Mi Band 10: Настройки → Делиться пульсом.';
    showToast('Датчик отключён');
  });
}

function updateBleStatusUI(state, msg) {
  const pill = $('bleStatusPill');
  pill.textContent = msg;
  pill.className = 'ble-pill';
  if (state === 'connected') pill.classList.add('connected');
  else if (state === 'demo') pill.classList.add('demo');
  else if (state === 'reconnecting' || state === 'connecting' || state === 'searching') {
    pill.classList.add('reconnecting');
  }

  const active = state === 'connected' || state === 'demo' || state === 'reconnecting';
  $('btnDisconnectBle').classList.toggle('hidden', !active);
  if (state === 'disconnected' && !ble.manualDisconnect) {
    $('bleCard').classList.remove('hidden');
  }
}

function syncSessionContextUI() {
  const ctx = profile.sessionContext || 'post_strength';
  ['ctxPostStrengthBtn', 'ctxCardioOnlyBtn', 'ctxPreSaunaBtn'].forEach((id) => {
    const el = $(id);
    el.classList.toggle('active', el.dataset.ctx === ctx);
  });
}

function bindWorkoutControls() {
  const ctxLabels = {
    post_strength: 'Режим: После силовой (бережём ЦНС)',
    cardio_only: 'Режим: Отдельное кардио',
    pre_sauna: 'Режим: Перед хаммамом (контроль воды)',
  };

  ['ctxPostStrengthBtn', 'ctxCardioOnlyBtn', 'ctxPreSaunaBtn'].forEach((id) => {
    $(id).addEventListener('click', () => {
      const nextCtx = $(id).dataset.ctx;
      profile.sessionContext = nextCtx;
      saveProfile(profile);
      syncSessionContextUI();
      showToast(`✓ ${ctxLabels[nextCtx]}`);
    });
  });

  $('modeFreeBtn').addEventListener('click', () => {
    selectedMode = 'free';
    $('modeFreeBtn').classList.add('active');
    $('modeProgramBtn').classList.remove('active');
    $('selectedProgramBox').classList.add('hidden');
  });

  $('modeProgramBtn').addEventListener('click', () => {
    selectedMode = 'program';
    $('modeProgramBtn').classList.add('active');
    $('modeFreeBtn').classList.remove('active');
    $('selectedProgramBox').classList.remove('hidden');
    updateSelectedProgramUI();
  });

  $('btnStartWorkout').addEventListener('click', async () => {
    await audio.unlockAndKeepAwake(profile.keepScreenAwake, { warmupSpeech: true });
    $('summaryCard').classList.add('hidden');
    $('bleCard').classList.add('hidden');

    const program = selectedMode === 'program'
      ? programs.find((p) => p.id === selectedProgramId) || programs[0]
      : null;

    engine.start({
      mode: selectedMode,
      program,
      startIncline: profile.freeStartIncline,
      startSpeed: profile.freeStartSpeed,
    });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed, weightKg: profile.weightKg });
    showToast('▶ Тренировка запущена');
  });

  $('btnPauseWorkout').addEventListener('click', () => {
    if (engine.status === 'running') {
      engine.pause();
      $('btnPauseWorkout').textContent = 'Продолжить';
      showToast('⏸ Пауза');
    } else if (engine.status === 'paused') {
      engine.resume();
      $('btnPauseWorkout').textContent = 'Пауза';
      showToast('▶ Продолжаем');
    }
  });

  $('btnStopWorkout').addEventListener('click', async () => {
    const btn = $('btnStopWorkout');
    btn.classList.add('is-loading');
    try {
      await engine.stopAndFinish();
    } finally {
      btn.classList.remove('is-loading');
    }
  });

  $('btnSkipRecovery').addEventListener('click', async () => {
    const btn = $('btnSkipRecovery');
    btn.classList.add('is-loading');
    try {
      await engine.skipRecoveryAndFinalize();
    } finally {
      btn.classList.remove('is-loading');
    }
  });

  $('btnIncMinus').addEventListener('click', () => {
    engine.adjustLoad({ inclineDelta: -profile.inclineStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
    popElement('inclineValue');
    showToast(`Наклон: ${engine.incline.toFixed(1)}%`);
  });
  $('btnIncPlus').addEventListener('click', () => {
    engine.adjustLoad({ inclineDelta: profile.inclineStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
    popElement('inclineValue');
    showToast(`Наклон: ${engine.incline.toFixed(1)}%`);
  });
  $('btnSpdMinus').addEventListener('click', () => {
    engine.adjustLoad({ speedDelta: -profile.speedStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
    popElement('speedValue');
    showToast(`Скорость: ${engine.speed.toFixed(1)} км/ч`);
  });
  $('btnSpdPlus').addEventListener('click', () => {
    engine.adjustLoad({ speedDelta: profile.speedStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
    popElement('speedValue');
    showToast(`Скорость: ${engine.speed.toFixed(1)} км/ч`);
  });

  $('btnApplyCoach').addEventListener('click', () => {
    if (!latestCoachAdvice) return;
    engine.adjustLoad({
      setIncline: latestCoachAdvice.suggested_incline,
      setSpeed: latestCoachAdvice.suggested_speed,
      fromCoach: true,
    });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
    popElement('inclineValue');
    popElement('speedValue');
    showToast(`✓ Принято: ${engine.incline}% • ${engine.speed} км/ч`);
  });

  const bindFeedback = (id, kind, label) => {
    $(id).addEventListener('click', () => {
      const btn = $(id);
      activeFeedbackBtn = btn;
      btn.classList.add('is-loading');
      showToast(`⏳ ${label} — запрос к тренеру…`);
      engine.sendQuickFeedback(kind);
    });
  };
  bindFeedback('btnFeedbackEasy', 'easy', 'Легко');
  bindFeedback('btnFeedbackHard', 'hard', 'Тяжело');
  bindFeedback('btnFeedbackAsk', 'ask', 'Анализ пульса');

  $('btnCloseSummary').addEventListener('click', () => {
    $('summaryCard').classList.add('hidden');
  });
}

function renderWorkoutTick(s) {
  const isRunningOrPaused = s.status === 'running' || s.status === 'paused';
  const isRecovery = s.status === 'recovery';
  const isActive = isRunningOrPaused || isRecovery;

  $('modeSelectorBox').classList.toggle('hidden', isActive);
  $('btnStartWorkout').classList.toggle('hidden', isActive);
  $('btnPauseWorkout').classList.toggle('hidden', !isRunningOrPaused);
  $('btnStopWorkout').classList.toggle('hidden', !isRunningOrPaused);
  if (s.status === 'running') $('btnPauseWorkout').textContent = 'Пауза';

  $('recoveryBanner').classList.toggle('hidden', !isRecovery);
  if (isRecovery) {
    $('recoveryTimer').textContent = formatMMSS(s.recoveryRemainingSec || 0);
    const drop = s.hrrLiveDrop || 0;
    const sign = drop > 0 ? '−' : '+';
    $('recoveryDropLabel').textContent =
      s.hr > 0 && s.hrAtStop > 0
        ? `Финиш: ${s.hrAtStop} → Сейчас: ${s.hr} (${sign}${Math.abs(drop)} уд/мин)`
        : 'Остановитесь и дышите спокойно…';
  }

  $('btnFeedbackEasy').disabled = s.status !== 'running';
  $('btnFeedbackHard').disabled = s.status !== 'running';
  $('btnFeedbackAsk').disabled = s.status !== 'running';

  $('hrHeroCard').dataset.zone = s.zoneInfo.color;
  $('heroWeightTag').textContent = String(profile.weightKg);

  $('hrValue').textContent = s.hr > 0 ? String(s.hr) : '--';
  const slope = s.hrStats?.slope30s || 0;
  if (s.hr > 0) {
    const arrow = slope >= 1.5 ? '↗ растёт' : slope <= -1.5 ? '↘ снижается' : '→ ровно';
    $('hrSlope').textContent = `Тренд 30с: ${slope > 0 ? '+' : ''}${slope} (${arrow})`;
  } else {
    $('hrSlope').textContent = 'Ожидание сигнала ЧСС';
  }

  const badge = $('zoneBadge');
  badge.textContent = s.zoneInfo.label;
  badge.className = `zone-badge ${s.zoneInfo.color}`;

  $('zoneLowLabel').textContent = String(s.zones.warmMin);
  $('zoneRangeLabel').textContent = `Зона 2: ${s.zones.zoneMin}–${s.zones.zoneMax}`;
  $('zoneHighLabel').textContent = String(s.zones.highLimit);

  const scaleMin = s.zones.warmMin - 12;
  const scaleMax = s.zones.highLimit + 12;
  const pct = s.hr > 0
    ? Math.min(98, Math.max(2, ((s.hr - scaleMin) / Math.max(20, scaleMax - scaleMin)) * 100))
    : 0;
  $('zonePointer').style.left = `${pct}%`;

  const stabEl = $('stabilizationBadge');
  if (isActive && s.stabilizationCooldownSec > 0) {
    stabEl.classList.remove('hidden');
    stabEl.textContent = `Адаптация ЧСС после смены нагрузки: ${s.stabilizationCooldownSec}с`;
  } else {
    stabEl.classList.add('hidden');
  }

  const showStep = isActive && s.mode === 'program' && s.currentStep;
  $('stepBanner').classList.toggle('hidden', !showStep);
  if (showStep) {
    $('stepCounter').textContent = `${s.stepIndex + 1}/${s.stepsTotal}`;
    $('stepLabel').textContent = `${s.currentStep.label} (${s.currentStep.incline}% / ${s.currentStep.speed} км/ч)`;
    $('stepRemaining').textContent = formatMMSS(s.stepRemainingSec);
    const doneRatio = s.stepTotalSec > 0
      ? Math.min(100, Math.max(0, ((s.stepTotalSec - s.stepRemainingSec) / s.stepTotalSec) * 100))
      : 0;
    $('stepProgressFill').style.width = `${doneRatio}%`;
    $('nextStepPreview').textContent = s.nextStep
      ? `Далее: ${s.nextStep.label} — ${s.nextStep.durationMin} мин (${s.nextStep.incline}% / ${s.nextStep.speed})`
      : 'Финальный шаг программы';
  }

  $('inclineValue').textContent = `${s.incline.toFixed(1)}%`;
  $('speedValue').textContent = `${s.speed.toFixed(1)}`;
  $('elapsedTime').textContent = formatMMSS(s.elapsedSec);
  $('totalKcal').textContent = String(s.totalKcal);
  $('fatGrams').textContent = `${s.fatGrams.toFixed(1)} г`;
  $('kcalPerHour').textContent = String(Math.round(s.kcalPerHour));
  $('zonePct').textContent = `${s.zonePct}%`;
  $('aiCallCount').textContent = String(s.aiCalls);

  drawHeartRateChart($('hrChartCanvas'), s.timeline, s.zones);
}

function renderCoachAdvice(advice) {
  latestCoachAdvice = advice;
  const card = $('coachCard');
  card.className = `card coach-card ${advice.action} coach-flash`;
  setTimeout(() => card.classList.remove('coach-flash'), 650);

  $('coachVoiceText').textContent = advice.voice_text;
  $('coachTimestamp').textContent = advice.timestamp;

  const srcText = advice.source?.startsWith('offline')
    ? 'Оффлайн-тренер'
    : `${advice.source}`;
  $('coachMeta').textContent = `${advice.coach_note} • ${srcText}`;

  const needsApply =
    !advice.applied &&
    (advice.suggested_incline !== engine.incline || advice.suggested_speed !== engine.speed);

  const btnApply = $('btnApplyCoach');
  btnApply.classList.toggle('hidden', !needsApply);
  if (needsApply) {
    btnApply.textContent = `Я поставил: Наклон ${advice.suggested_incline}% • Скор ${advice.suggested_speed}`;
  }
}

function renderSummary(record) {
  $('summaryCard').classList.remove('hidden');
  $('summaryHeadline').textContent = record.aiSummary?.headline || 'Тренировка завершена';
  const hrrBadge = $('summaryHrrBadge');
  if (record.hrr_60 != null) {
    hrrBadge.classList.remove('hidden');
    hrrBadge.textContent = `Восстановление за 60с (HRR-60): −${record.hrr_60} уд/мин • ${record.hrr_verdict || ''}`;
  } else {
    hrrBadge.classList.add('hidden');
  }
  $('summaryAnalysis').textContent = record.aiSummary?.analysis || '';
  $('summaryTip').textContent = record.aiSummary?.next_workout_tip || '';
}

function updateSelectedProgramUI() {
  const prog = programs.find((p) => p.id === selectedProgramId) || programs[0];
  if (prog) {
    selectedProgramId = prog.id;
    $('activeProgramLabel').textContent = prog.name;
  }
}

/* ---------- УМНЫЕ ВЕСЫ PICOOC ---------- */
function bindPicoocControls() {
  $('inpManDate').value = new Date().toISOString().slice(0, 10);

  $('btnUploadPicooc').addEventListener('click', () => {
    $('inpPicoocFile').value = '';
    $('inpPicoocFile').click();
  });

  $('inpPicoocFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const btn = $('btnUploadPicooc');
    const statusEl = $('picoocUploadStatus');
    btn.classList.add('is-loading');
    statusEl.textContent = 'Сжатие скриншота и отправка в Gemini Vision…';
    statusEl.style.color = '#8b9bb4';
    showToast('⏳ Разбор скриншота PICOOC…');

    try {
      const img = await compressImageToBase64(file, 1280, 0.84);
      const preview = $('picoocPreviewImg');
      preview.src = img.previewUrl;
      preview.classList.remove('hidden');

      const aiRes = await coach.analyzePicoocImage({
        base64Data: img.base64Data,
        mimeType: img.mimeType,
        previousRecords: picoocRecords,
        profile,
      });

      const weight = Number(aiRes.weight_kg);
      if (!Number.isFinite(weight) || weight < 35 || weight > 250) {
        throw new Error('На скриншоте не найден корректный вес тела.');
      }

      const newRec = {
        id: `picooc_${Date.now()}`,
        measuredDate: aiRes.measured_date || new Date().toISOString().slice(0, 10),
        weightKg: Math.round(weight * 10) / 10,
        bodyFatPct: aiRes.body_fat_pct > 0 ? Math.round(aiRes.body_fat_pct * 10) / 10 : null,
        waterPct: aiRes.water_pct > 0 ? Math.round(aiRes.water_pct * 10) / 10 : null,
        muscleMassKg: aiRes.muscle_mass_kg > 0 ? Math.round(aiRes.muscle_mass_kg * 10) / 10 : null,
        visceralFat: aiRes.visceral_fat > 0 ? aiRes.visceral_fat : null,
        bmrKcal: aiRes.bmr_kcal > 0 ? Math.round(aiRes.bmr_kcal) : null,
        bmi: aiRes.bmi > 0 ? Math.round(aiRes.bmi * 10) / 10 : null,
        note: `Скриншот PICOOC (${aiRes.source})`,
        verdict: aiRes.water_vs_fat_verdict || '',
        details: aiRes.detailed_analysis || '',
        plan: aiRes.action_plan_3days || '',
      };

      picoocRecords = addPicoocRecord(newRec);
      applyWeightToProfile(newRec.weightKg);
      renderPicoocAll();

      $('picoocAiResultCard').classList.remove('hidden');
      $('picoocAiVerdict').textContent = aiRes.water_vs_fat_verdict;
      $('picoocAiDetails').textContent = aiRes.detailed_analysis;
      $('picoocAiPlan').textContent = `План: ${aiRes.action_plan_3days}`;

      statusEl.textContent = `✓ Распознано (${aiRes.source}): ${newRec.weightKg} кг • Вес дорожки обновлён`;
      statusEl.style.color = '#6ee7b7';
      showToast(`✓ PICOOC: ${newRec.weightKg} кг сохранено`);
    } catch (err) {
      statusEl.textContent = `✕ ${err?.message || err}`;
      statusEl.style.color = '#fca5a5';
    } finally {
      btn.classList.remove('is-loading');
    }
  });

  $('btnToggleManualPicooc').addEventListener('click', () => {
    $('manualPicoocForm').classList.toggle('hidden');
  });

  $('btnSaveManualPicooc').addEventListener('click', () => {
    const w = Number($('inpManWeight').value);
    if (!Number.isFinite(w) || w < 35 || w > 240) {
      showToast('Укажите корректный вес в кг');
      return;
    }
    const fat = Number($('inpManFat').value);
    const water = Number($('inpManWater').value);
    const rec = {
      id: `picooc_man_${Date.now()}`,
      measuredDate: $('inpManDate').value || new Date().toISOString().slice(0, 10),
      weightKg: Math.round(w * 10) / 10,
      bodyFatPct: fat > 0 ? Math.round(fat * 10) / 10 : null,
      waterPct: water > 0 ? Math.round(water * 10) / 10 : null,
      muscleMassKg: null,
      visceralFat: null,
      bmrKcal: null,
      bmi: Math.round((w / Math.pow((profile.heightCm || 182) / 100, 2)) * 10) / 10,
      note: ($('inpManNote').value || '').trim() || 'Ручной замер',
      verdict: '',
    };

    picoocRecords = addPicoocRecord(rec);
    applyWeightToProfile(rec.weightKg);
    $('inpManWeight').value = '';
    $('inpManNote').value = '';
    $('manualPicoocForm').classList.add('hidden');
    renderPicoocAll();
    showToast(`✓ Вес ${rec.weightKg} кг сохранён`);
  });
}

function applyWeightToProfile(newWeightKg) {
  profile.weightKg = Number(newWeightKg);
  saveProfile(profile);
  $('inpWeight').value = profile.weightKg;
  $('heroWeightTag').textContent = String(profile.weightKg);
}

function renderPicoocAll() {
  const latest = picoocRecords[0] || null;
  const prev = picoocRecords[1] || null;

  if (latest) {
    const comp = computeBodyCompBreakdown(latest, prev);
    $('picoocLatestDate').textContent = latest.measuredDate || '—';
    $('picoocHeroWeight').textContent = Number(latest.weightKg).toFixed(1);

    if (comp?.deltaWeight != null) {
      const sign = comp.deltaWeight > 0 ? '+' : '';
      $('picoocDeltaPill').textContent = `${sign}${comp.deltaWeight} кг к прошлому`;
    } else {
      $('picoocDeltaPill').textContent = 'Базовая точка';
    }

    $('picoocStatFatPct').textContent = latest.bodyFatPct != null ? `${latest.bodyFatPct}%` : '—';
    $('picoocStatFatKg').textContent = comp?.fatMassKg != null ? `${comp.fatMassKg}` : '—';
    $('picoocStatLeanKg').textContent = comp?.leanMassKg != null ? `${comp.leanMassKg}` : '—';
    $('picoocStatWater').textContent = latest.waterPct != null ? `${latest.waterPct}%` : '—';
    $('picoocSubMeta').textContent =
      `СООБ: ${latest.bmrKcal || '—'} ккал • ИМТ: ${latest.bmi || '—'} • Расчёт дорожки идёт по ${profile.weightKg} кг`;
  }

  drawWeightChart($('picoocChartCanvas'), picoocRecords);

  const list = $('picoocHistoryList');
  list.innerHTML = '';
  picoocRecords.forEach((rec) => {
    const comp = computeBodyCompBreakdown(rec, null);
    const el = document.createElement('div');
    el.className = 'program-item';
    el.innerHTML = `
      <div class="row-between">
        <strong>${Number(rec.weightKg).toFixed(1)} кг ${rec.bodyFatPct != null ? `• Жир ${rec.bodyFatPct}% (${comp.fatMassKg} кг)` : ''}</strong>
        <span class="muted-note">${escapeHtml(rec.measuredDate || '')}</span>
      </div>
      <div class="muted-note" style="margin: 4px 0;">
        ${rec.waterPct != null ? `Вода ${rec.waterPct}% • ` : ''}${rec.bmrKcal ? `СООБ ${rec.bmrKcal} ккал • ` : ''}${escapeHtml(rec.note || '')}
      </div>
      ${rec.verdict ? `<div style="font-size: 13px; color: #6ee7b7; margin-top: 4px;">${escapeHtml(rec.verdict)}</div>` : ''}
      <div class="row" style="margin-top: 8px;">
        <button class="btn btn-sm" data-act="use-weight">Взять вес (${rec.weightKg} кг)</button>
        <button class="btn btn-sm btn-danger" data-act="del">Удалить</button>
      </div>
    `;
    el.querySelector('[data-act="use-weight"]').addEventListener('click', () => {
      applyWeightToProfile(rec.weightKg);
      renderPicoocAll();
      showToast(`✓ Для дорожки установлен вес ${rec.weightKg} кг`);
    });
    el.querySelector('[data-act="del"]').addEventListener('click', () => {
      picoocRecords = deletePicoocRecord(rec.id);
      renderPicoocAll();
      showToast('Замер удалён');
    });
    list.appendChild(el);
  });
}

/* ---------- ПРОГРАММЫ И КОНСТРУКТОР ---------- */
function renderProgramsList() {
  const container = $('programsList');
  container.innerHTML = '';

  programs.forEach((prog) => {
    const totalMin = prog.steps.reduce((acc, st) => acc + Number(st.durationMin || 0), 0);
    const el = document.createElement('div');
    el.className = `program-item ${prog.id === selectedProgramId ? 'selected' : ''}`;

    const stepsPreview = prog.steps
      .slice(0, 4)
      .map((s) => `${s.durationMin}м (${s.incline}%/${s.speed})`)
      .join(' → ');

    el.innerHTML = `
      <div class="row-between">
        <strong>${escapeHtml(prog.name)}</strong>
        <span class="muted-note">${totalMin} мин</span>
      </div>
      <div class="muted-note" style="margin: 4px 0 10px;">
        ${escapeHtml(prog.description || stepsPreview)}${prog.steps.length > 4 && !prog.description ? ' …' : ''}
      </div>
      <div class="row wrap">
        <button class="btn btn-sm ${prog.id === selectedProgramId ? 'btn-success' : 'btn-primary'}" data-act="select">
          ${prog.id === selectedProgramId ? '✓ Выбрана' : 'Выбрать'}
        </button>
        ${prog.isBuiltin ? '' : '<button class="btn btn-sm btn-danger" data-act="delete">Удалить</button>'}
      </div>
    `;

    el.querySelector('[data-act="select"]').addEventListener('click', () => {
      selectedProgramId = prog.id;
      selectedMode = 'program';
      $('modeProgramBtn').classList.add('active');
      $('modeFreeBtn').classList.remove('active');
      $('selectedProgramBox').classList.remove('hidden');
      updateSelectedProgramUI();
      renderProgramsList();
      showToast(`✓ Выбрана: ${prog.name}`);
    });

    const delBtn = el.querySelector('[data-act="delete"]');
    if (delBtn) {
      delBtn.addEventListener('click', () => {
        programs = programs.filter((p) => p.id !== prog.id);
        savePrograms(programs);
        if (selectedProgramId === prog.id) selectedProgramId = programs[0]?.id || null;
        renderProgramsList();
        updateSelectedProgramUI();
        showToast('Программа удалена');
      });
    }

    container.appendChild(el);
  });
}

function bindProgramBuilder() {
  $('btnAddCycle').addEventListener('click', () => {
    const aMin = Math.max(0.5, Number($('cycAMin').value) || 3);
    const aInc = Math.max(0, Number($('cycAInc').value) || 2);
    const aSpd = Math.max(1, Number($('cycASpd').value) || 4);
    const bMin = Math.max(0.5, Number($('cycBMin').value) || 3);
    const bInc = Math.max(0, Number($('cycBInc').value) || 10);
    const bSpd = Math.max(1, Number($('cycBSpd').value) || 4);
    const repeats = Math.min(15, Math.max(1, Math.round(Number($('cycRepeats').value) || 3)));

    for (let i = 1; i <= repeats; i += 1) {
      builderSteps.push({ label: `Фаза А (круг ${i})`, durationMin: aMin, incline: aInc, speed: aSpd });
      builderSteps.push({ label: `Фаза Б (круг ${i})`, durationMin: bMin, incline: bInc, speed: bSpd });
    }
    renderBuilderSteps();
    showToast(`+ Добавлено шагов: ${repeats * 2}`);
  });

  $('btnAddSingleStep').addEventListener('click', () => {
    const label = ($('stepInputLabel').value || '').trim() || `Шаг ${builderSteps.length + 1}`;
    const durationMin = Math.max(0.5, Number($('stepInputMin').value) || 3);
    const incline = Math.max(0, Number($('stepInputInc').value) || 0);
    const speed = Math.max(1, Number($('stepInputSpd').value) || 4);
    builderSteps.push({ label, durationMin, incline, speed });
    $('stepInputLabel').value = '';
    renderBuilderSteps();
    showToast(`+ Шаг «${label}» добавлен`);
  });

  $('btnClearBuilder').addEventListener('click', () => {
    builderSteps = [];
    renderBuilderSteps();
    showToast('Шаги очищены');
  });

  $('btnSaveProgram').addEventListener('click', () => {
    if (builderSteps.length === 0) {
      showToast('Добавьте хотя бы один шаг');
      return;
    }
    const name = ($('builderName').value || '').trim() || `Моя программа (${programs.length + 1})`;
    const totalMin = builderSteps.reduce((acc, s) => acc + s.durationMin, 0);
    const newProg = {
      id: `custom_${Date.now()}`,
      name,
      description: `${builderSteps.length} шагов • ${totalMin} мин.`,
      isBuiltin: false,
      steps: [...builderSteps],
    };
    programs = [newProg, ...programs];
    savePrograms(programs);
    selectedProgramId = newProg.id;
    builderSteps = [];
    $('builderName').value = '';
    renderBuilderSteps();
    renderProgramsList();
    updateSelectedProgramUI();
    showToast(`✓ Программа «${name}» сохранена`);
  });
}

function renderBuilderSteps() {
  $('builderStepsCount').textContent = String(builderSteps.length);
  const list = $('builderStepsList');
  list.innerHTML = '';

  if (builderSteps.length === 0) {
    list.innerHTML = '<div class="muted-note">Добавьте цикл или одиночный шаг выше.</div>';
    return;
  }

  builderSteps.forEach((step, idx) => {
    const row = document.createElement('div');
    row.className = 'step-item';
    row.innerHTML = `
      <div>
        <strong>${idx + 1}. ${escapeHtml(step.label)}</strong>
        <div class="muted-note">${step.durationMin} мин • Наклон ${step.incline}% • ${step.speed} км/ч</div>
      </div>
      <button class="btn btn-sm btn-danger">✕</button>
    `;
    row.querySelector('button').addEventListener('click', () => {
      builderSteps.splice(idx, 1);
      renderBuilderSteps();
    });
    list.appendChild(row);
  });
}

/* ---------- ИСТОРИЯ ---------- */
function bindHistoryControls() {
  $('btnClearHistory').addEventListener('click', () => {
    if (confirm('Удалить всю историю тренировок?')) {
      history = [];
      clearHistory();
      renderHistoryList();
      showToast('История очищена');
    }
  });
}

function renderHistoryList() {
  const list = $('historyList');
  list.innerHTML = '';
  if (history.length === 0) {
    list.innerHTML = '<div class="muted-note">Завершённых тренировок пока нет.</div>';
    return;
  }

  history.forEach((item) => {
    const dt = new Date(item.createdAt).toLocaleString('ru-RU', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    const el = document.createElement('div');
    el.className = 'program-item';
    el.innerHTML = `
      <div class="row-between">
        <strong>${escapeHtml(item.program_name || 'Тренировка')}</strong>
        <span class="muted-note">${dt}</span>
      </div>
      <div class="muted-note" style="margin: 6px 0;">
        ${item.duration_min} мин • Ср. ЧСС ${item.avg_hr} (макс ${item.max_hr}) • Зона ${item.zone_pct}%${item.hrr_60 != null ? ` • HRR-60: −${item.hrr_60}` : ''} • ${item.total_kcal} ккал (${item.fat_grams} г жира)
      </div>
      ${item.aiSummary?.analysis ? `<div style="font-size: 13px;">${escapeHtml(item.aiSummary.analysis)}</div>` : ''}
    `;
    list.appendChild(el);
  });
}

/* ---------- ПРОФИЛЬ И НАСТРОЙКИ ---------- */
function populateSettingsForm() {
  $('inpTargetKcal').value = profile.targetKcalDay || 2150;
  $('inpTargetProtein').value = profile.targetProteinG || 170;
  $('inpBioDossier').value = profile.bioDossier || '';

  $('inpAge').value = profile.age;
  $('inpWeight').value = profile.weightKg;
  $('inpRestHr').value = profile.restingHr;
  $('chkManualZone').checked = profile.manualZoneOverride;
  $('manualZoneFields').classList.toggle('hidden', !profile.manualZoneOverride);
  $('inpZoneMin').value = profile.zoneMin;
  $('inpZoneMax').value = profile.zoneMax;

  $('inpIncStep').value = profile.inclineStep;
  $('inpIncMax').value = profile.inclineMax;
  $('inpFreeInc').value = profile.freeStartIncline;
  $('inpFreeSpd').value = profile.freeStartSpeed;

  $('chkVoiceEnabled').checked = profile.voiceEnabled;
  $('chkBeepEnabled').checked = profile.beepEnabled;
  $('chkKeepAwake').checked = profile.keepScreenAwake;
  $('inpVoiceRate').value = profile.voiceRate;
  $('voiceRateVal').textContent = String(profile.voiceRate);

  $('inpApiKey').value = apiConfig.apiKey || '';
  $('selPrimaryModel').value = apiConfig.primaryModel || 'gemini-4-hydrogen';
  $('selCoachStyle').value = apiConfig.coachStyle || 'balanced';
  $('inpPeriodicSec').value = apiConfig.periodicIntervalSec || 240;

  updateKarvonenPreview();
}

function updateKarvonenPreview() {
  const draft = {
    age: Number($('inpAge').value) || 25,
    restingHr: Number($('inpRestHr').value) || 64,
    manualZoneOverride: $('chkManualZone').checked,
    zoneMin: Number($('inpZoneMin').value),
    zoneMax: Number($('inpZoneMax').value),
  };
  const z = computeHeartRateZones(draft);
  $('karvonenPreview').textContent =
    `ЧСС макс: ${z.hrMax} • Активный коридор: ${z.zoneMin}–${z.zoneMax} уд/мин (порог перегрузки > ${z.highLimit})`;
}

function bindSettingsControls() {
  ['inpAge', 'inpRestHr', 'inpZoneMin', 'inpZoneMax'].forEach((id) => {
    $(id).addEventListener('input', updateKarvonenPreview);
  });
  $('chkManualZone').addEventListener('change', () => {
    $('manualZoneFields').classList.toggle('hidden', !$('chkManualZone').checked);
    updateKarvonenPreview();
  });
  $('inpVoiceRate').addEventListener('input', () => {
    $('voiceRateVal').textContent = $('inpVoiceRate').value;
  });

  $('btnTestVoice').addEventListener('click', () => {
    audio.unlockSync();
    audio.setPreferences({
      voiceEnabled: $('chkVoiceEnabled').checked,
      beepEnabled: $('chkBeepEnabled').checked,
      voiceRate: Number($('inpVoiceRate').value) || 1.0,
    });
    const statusEl = $('voiceTestStatus');
    statusEl.textContent = 'Запуск звука и речи...';
    showToast('🔊 Проверка голоса…');
    audio.speak('Персональный профиль загружен. Целевой коридор сто двадцать два — сто тридцать восемь ударов.', {
      cue: 'step',
      immediate: true,
      onStatus: (msg) => {
        statusEl.textContent = msg;
      },
    });
  });

  $('btnTestApi').addEventListener('click', async () => {
    const btn = $('btnTestApi');
    const out = $('apiTestResult');
    btn.classList.add('is-loading');
    out.textContent = 'Запрос к Google AI Studio (с авто-повтором при 503)...';
    out.style.color = '#94a3b8';
    try {
      const reply = await coach.testConnection($('inpApiKey').value, $('selPrimaryModel').value);
      out.textContent = `✓ ${reply}`;
      out.style.color = '#6ee7b7';
      showToast('✓ Связь с Gemini установлена');
    } catch (err) {
      out.textContent = `✕ ${err?.message || err}`;
      out.style.color = '#fca5a5';
    } finally {
      btn.classList.remove('is-loading');
    }
  });

  $('btnSaveSettings').addEventListener('click', () => {
    const draftProfile = {
      ...profile,
      targetKcalDay: Number($('inpTargetKcal').value) || 2150,
      targetProteinG: Number($('inpTargetProtein').value) || 170,
      bioDossier: ($('inpBioDossier').value || '').trim(),
      age: Number($('inpAge').value) || 25,
      weightKg: Number($('inpWeight').value) || 108,
      restingHr: Number($('inpRestHr').value) || 64,
      manualZoneOverride: $('chkManualZone').checked,
      zoneMin: Number($('inpZoneMin').value) || 122,
      zoneMax: Number($('inpZoneMax').value) || 138,
      inclineStep: Math.max(0.5, Number($('inpIncStep').value) || 1.0),
      inclineMax: Math.max(5, Number($('inpIncMax').value) || 15),
      freeStartIncline: Math.max(0, Number($('inpFreeInc').value) || 5),
      freeStartSpeed: Math.max(1, Number($('inpFreeSpd').value) || 4.0),
      voiceEnabled: $('chkVoiceEnabled').checked,
      beepEnabled: $('chkBeepEnabled').checked,
      keepScreenAwake: $('chkKeepAwake').checked,
      voiceRate: Number($('inpVoiceRate').value) || 1.0,
    };

    const z = computeHeartRateZones(draftProfile);
    if (!draftProfile.manualZoneOverride) {
      draftProfile.zoneMin = z.zoneMin;
      draftProfile.zoneMax = z.zoneMax;
    }

    profile = draftProfile;
    saveProfile(profile);
    audio.setPreferences(profile);

    apiConfig = {
      ...apiConfig,
      apiKey: ($('inpApiKey').value || '').trim(),
      primaryModel: $('selPrimaryModel').value,
      coachStyle: $('selCoachStyle').value,
      periodicIntervalSec: Math.max(120, Number($('inpPeriodicSec').value) || 240),
    };
    saveApiConfig(apiConfig);

    if (engine.status === 'idle') {
      engine.resetState();
      renderWorkoutTick(buildIdleSnapshot());
    }
    renderPicoocAll();
    showToast('✓ Профиль и настройки сохранены');
    $('settingsSavedMsg').textContent = '✓ Профиль и настройки сохранены';
    setTimeout(() => {
      $('settingsSavedMsg').textContent = '';
    }, 2500);
  });

  $('btnExportBackup').addEventListener('click', async () => {
    try {
      const dump = exportAllData();
      const jsonStr = JSON.stringify(dump, null, 2);
      const dateTag = new Date().toISOString().slice(0, 10);
      const fileName = `impulse-fatburn-backup-${dateTag}.json`;

      // На iPhone открываем системное меню «Поделиться → Сохранить в Файлы / Избранное Telegram»
      const fileObj = new File([jsonStr], fileName, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [fileObj] })) {
        await navigator.share({
          files: [fileObj],
          title: 'Резервная копия Impulse FatBurn',
        });
      } else {
        const blob = new Blob([jsonStr], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(() => URL.revokeObjectURL(url), 3000);
      }

      $('backupStatusMsg').textContent = `✓ Резервная копия сформирована (${dateTag}).`;
      $('backupStatusMsg').style.color = '#6ee7b7';
      showToast('⬇ Бэкап готов');
    } catch (err) {
      if (err?.name === 'AbortError') return;
      $('backupStatusMsg').textContent = `✕ Ошибка экспорта: ${err?.message || err}`;
      $('backupStatusMsg').style.color = '#fca5a5';
    }
  });

  $('btnImportBackup').addEventListener('click', () => {
    $('inpImportBackupFile').value = '';
    $('inpImportBackupFile').click();
  });

  $('inpImportBackupFile').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const parsed = JSON.parse(String(reader.result || '{}'));
        importAllData(parsed);

        profile = loadProfile();
        apiConfig = loadApiConfig();
        programs = loadPrograms();
        history = loadHistory();
        picoocRecords = loadPicoocRecords();
        selectedProgramId = programs[0]?.id || null;

        audio.setPreferences(profile);
        syncSessionContextUI();
        populateSettingsForm();
        renderProgramsList();
        renderHistoryList();
        renderPicoocAll();
        updateSelectedProgramUI();
        if (engine.status === 'idle') {
          engine.resetState();
          renderWorkoutTick(buildIdleSnapshot());
        }

        $('backupStatusMsg').textContent = `✓ База восстановлена: тренировок ${history.length}, замеров PICOOC ${picoocRecords.length}.`;
        $('backupStatusMsg').style.color = '#6ee7b7';
        showToast('✓ Данные успешно восстановлены');
      } catch (err) {
        $('backupStatusMsg').textContent = `✕ Ошибка чтения файла: ${err?.message || err}`;
        $('backupStatusMsg').style.color = '#fca5a5';
      }
    };
    reader.readAsText(file, 'utf-8');
  });
}

function formatMMSS(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const min = Math.floor(s / 60);
  const sec = s % 60;
  return `${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

init();
