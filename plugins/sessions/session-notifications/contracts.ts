// Объявления контракта плагина: только типы и дополнение карты Contracts, кода здесь нет.

declare module '@cyborg-harness/contracts' {
  interface Contracts {
    'session-notifications.switch': { 1: NotificationsSwitch };
    'session-notifications.outcome': { 1: SessionOutcomeNotices };
  }
}

/**
 * Выключатель уведомлений о ждущих сессиях. Контракт нужен меню окна: ядро берёт из `isOn` галочку пункта «Уведомления о ждущих сессиях»
 * (`contributes.menus[].checked`); меняет выключатель команда `session-notifications.toggle`.
 */
export interface NotificationsSwitch {
  /** Уведомления включены. */
  isOn(): Promise<boolean>;
}

/**
 * Уведомление об итоге сессии (`remote:report` ai-cyborg): выключатель и вкладка на виду действуют на него, как на «ждёт». Зовёт `sessions`;
 * копия типа для потребителя - в `@cyborg-plugins/contracts`.
 */
export interface SessionOutcomeNotices {
  /** Держится, пока сессию не увидели. `sessionId` - живая вкладка; `null` - итог без вкладки. */
  show(sessionId: string | null, title: string, body: string): Promise<void>;
  /** Сессии ответили: итог о ней снимается. */
  dismiss(sessionId: string): Promise<void>;
}
