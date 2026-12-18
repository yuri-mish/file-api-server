/**
 * Піктограми для кнопок дій. Вбудований SVG: без зовнішніх шрифтів і запитів,
 * чіткий на будь-якій щільності екрана, колір успадковується від кнопки.
 */
const base = {
  width: 16,
  height: 16,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
};

/** Стрілка вниз на підставку — скачати */
export const IconDownload = () => (
  <svg {...base}>
    <path d="M12 3v12" />
    <path d="m7 10 5 5 5-5" />
    <path d="M4 21h16" />
  </svg>
);

/** Ланка ланцюга — посилання */
export const IconLink = () => (
  <svg {...base}>
    <path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1" />
    <path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1" />
  </svg>
);

/** Кошик — видалити */
export const IconTrash = () => (
  <svg {...base}>
    <path d="M4 7h16" />
    <path d="M10 11v6M14 11v6" />
    <path d="M6 7l1 13h10l1-13" />
    <path d="M9 7V4h6v3" />
  </svg>
);

/** Кошик із попередженням — видалити разом із вмістом */
export const IconTrashAlert = () => (
  <svg {...base}>
    <path d="M3 6h12" />
    <path d="M8 10v5M11 10v5" />
    <path d="M5 6l.8 12h7.4L15 6" />
    <path d="M7 6V3h5v3" />
    <path d="M19 8v5" />
    <path d="M19 17h.01" />
  </svg>
);
