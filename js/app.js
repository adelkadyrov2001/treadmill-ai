/**
 * Точка входа UI и связывание модулей приложения.
 */

import { AudioWakeManager } from './audio-wake.js?v=2';
import { BleHeartRateClient } from './ble-hr.js?v=2';
import { drawHeartRateChart } from './chart.js?v=2';
import { GeminiCoachClient } from './gemini-coach.js?v=2';
import { computeHeartRateZones } from './physiology.js?v=2';
import {
  appendHistoryRecord,
  clearHistory,
  loadApiConfig,
  loadHistory,
  loadProfile,
  loadPrograms,
  saveApiConfig,
  saveLastBleInfo,
  saveProfile,
  savePrograms,
} from './storage.js?v=2';
import { WorkoutEngine } from './workout-engine.js?v=2';

let profile = loadProfile();
let apiConfig = loadApiConfig();
let programs = loadPrograms();
let history = loadHistory();
let selectedMode = 'free';
let selectedProgramId = programs[0]?.id || null;
let builderSteps = [];
let latestCoachAdvice = null;

const $ = (id) => document.getElementById(id);

const audio = new AudioWakeManager();
audio.setPreferences(profile);

const coach = new GeminiCoachClient(() => apiConfig);

const ble = new BleHeartRateClient({
  onHeartRate: (hr, ts) => {
    engine.pushRawHeartRate(hr, ts);
  },
  onStatusChange: (state, msg) => {
    updateBleStatusUI(state, msg);
  },
  onError: (msg) => {
    $('bleHintMsg').textContent = 'Подключение не выполнено';
    const box = $('bleErrorBox');
    box.textContent = msg;
    box.classList.remove('hidden');
  },
});

const engine = new WorkoutEngine({
  getProfile: () => profile,
  getApiConfig: () => apiConfig,
  audio,
  coach,
  onTick: (snapshot) => renderWorkoutTick(snapshot),
  onCoachAdvice: (advice) => renderCoachAdvice(advice),
  onFinish: (record) => {
    audio.releaseWakeLock();
    history = appendHistoryRecord(record);
    renderHistoryList();
    renderSummary(record);
  },
});

function init() {
  bindNavigation();
  bindBleControls();
  bindWorkoutControls();
  bindProgramBuilder();
  bindSettingsControls();
  bindHistoryControls();

  renderProgramsList();
  renderBuilderSteps();
  renderHistoryList();
  populateSettingsForm();
  updateSelectedProgramUI();
  renderWorkoutTick(buildIdleSnapshot());

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      audio.reacquireWakeLockIfNeeded();
    }
  });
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
    });
  });
}

