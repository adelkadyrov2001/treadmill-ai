/**
 * Аудио-подсистема и защита от засыпания экрана в iOS Bluefy / WKWebView:
 * 1. Синхронная разблокировка AudioContext + navigator.audioSession ('playback') внутри клика.
 * 2. Синхронный запуск SpeechSynthesis без разрыва user-gesture цепочки в iOS WebKit.
 * 3. Двойной анти-сон: Wake Lock API + скрытый цикл беззвучного 1x1 MP4 видео.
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
    this._activeUtterance = null;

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
   * Синхронная разблокировка аудио строго в момент клика пользователя (без await!).
   */
  unlockSync() {
    try {
      if (navigator.audioSession) {
        navigator.audioSession.type = 'playback';
      }
    } catch {
      // ignore
    }

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        if (!this.audioCtx) {
          this.audioCtx = new AudioCtx();
        }
        if (this.audioCtx.state === 'suspended') {
          this.audioCtx.resume();
        }
        // Тихий 1-сэмпловый импульс для надёжной активации аудиоканала в iOS WebKit
        const buffer = this.audioCtx.createBuffer(1, 1, 22050);
        const src = this.audioCtx.createBufferSource();
        src.buffer = buffer;
        src.connect(this.audioCtx.destination);
        src.start(0);
      }
    } catch (err) {
      console.warn('[Audio] Ошибка синхронной разблокировки AudioContext:', err);
    }

    this._initVoices();
  }

  /**
   * Вызывается строго в обработчике клика пользователя («Старт» / «Подключить»).
   */
  async unlockAndKeepAwake(keepAwake = true, { warmupSpeech = false } = {}) {
    this.unlockSync();

    if (warmupSpeech) {
      try {
        if ('speechSynthesis' in window) {
          const warmup = new SpeechSynthesisUtterance(' ');
          warmup.volume = 0;
          this._activeUtterance = warmup;
          window.speechSynthesis.speak(warmup);
        }
      } catch {
        // ignore
      }
    }

    if (!keepAwake) return;
    this.wakeActive = true;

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
   * Мягкий тактильный микро-щелчок при нажатии кнопок (в стиле колеса выбора iOS).
   */
  playTapTick() {
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(10);
      } catch {
        // ignore
      }
    }
    if (!this.beepEnabled || !this.audioCtx) return;
    if (this.audioCtx.state === 'suspended') {
      try {
        this.audioCtx.resume();
      } catch {
        return;
      }
    }
    try {
      const now = this.audioCtx.currentTime;
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(950, now);
      osc.frequency.exponentialRampToValueAtTime(320, now + 0.014);
      gain.gain.setValueAtTime(0.065, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.016);
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);
      osc.start(now);
      osc.stop(now + 0.018);
    } catch {
      // ignore
    }
  }

  /**
   * Короткий звуковой сигнал через Web Audio API (не зависит от сети и TTS).
   * @param {'step' | 'countdown' | 'alert' | 'up' | 'down'} type
   */
  playCue(type = 'step') {
    if (!this.beepEnabled || !this.audioCtx) return false;
    if (this.audioCtx.state === 'suspended') {
      try {
        this.audioCtx.resume();
      } catch {
        // ignore
      }
    }

    const now = this.audioCtx.currentTime;
    const patterns = {
      countdown: [{ f: 660, d: 0.1, t: 0 }],
      step: [
        { f: 587, d: 0.12, t: 0 },
        { f: 880, d: 0.22, t: 0.14 },
      ],
      up: [
        { f: 523, d: 0.1, t: 0 },
        { f: 659, d: 0.15, t: 0.12 },
      ],
      down: [
        { f: 659, d: 0.1, t: 0 },
        { f: 494, d: 0.16, t: 0.12 },
      ],
      alert: [
        { f: 880, d: 0.13, t: 0 },
        { f: 880, d: 0.13, t: 0.18 },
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
        gain.gain.exponentialRampToValueAtTime(0.35, now + note.t + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + note.t + note.d);
        osc.connect(gain);
        gain.connect(this.audioCtx.destination);
        osc.start(now + note.t);
        osc.stop(now + note.t + note.d + 0.02);
      } catch {
        return false;
      }
    }
    return true;
  }

  /**
   * Озвучка подсказки на русском с обходом бага зависания очереди WebKit.
   */
  speak(text, { cue = null, immediate = false, onStatus = null } = {}) {
    const cuePlayed = cue ? this.playCue(cue) : false;
    if (!this.voiceEnabled || !text) {
      onStatus?.(cuePlayed ? 'Звуковой сигнал проигран (голос выключен).' : 'Звук отключён в настройках.');
      return;
    }

    if (!('speechSynthesis' in window)) {
      onStatus?.('SpeechSynthesis недоступен в этом браузере (сработал только бип).');
      return;
    }

    try {
      this._initVoices();
      window.speechSynthesis.cancel();

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'ru-RU';
      if (this.russianVoice) {
        utterance.voice = this.russianVoice;
      }
      utterance.rate = Math.min(1.25, Math.max(0.8, Number(this.voiceRate) || 1.0));
      utterance.pitch = 1.0;
      utterance.volume = 1.0;

      // Храним ссылку глобально на экземпляре, чтобы iOS GC не прервал фразу на середине
      this._activeUtterance = utterance;

      utterance.onstart = () => {
        const vName = this.russianVoice?.name || 'системный ru-RU';
        onStatus?.(`Озвучка идёт (${vName}).`);
      };
      utterance.onend = () => {
        const vName = this.russianVoice?.name || 'системный ru-RU';
        onStatus?.(`Готово: голос (${vName}) и бип работают.`);
      };
      utterance.onerror = (ev) => {
        onStatus?.(`Ошибка TTS: ${ev?.error || 'unknown'}. Если слышен только бип — проверьте боковой рычажок без звука на iPhone или громкость медиа.`);
      };

      if (immediate) {
        window.speechSynthesis.speak(utterance);
      } else {
        setTimeout(() => {
          try {
            window.speechSynthesis.speak(utterance);
          } catch {
            // ignore
          }
        }, 80);
      }
    } catch (err) {
      onStatus?.(`Ошибка озвучки: ${err?.message || err}`);
    }
  }
}
