/**
 * Клиент Web Bluetooth для Xiaomi Smart Band 10 (режим Share HR: профиль 0x180D / 0x2A37)
 * + встроенный физиологический симулятор «Демо-пульс» для проверки дома без зала.
 */

import { computeTreadmillMetrics } from './physiology.js?v=4';

const HR_SERVICE_NAME = 'heart_rate';
const HR_SERVICE_UUID = 0x180d;
const HR_SERVICE_128 = '0000180d-0000-1000-8000-00805f9b34fb';
const HR_CHAR_NAME = 'heart_rate_measurement';
const HR_CHAR_UUID = 0x2a37;

export class BleHeartRateClient {
  constructor({ onHeartRate, onStatusChange, onError }) {
    this.onHeartRate = onHeartRate;
    this.onStatusChange = onStatusChange;
    this.onError = onError;

    this.device = null;
    this.server = null;
    this.characteristic = null;
    this.manualDisconnect = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;

    // Режим симуляции («Демо-пульс»)
    this.isDemo = false;
    this.demoTimer = null;
    this.demoHr = 78;
    this.demoLoad = { incline: 2, speed: 4, restingHr: 62, age: 35, weightKg: 85 };

    this._handleCharValueChanged = this._handleCharValueChanged.bind(this);
    this._handleDisconnected = this._handleDisconnected.bind(this);
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && Boolean(navigator.bluetooth);
  }

  setDemoLoad(params) {
    this.demoLoad = { ...this.demoLoad, ...params };
  }

  /**
   * Подключение к Mi Band 10 через Web Bluetooth (Bluefy / Chrome).
   * @param {boolean} broadSearch Если true — использует acceptAllDevices для нестандартной рекламы BLE.
   */
  async connectBle(broadSearch = false) {
    this.stopDemo();

    if (!BleHeartRateClient.isSupported()) {
      const msg = 'Web Bluetooth недоступен в этом браузере. На iPhone откройте ссылку через приложение Bluefy (не Safari и не Telegram).';
      this._emitStatus('disconnected', 'Нет Web Bluetooth');
      this.onError?.(msg);
      throw new Error(msg);
    }

    this.manualDisconnect = false;
    this._emitStatus('searching', 'Поиск браслета...');
    let step = 'поиск устройства (requestDevice)';

    try {
      // В Bluefy на iOS важно не дублировать один и тот же UUID в разных форматах в optionalServices
      const options = broadSearch
        ? {
            acceptAllDevices: true,
            optionalServices: [HR_SERVICE_NAME],
          }
        : {
            filters: [{ services: [HR_SERVICE_NAME] }],
            optionalServices: [HR_SERVICE_NAME],
          };

      const device = await navigator.bluetooth.requestDevice(options);
      if (this.device && this.device !== device) {
        this.device.removeEventListener('gattserverdisconnected', this._handleDisconnected);
      }

      this.device = device;
      this.device.addEventListener('gattserverdisconnected', this._handleDisconnected);
      this.reconnectAttempts = 0;

      step = 'подключение к GATT-серверу';
      await this._connectGatt();
      return {
        id: device.id,
        name: device.name || 'Mi Band 10 (HR)',
      };
    } catch (err) {
      const rawMsg = `${err?.name || 'Error'}: ${err?.message || err}`;
      let hint;
      if (err?.name === 'NotFoundError') {
        hint = 'Устройство не выбрано или не найдено. 1) На Mi Band 10 включите «Делиться пульсом». 2) Полностью закройте приложение Mi Fitness (смахните из памяти). 3) Поставьте галочку «Расширенный поиск Bluetooth».';
      } else if (err?.name === 'SecurityError' || err?.name === 'NotAllowedError') {
        hint = `Нет доступа к Bluetooth (${rawMsg}). Проверьте: Настройки iPhone → Bluefy → Bluetooth = Вкл.`;
      } else {
        hint = `Ошибка на шаге «${step}» (${rawMsg}). Закройте Mi Fitness, включите на браслете «Делиться пульсом» и попробуйте «Расширенный поиск Bluetooth».`;
      }
      this._emitStatus('disconnected', 'Ошибка Bluetooth');
      this.onError?.(hint);
      throw err;
    }
  }