function bindBleControls() {
  $('btnConnectBle').addEventListener('click', async () => {
    // Синхронная разблокировка аудио без await, чтобы не потерять user-gesture для requestDevice() в Bluefy!
    audio.unlockSync();
    $('bleErrorBox').classList.add('hidden');
    const broad = $('chkBroadBle').checked;
    try {
      const info = await ble.connectBle(broad);
      saveLastBleInfo(info);
      $('bleHintMsg').textContent = 'Сигнал пульса подключён. Можно начинать тренировку.';
    } catch {
      // сообщение уже показано в onError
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
    $('bleHintMsg').textContent = 'Демо-режим: пульс реагирует на изменение наклона и скорости.';
  });

  $('btnDisconnectBle').addEventListener('click', () => {
    ble.disconnect();
    $('bleErrorBox').classList.add('hidden');
    $('bleHintMsg').textContent = 'На Mi Band 10 включите: Настройки → Делиться пульсом.';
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
}

function bindWorkoutControls() {
  $('modeFreeBtn').addEventListener('click', () => {
    selectedMode = 'free';
    $('modeFreeBtn').classList.add('btn-primary');
    $('modeProgramBtn').classList.remove('btn-primary');
    $('selectedProgramBox').classList.add('hidden');
  });

  $('modeProgramBtn').addEventListener('click', () => {
    selectedMode = 'program';
    $('modeProgramBtn').classList.add('btn-primary');
    $('modeFreeBtn').classList.remove('btn-primary');
    $('selectedProgramBox').classList.remove('hidden');
    updateSelectedProgramUI();
  });

  $('btnStartWorkout').addEventListener('click', async () => {
    await audio.unlockAndKeepAwake(profile.keepScreenAwake, { warmupSpeech: true });
    $('summaryCard').classList.add('hidden');

    const program = selectedMode === 'program'
      ? programs.find((p) => p.id === selectedProgramId) || programs[0]
      : null;

    engine.start({
      mode: selectedMode,
      program,
      startIncline: profile.freeStartIncline,
      startSpeed: profile.freeStartSpeed,
    });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
  });

  $('btnPauseWorkout').addEventListener('click', () => {
    if (engine.status === 'running') {
      engine.pause();
      $('btnPauseWorkout').textContent = 'Продолжить';
    } else if (engine.status === 'paused') {
      engine.resume();
      $('btnPauseWorkout').textContent = 'Пауза';
    }
  });

  $('btnStopWorkout').addEventListener('click', async () => {
    await engine.stopAndFinish();
  });

  $('btnIncMinus').addEventListener('click', () => {
    engine.adjustLoad({ inclineDelta: -profile.inclineStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
  });
  $('btnIncPlus').addEventListener('click', () => {
    engine.adjustLoad({ inclineDelta: profile.inclineStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
  });
  $('btnSpdMinus').addEventListener('click', () => {
    engine.adjustLoad({ speedDelta: -profile.speedStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
  });
  $('btnSpdPlus').addEventListener('click', () => {
    engine.adjustLoad({ speedDelta: profile.speedStep });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
  });

  $('btnApplyCoach').addEventListener('click', () => {
    if (!latestCoachAdvice) return;
    engine.adjustLoad({
      setIncline: latestCoachAdvice.suggested_incline,
      setSpeed: latestCoachAdvice.suggested_speed,
      fromCoach: true,
    });
    ble.setDemoLoad({ incline: engine.incline, speed: engine.speed });
  });

  $('btnFeedbackEasy').addEventListener('click', () => engine.sendQuickFeedback('easy'));
  $('btnFeedbackHard').addEventListener('click', () => engine.sendQuickFeedback('hard'));
  $('btnFeedbackAsk').addEventListener('click', () => engine.sendQuickFeedback('ask'));

  $('btnCloseSummary').addEventListener('click', () => {
    $('summaryCard').classList.add('hidden');
  });
}

function renderWorkoutTick(s) {
  const isActive = s.status === 'running' || s.status === 'paused';

  $('modeSelectorBox').classList.toggle('hidden', isActive);
  $('btnStartWorkout').classList.toggle('hidden', isActive);
  $('btnPauseWorkout').classList.toggle('hidden', !isActive);
  $('btnStopWorkout').classList.toggle('hidden', !isActive);
  if (s.status === 'running') $('btnPauseWorkout').textContent = 'Пауза';

  $('btnFeedbackEasy').disabled = s.status !== 'running';
  $('btnFeedbackHard').disabled = s.status !== 'running';
  $('btnFeedbackAsk').disabled = s.status !== 'running';

  // Пульс и зона
  $('hrValue').textContent = s.hr > 0 ? String(s.hr) : '--';
  const slope = s.hrStats?.slope30s || 0;
  if (s.hr > 0) {
    const arrow = slope >= 1.5 ? '↗ растёт' : slope <= -1.5 ? '↘ снижается' : '→ стабильно';
    $('hrSlope').textContent = `Тренд 30с: ${slope > 0 ? '+' : ''}${slope} (${arrow})`;
  } else {
    $('hrSlope').textContent = 'Ожидание пульса';
  }

  const badge = $('zoneBadge');
  badge.textContent = s.zoneInfo.label;
  badge.className = `zone-badge ${s.zoneInfo.color}`;

  $('zoneLowLabel').textContent = String(s.zones.warmMin);
  $('zoneRangeLabel').textContent = `FatMax: ${s.zones.zoneMin}–${s.zones.zoneMax}`;
  $('zoneHighLabel').textContent = String(s.zones.highLimit);

  // Позиция указателя на шкале (примерно от warmMin-15 до highLimit+15)
  const scaleMin = s.zones.warmMin - 15;
  const scaleMax = s.zones.highLimit + 15;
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

  // Шаг программы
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
      ? `Далее: ${s.nextStep.label} — ${s.nextStep.durationMin} мин (наклон ${s.nextStep.incline}%, скор ${s.nextStep.speed})`
      : 'Это финальный шаг программы';
  }

  // Нагрузка Impulse и метрики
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
  card.className = `card coach-card ${advice.action}`;
  $('coachVoiceText').textContent = advice.voice_text;
  $('coachTimestamp').textContent = advice.timestamp;

  const srcText = advice.source?.startsWith('offline')
    ? 'Оффлайн-режим тренера'
    : `Модель: ${advice.source}`;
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
      <div class="muted-note" style="margin: 4px 0 8px;">
        ${escapeHtml(prog.description || stepsPreview)}${prog.steps.length > 4 && !prog.description ? ' …' : ''}
      </div>
      <div class="row wrap">
        <button class="btn btn-sm btn-primary" data-act="select">${prog.id === selectedProgramId ? 'Выбрана' : 'Выбрать'}</button>
        ${prog.isBuiltin ? '' : '<button class="btn btn-sm btn-danger" data-act="delete">Удалить</button>'}
      </div>
    `;

    el.querySelector('[data-act="select"]').addEventListener('click', () => {
      selectedProgramId = prog.id;
      selectedMode = 'program';
      $('modeProgramBtn').classList.add('btn-primary');
      $('modeFreeBtn').classList.remove('btn-primary');
      $('selectedProgramBox').classList.remove('hidden');
      updateSelectedProgramUI();
      renderProgramsList();
    });

    const delBtn = el.querySelector('[data-act="delete"]');
    if (delBtn) {
      delBtn.addEventListener('click', () => {
        programs = programs.filter((p) => p.id !== prog.id);
        savePrograms(programs);
        if (selectedProgramId === prog.id) selectedProgramId = programs[0]?.id || null;
        renderProgramsList();
        updateSelectedProgramUI();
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
  });

  $('btnAddSingleStep').addEventListener('click', () => {
    const label = ($('stepInputLabel').value || '').trim() || `Шаг ${builderSteps.length + 1}`;
    const durationMin = Math.max(0.5, Number($('stepInputMin').value) || 3);
    const incline = Math.max(0, Number($('stepInputInc').value) || 0);
    const speed = Math.max(1, Number($('stepInputSpd').value) || 4);
    builderSteps.push({ label, durationMin, incline, speed });
    $('stepInputLabel').value = '';
    renderBuilderSteps();
  });

  $('btnClearBuilder').addEventListener('click', () => {
    builderSteps = [];
    renderBuilderSteps();
  });

  $('btnSaveProgram').addEventListener('click', () => {
    if (builderSteps.length === 0) {
      alert('Добавьте хотя бы один шаг в программу.');
      return;
    }
    const name = ($('builderName').value || '').trim() || `Моя программа (${programs.length + 1})`;
    const totalMin = builderSteps.reduce((acc, s) => acc + s.durationMin, 0);
    const newProg = {
      id: `custom_${Date.now()}`,
      name,
      description: `${builderSteps.length} шагов, общая длительность ${totalMin} мин.`,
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
  });
}

function renderBuilderSteps() {
  $('builderStepsCount').textContent = String(builderSteps.length);
  const list = $('builderStepsList');
  list.innerHTML = '';

  if (builderSteps.length === 0) {
    list.innerHTML = '<div class="muted-note">Пока нет шагов. Добавьте цикл или одиночный шаг выше.</div>';
    return;
  }

  builderSteps.forEach((step, idx) => {
    const row = document.createElement('div');
    row.className = 'step-item';
    row.innerHTML = `
      <div>
        <strong>${idx + 1}. ${escapeHtml(step.label)}</strong>
        <div class="muted-note">${step.durationMin} мин • Наклон ${step.incline}% • Скорость ${step.speed} км/ч</div>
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
        ${item.duration_min} мин • Ср. пульс ${item.avg_hr} (макс ${item.max_hr}) • В зоне ${item.zone_pct}% • ${item.total_kcal} ккал (${item.fat_grams} г жира)
      </div>
      ${item.aiSummary?.analysis ? `<div style="font-size: 13px;">${escapeHtml(item.aiSummary.analysis)}</div>` : ''}
    `;
    list.appendChild(el);
  });
}

/* ---------- НАСТРОЙКИ ---------- */
function populateSettingsForm() {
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
  $('selPrimaryModel').value = apiConfig.primaryModel || 'gemini-3.8-flash';
  $('selCoachStyle').value = apiConfig.coachStyle || 'balanced';
  $('inpPeriodicSec').value = apiConfig.periodicIntervalSec || 240;

  updateKarvonenPreview();
}

function updateKarvonenPreview() {
  const draft = {
    age: Number($('inpAge').value) || 35,
    restingHr: Number($('inpRestHr').value) || 62,
    manualZoneOverride: $('chkManualZone').checked,
    zoneMin: Number($('inpZoneMin').value),
    zoneMax: Number($('inpZoneMax').value),
  };
  const z = computeHeartRateZones(draft);
  $('karvonenPreview').textContent =
    `ЧСС макс: ${z.hrMax} • Целевая зона FatMax (60–70% резерва): ${z.zoneMin}–${z.zoneMax} уд/мин (перегрузка > ${z.highLimit})`;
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
    audio.speak('Голос тренера настроен. Пульс в зоне жиросжигания, держим темп.', {
      cue: 'step',
      immediate: true,
      onStatus: (msg) => {
        statusEl.textContent = msg;
      },
    });
  });

  $('btnTestApi').addEventListener('click', async () => {
    const out = $('apiTestResult');
    out.textContent = 'Проверка подключения к Google AI Studio...';
    out.style.color = '#94a3b8';
    try {
      const reply = await coach.testConnection($('inpApiKey').value, $('selPrimaryModel').value);
      out.textContent = `Успешно: ${reply}`;
      out.style.color = '#86efac';
    } catch (err) {
      out.textContent = `Ошибка: ${err?.message || err}`;
      out.style.color = '#fca5a5';
    }
  });

  $('btnSaveSettings').addEventListener('click', () => {
    const draftProfile = {
      ...profile,
      age: Number($('inpAge').value) || 35,
      weightKg: Number($('inpWeight').value) || 85,
      restingHr: Number($('inpRestHr').value) || 62,
      manualZoneOverride: $('chkManualZone').checked,
      zoneMin: Number($('inpZoneMin').value) || 135,
      zoneMax: Number($('inpZoneMax').value) || 147,
      inclineStep: Math.max(0.5, Number($('inpIncStep').value) || 1.0),
      inclineMax: Math.max(5, Number($('inpIncMax').value) || 15),
      freeStartIncline: Math.max(0, Number($('inpFreeInc').value) || 4),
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
    $('settingsSavedMsg').textContent = 'Настройки сохранены.';
    setTimeout(() => {
      $('settingsSavedMsg').textContent = '';
    }, 3000);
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
