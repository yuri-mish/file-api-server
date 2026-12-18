/** Спільний набір, який каркас адмінки передає кожній вкладці */
export interface TabProps<T> {
  items: T[];
  busy: boolean;
  /** Виконати дію: показує помилку й блокує кнопки, поки триває */
  run: (fn: () => Promise<unknown>) => Promise<void>;
  /** Повідомлення, що саме сталося */
  say: (text: string, kind?: 'ok' | 'err') => void;
  /** Перечитати всі три списки */
  refresh: () => Promise<void>;
}
