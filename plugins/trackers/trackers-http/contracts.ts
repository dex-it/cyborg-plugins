// Контракт провайдера трекера по HTTP: только типы и дополнение карты Contracts. Потребитель подключает файл через `import type`.

declare module '@cyborg-harness/contracts' {
  interface Contracts {
    'trackers-http.provider': { 1: TrackerProvider };
  }
}

export type Kind = 'issues' | 'merge_requests';

export interface Item {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly state: string;
}

export interface Listing {
  readonly host: string;
  readonly project: string;
  readonly kind: Kind;
  readonly items: readonly Item[];
  readonly pages: number;
  /** Страниц было больше предела: список неполон. */
  readonly truncated: boolean;
}

export interface Hub {
  readonly host: string;
  /** Адрес хаба со схемой: его и передают в `list`. */
  readonly address: string;
  /** Есть ли токен для этого адреса; значение не отдаётся. */
  readonly hasToken: boolean;
  /** Запись настройки не разобралась. */
  readonly invalid?: true;
}

export interface TrackerProvider {
  hubs(): Promise<readonly Hub[]>;
  /** Открытые задачи или MR проекта: `проект` - числовой id или `группа/имя`. */
  list(hub: string, kind: Kind, project: string): Promise<Listing>;
}
