/**
 * Аудио-подсистема и защита от засыпания экрана в iOS Bluefy / WKWebView:
 * 1. Двойной анти-сон: Wake Lock API + скрытый цикл беззвучного 1x1 MP4 видео.
 * 2. Разблокировка AudioContext и SpeechSynthesis строго внутри пользовательского клика.
 * 3. Фикс залипания очереди WebKit TTS (window.speechSynthesis.cancel() перед новой фразой).
 */

const SILENT_LOOP_MP4_DATA_URI =
  'data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAAAr9tZGF0AAACoAYF//+///AAAAMmF2Y0MBZAAK/+EAGWdkAAqs2V+WXAWyAAADAAIAAAMAYB4kSywBAAZo6+PLIsAAAAAYc3R0cwAAAAAAAAABAAAAAQAAAgAAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAEAAAABAAAAFHN0c3oAAAAAAAACtwAAAAEAAAAUc3RjbwAAAAAAAAABAAAAMAAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNTQuNjMuMTA0';

export class AudioWakeManager {
  constructor() {
    this.audioCtx = null;
    this.wakeLock = null;
    this.videoEl = null;
    this.wakeActive = false;
    this.russianVoice = null;
    this.voiceRate = 1.0;
    this.voiceEnabled = true;
    this.beepEnabled = true;

    this._initVoices();
  }

  setPreferences({ voiceEnabled, beepEnabled, voiceRate }) {
    if (typeof voiceEnabled === 'boolean') this.voiceEnabled = voiceEnabled;
    if (typeof beepEnabled === 'boolean') this.beepEnabled = beepEnabled;
    if (typeof voiceRate === 'number') this.voiceRate = voiceRate;
  }

  _initVoices() {
    if (!('speechSynthesis' in window)) return;
    const pick = () => {
      const voices = window.speechSynthesis.getVoices() || [];
      this.russianVoice =
        voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('ru') && v.localService) ||
        voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('ru')) ||
        null;
    };
    pick();
    if (typeof window.speechSynthesis.addEventListener === 'function') {
      window.speechSynthesis.addEventListener('voiceschanged', pick);
    }
  }

  /**
   * Вызывается строго в обработчике клика пользователя («Старт» / «Подключить» / «Тест голоса»).
   */
  async unlockAndKeepAwake(keepAwake = true) {
    // 1. Разблокировка Web Audio API
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!this.audioCtx) {
          this.audioCtx = new AudioCtx();
        }
        if (this.audioCtx.state === 'suspended') {
          await this.audioCtx.resume();
        }
      }
    } catch (err) {
      console.warn('[Audio] Не удалось разблокировать AudioContext:', err);
    }

    // 2. Разблокировка SpeechSynthesis на iOS WebKit
    try {
      if ('speechSynthesis' in window) {
        this._initVoices();
        const warmup = new SpeechSynthesisUtterance('');
        warmup.volume = 0;
        window.speechSynthesis.speak(warmup);
      }
    } catch (err) {
      console.warn('[Audio] Ошибка прогрева TTS:', err);
    }

    if (!keepAwake) return;
    this.wakeActive = true;

    // 3. Стандартный Wake Lock API (если поддерживается)
    try {
      if ('wakeLock' in navigator) {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => {
          this.wakeLock = null;
        });
      }
    } catch {
      // В Bluefy WKWebView может бросать NotAllowedError — страхуемся скрытым MP4
    }

    // 4. Резервный анти-сон через скрытое зацикленное MP4-видео 1x1
    try {
      if (!this.videoEl) {
        const video = document.createElement('video');
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.muted = true;
        video.loop = true;
        video.src = SILENT_LOOP_MP4_DATA_URI;
        video.style.position = 'fixed';
        video.style.width = '1px';
        video.style.height = '1px';
        video.style.opacity = '0.001';
        video.style.pointerEvents = 'none';
        video.style.bottom = '0';
        video.style.right = '0';
        document.body.appendChild(video);
        this.videoEl = video;
      }
      await this.videoEl.play();
    } catch (err) {
      console.warn('[Wake] Видео-цикл анти-сна не запущен:', err);
    }
  }

  async reacquireWakeLockIfNeeded() {
    if (!this.wakeActive) return;
    try {
      if ('wakeLock' in navigator && !this.wakeLock && document.visibilityState === 'visible') {
        this.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      // ignore
    }
    try {
      if (this.videoEl && this.videoEl.paused) {
        await this.videoEl.play();
      }
    } catch {
      // ignore
    }
  }

  releaseWakeLock() {
    this.wakeActive = false;
    if (this.wakeLock) {
      try {
        this.wakeLock.release();
      } catch {
        // ignore
      }
      this.wakeLock = null;
    }
    if (this.videoEl) {
      try {
        this.videoEl.pause();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Короткий звуковой сигнал через Web Audio API (не зависит от сети и TTS).
   * @param {'step' | 'countdown' | 'alert' | 'up' | 'down'} type
   */
  playCue(type = 'step') {
    if (!this.beepEnabled || !this.audioCtx) return;

    const now = this.audioCtx.currentTime;
    const patterns = {
      countdown: [{ f: 660, d: 0.08, t: 0 }],
      step: [
        { f: 587, d: 0.1, t: 0 },
        { f: 880, d: 0.18, t: 0.13 },
      ],
      up: [
        { f: 523, d: 0.09, t: 0 },
        { f: 659, d: 0.12, t: 0.11 },
      ],
      down: [
        { f: 659, d: 0.09, t: 0 },
        { f: 494, d: 0.14, t: 0.11 },
      ],
      alert: [
        { f: 880, d: 0.11, t: 0 },
        { f: 880, d: 0.11, t: 0.16 },
      ],
    };

    const notes = patterns[type] || patterns.step;
    for (const note of notes) {
      try {
        const osc = this.audioCtx.createOscillator();
        const gain = this.audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(note.f, now + note.t);
        gain.gain.setValueAtTime(0.001, now + note.t);
        gain.gain.exponentialRampToValueAtTime(0.18, now + note.t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + note.t + note.d);
        osc.connect(gain);
        gain.connect(this.audioCtx.destination);
        osc.start(now + note.t);
        osc.stop(now + note.t + note.d + 0.02);
      } catch {
        // ignore
      }
    }
  }

  /**
   * Озвучка подсказки на русском с обходом бага зависания очереди WebKit.
   */
  speak(text, { cue = null } = {}) {
    if (cue) {
      this.playCue(cue);
    }
    if (!this.voiceEnabled || !text || !('speechSynthesis' in window)) return;

    try {
      // Критично для iOS WebKit: сбрасываем предыдущую очередь перед новой репликой
      window.speechSynthesis.cancel();

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'ru-RU';
      if (this.russianVoice) {
        utterance.voice = this.russianVoice;
      }
      utterance.rate = Math.min(1.25, Math.max(0.8, Number(this.voiceRate) || 1.0));
      utterance.pitch = 1.0;

      // Небольшая задержка после cancel() предотвращает проглатывание первого слога в iOS
      setTimeout(() => {
        try {
          window.speechSynthesis.speak(utterance);
        } catch {
          // ignore
        }
      }, 60);
    } catch (err) {
      console.warn('[TTS] Ошибка озвучки:', err);
    }
  }
}