  async _connectGatt() {
    if (!this.device) return;
    this._emitStatus('connecting', `Подключение к ${this.device.name || 'браслету'}...`);

    const server = await this.device.gatt.connect();
    this.server = server;

    let service;
    try {
      service = await server.getPrimaryService(HR_SERVICE_NAME);
    } catch {
      try {
        service = await server.getPrimaryService(HR_SERVICE_UUID);
      } catch {
        service = await server.getPrimaryService(HR_SERVICE_128);
      }
    }

    let characteristic;
    try {
      characteristic = await service.getCharacteristic(HR_CHAR_NAME);
    } catch {
      characteristic = await service.getCharacteristic(HR_CHAR_UUID);
    }

    if (this.characteristic) {
      try {
        this.characteristic.removeEventListener('characteristicvaluechanged', this._handleCharValueChanged);
      } catch {
        // ignore
      }
    }

    this.characteristic = characteristic;
    await this.characteristic.startNotifications();
    this.characteristic.addEventListener('characteristicvaluechanged', this._handleCharValueChanged);

    this.reconnectAttempts = 0;
    this._emitStatus('connected', `Подключён: ${this.device.name || 'Mi Band 10'}`);
  }

  _handleCharValueChanged(event) {
    const value = event.target.value;
    if (!value || value.byteLength < 2) return;

    const flags = value.getUint8(0);
    const is16Bit = (flags & 0x01) !== 0;
    const hr = is16Bit && value.byteLength >= 3
      ? value.getUint16(1, true)
      : value.getUint8(1);

    if (hr > 0) {
      this.onHeartRate?.(hr, Date.now());
    }
  }

  _handleDisconnected() {
    if (this.manualDisconnect || this.isDemo) {
      this._emitStatus('disconnected', 'Браслет отключён');
      return;
    }
    this._emitStatus('reconnecting', 'Связь с браслетом прервана, переподключение...');
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    if (this.manualDisconnect || !this.device || this.reconnectAttempts >= 12) {
      this._emitStatus('disconnected', 'Не удалось переподключиться. Нажмите «Подключить браслет».');
      return;
    }

    const delayMs = Math.min(8000, 1500 + this.reconnectAttempts * 1000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(async () => {
      try {
        await this._connectGatt();
      } catch {
        this._scheduleReconnect();
      }
    }, delayMs);
  }

  /**
   * Запуск домашнего симулятора пульса с реалистичной инерцией 60–90 сек.
   */
  startDemo(initialProfile) {
    this.disconnect();
    this.isDemo = true;
    if (initialProfile) {
      this.setDemoLoad(initialProfile);
    }
    this.demoHr = Math.max(72, (Number(this.demoLoad.restingHr) || 62) + 14);
    this._emitStatus('demo', 'Демо-пульс (симулятор без браслета)');

    this.demoTimer = setInterval(() => {
      const { incline, speed, restingHr, age, weightKg } = this.demoLoad;
      const metrics = computeTreadmillMetrics(speed, incline, weightKg);
      const hrMax = 208 - 0.7 * (Number(age) || 35);
      const targetHr = Math.min(
        hrMax - 4,
        (Number(restingHr) || 62) + 12 + (metrics.vo2 - 3.5) * 4.1
      );

      const tau = 0.025;
      const noise = (Math.random() - 0.5) * 2.2;
      this.demoHr = this.demoHr + (targetHr - this.demoHr) * tau + noise * 0.25;
      this.onHeartRate?.(Math.round(this.demoHr), Date.now());
    }, 1000);
  }

  stopDemo() {
    if (this.demoTimer) {
      clearInterval(this.demoTimer);
      this.demoTimer = null;
    }
    this.isDemo = false;
  }

  disconnect() {
    this.manualDisconnect = true;
    this.stopDemo();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.device?.gatt?.connected) {
      try {
        this.device.gatt.disconnect();
      } catch {
        // ignore
      }
    }
    this._emitStatus('disconnected', 'Датчик не подключён');
  }

  _emitStatus(state, message) {
    this.onStatusChange?.(state, message);
  }
}
