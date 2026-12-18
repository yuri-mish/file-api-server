import { api } from './api';
import { LANGS, LANG_NAMES, useI18n, type Lang } from './i18n';

/**
 * Перемикач мови інтерфейсу. Якщо клієнт увійшов, той самий вибір
 * записується в обліковий запис — щоб листи приходили його мовою.
 */
export function LangSwitch({ syncToAccount = false }: { syncToAccount?: boolean }) {
  const { lang, setLang } = useI18n();

  return (
    <select
      className="lang"
      value={lang}
      aria-label="Language"
      onChange={(e) => {
        const next = e.target.value as Lang;
        setLang(next);
        if (syncToAccount) api.setLang(next).catch(() => { /* мова листів — не критично */ });
      }}
    >
      {LANGS.map((l) => <option key={l} value={l}>{LANG_NAMES[l]}</option>)}
    </select>
  );
}
