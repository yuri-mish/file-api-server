import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
// Перелік мов — той самий файл, що й на сервері: @shared вказує на ../src
import { DEFAULT_LANG, isLang, LANGS, LANG_NAMES, LOCALES, type Lang } from '@shared/langs';

export { LANGS, LANG_NAMES, type Lang };

/** Форми множини: укр і нім/англ рахуються по-різному */
type Forms = [string, string, string];
function plural(lang: Lang, n: number, forms: Forms): string {
  if (lang !== 'uk') return n === 1 ? forms[0] : forms[1];
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return forms[0];
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return forms[1];
  return forms[2];
}

const uk = {
  brand: 'сховище файлів',
  loading: 'Завантаження…',
  signOut: 'Вийти',
  auth: {
    login: 'Вхід',
    register: 'Реєстрація',
    name: 'Назва клієнта',
    nameHint: 'Малі літери, цифри, «-» і «_». Її побачать у назвах бакетів.',
    email: 'Пошта',
    password: 'Пароль',
    passwordHint: 'Не менше 8 символів.',
    submitLogin: 'Увійти',
    submitRegister: 'Зареєструватися',
    busy: 'Хвилинку…',
    afterRegister: 'Після реєстрації доступ вмикає адміністратор. Ключ з\'явиться в кабінеті одразу після цього.',
  },
  status: {
    pending: 'очікує підтвердження',
    active: 'активний',
    blocked: 'заблокований',
    pendingNote: 'Заявку надіслано. Поки адміністратор її не підтвердить, ключ не видається і бакети не створюються.',
    blockedNote: 'Доступ зупинено адміністратором. Ключі не працюють, нові бакети не створюються.',
  },
  key: {
    title: 'Ключ доступу',
    none: 'Ключа ще немає. Згенеруйте його, щоб звертатися до API.',
    colStart: 'Початок',
    colIssued: 'Видано',
    colState: 'Стан',
    live: 'діючий',
    until: (d: string) => `діє до ${d}`,
    dead: 'вимкнений',
    generate: 'Згенерувати ключ',
    regenerate: 'Перегенерувати ключ',
    confirm: 'Згенерувати новий ключ? Поточний працюватиме ще 24 години, потім вимкнеться.',
    once: 'Ключ показано ОДИН раз — у базі зберігається лише його відбиток. Скопіюйте зараз.',
    grace: (h: number) => ` Попередній ключ діятиме ще ${h} год.`,
    copy: 'Копіювати',
  },
  buckets: {
    title: 'Бакети',
    of: (a: number, b: number) => `${a} з ${b}`,
    colName: 'Назва',
    colFiles: 'Файлів',
    colUsed: 'Зайнято',
    colVersions: 'Версій',
    colTtl: 'Термін',
    forever: 'безстроково',
    of2: (used: string, quota: string) => `${used} з ${quota}`,
    delete: 'Видалити',
    deleteWithFiles: 'Видалити з файлами',
    confirmDelete: (n: string) => `Видалити бакет «${n}»?`,
    confirmForce: (n: string, c: number) =>
      `У бакеті «${n}» ${c} ${plural('uk', c, ['файл', 'файли', 'файлів'])}.\n\n`
      + 'Їх буде знищено НАЗАВЖДИ разом із байтами на диску. Відновити буде неможливо.\n\n'
      + 'Щоб підтвердити, введіть назву бакета:',
    deleted: (n: string) => `Бакет «${n}» видалено`,
    destroyed: (n: string, f: number, v: number, b: string) =>
      `Бакет «${n}» знищено: файлів ${f}, версій ${v}, звільнено ${b}`,
    cancelled: 'Видалення скасовано',
    limitReached: 'Досягнуто ліміту бакетів. Більше може додати адміністратор.',
    create: 'Створити бакет',
    keep: 'Версій',
    store: 'Зберігати',
    namePlaceholder: 'orders',
    units: {
      weeks: ['тиждень', 'тижні', 'тижнів'] as Forms,
      months: ['місяць', 'місяці', 'місяців'] as Forms,
      years: ['рік', 'роки', 'років'] as Forms,
    },
  },
  files: {
    title: 'Файли',
    bucket: 'Бакет',
    search: 'Пошук за назвою',
    searchHint: 'частина назви',
    upload: 'Завантажити файл',
    uploaded: (n: string) => `Файл «${n}» завантажено`,
    empty: 'У цьому бакеті ще немає файлів.',
    nothingFound: 'Нічого не знайдено.',
    noBuckets: 'Спершу створіть бакет — файли зберігаються в ньому.',
    notUploaded: 'без вмісту',
    colName: 'Назва', colSize: 'Розмір', colType: 'Тип', colDate: 'Завантажено',
    colKey: 'Ключ', showKey: 'показати технічні поля (ключ і тип)',
    download: 'Скачати', links: 'Посилання', delete: 'Видалити',
    linksCount: (n: number) => `Діючих посилань: ${n}`,
    shared: 'є посилання',
    confirmDelete: (n: string) => `Видалити файл «${n}»? Його ще можна відновити протягом 30 днів.`,
    deleted: (n: string) => `Файл «${n}» видалено`,
    linksFor: 'Постійні посилання на', close: 'Закрити',
    linksNote: 'Постійне посилання відкривається без ключа й без входу. Його можна відкликати будь-коли — тоді воно одразу перестане працювати.',
    colLink: 'Посилання', colOpened: 'Відкривали', colState: 'Стан',
    linkForever: 'безстрокове', linkDead: 'відкликане',
    newLink: 'Створити посилання', revoke: 'Відкликати',
    confirmRevoke: 'Відкликати це посилання? Усі, хто ним користується, втратять доступ.',
  },
  admin: {
    title: 'адміністрування',
    password: 'Пароль адміністратора',
    passwordHint: 'Пароль зберігається лише у вкладці браузера (sessionStorage) і зникає, коли ви її закриєте.',
    passRejected: 'Пароль не прийнято',
    refresh: 'Оновити',
    clients: 'Клієнти',
    keys: 'Ключі',
    selfSignup: 'Клієнти реєструються самі на',
    signupNote: 'Поки заявку не підтверджено, ключ не видається і бакети не створюються.',
    // клієнти
    client: 'Клієнт',
    email: 'Пошта',
    state: 'Стан',
    bucketsCount: 'Бакетів',
    liveKeys: 'Діючих ключів',
    requested: 'Заявка',
    approvedAt: 'Підтверджено',
    approve: 'Підтвердити',
    reject: 'Відхилити',
    block: 'Заблокувати',
    unblock: 'Розблокувати',
    bucketsFirst: 'спочатку видаліть бакети',
    noClients: 'Клієнтів немає',
    approved: (n: string) => `Клієнта «${n}» підтверджено.`,
    mailSent: (e: string) => `Лист надіслано на ${e}`,
    mailFailed: 'Лист НЕ надіслано: пошта не налаштована',
    confirmBlock: (n: string) =>
      `Заблокувати клієнта «${n}»? Його ключі перестануть працювати протягом хвилини.`,
    blocked: 'Клієнта заблоковано',
    unblocked: 'Клієнта розблоковано',
    confirmDeleteClient: (n: string) => `Видалити клієнта «${n}» назавжди?\n\n`
      + 'Його ключі буде знищено, інтеграція перестане працювати одразу. Скасувати це неможливо.',
    clientDeleted: (n: string, k: number) => `Клієнта «${n}» видалено, ключів знищено: ${k}`,
    // бакети
    newBucket: 'Новий бакет',
    owner: 'Власник (клієнт)',
    nobody: 'нічий',
    quotaMb: 'Квота, МБ',
    maxFileMb: 'Макс. файл, МБ',
    maxFile: 'Макс. файл',
    keepVersions: 'Версій зберігати',
    archive: 'Архів після',
    noQuotaShort: 'без квоти',
    usedOf: (q: string, p: number) => `з ${q} · ${p}%`,
    create: 'Створити',
    nameHint: 'Назва стає текою на диску: малі літери, цифри, «-» і «_». Порожнє «Зберігати» — безстроково.',
    noBuckets: 'Бакетів немає',
    bucketCreated: (n: string) => `Бакет «${n}» створено`,
    bucketKept: 'Бакет видалено, тека на диску лишилась',
    edit: 'Змінити',
    settings: 'Налаштування бакета',
    ownerHint: 'Власник (клієнт із ключа; порожнє — нічий)',
    ttlHint: 'Зберігати (напр. «5 years», порожнє — безстроково)',
    quotaHint: 'Квота, МБ (порожнє — без обмеження)',
    maxHint: 'Макс. розмір файлу, МБ',
    keepHint: 'Скільки версій зберігати',
    archiveHint: 'Архівувати після',
    cancel: 'Скасувати',
    save: 'Зберегти',
    settingsSaved: (n: string) => `Налаштування «${n}» збережено`,
    // ключі
    newKey: 'Новий ключ',
    issue: 'Видати',
    issued: 'Видано',
    keyPrefix: 'Початок ключа',
    valid: 'діє',
    revokedAt: (d: string) => `відкликано ${d}`,
    revoke: 'Відкликати',
    noKeys: 'Ключів немає',
    keyOnce: 'Ключ показано ОДИН раз — у базі зберігається лише його sha256. Скопіюйте зараз.',
    copied: 'Скопійовано',
    confirmRevoke: 'Відкликати ключ? Клієнт перестане працювати протягом хвилини.',
    keyRevoked: 'Ключ відкликано',
  },
  intervalForms: {
    years: ['рік', 'роки', 'років'] as Forms,
    months: ['місяць', 'місяці', 'місяців'] as Forms,
    days: ['день', 'дні', 'днів'] as Forms,
    hours: ['година', 'години', 'годин'] as Forms,
    minutes: ['хвилина', 'хвилини', 'хвилин'] as Forms,
  },
  bytes: ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'],
  noQuota: 'без обмеження',
  errors: {
    invalid_name: 'Назва має складатися з малих літер, цифр, «-» і «_» (від 2 до 31 символу).',
    invalid_email: 'Схоже, пошта вказана неправильно.',
    weak_password: 'Пароль має бути не коротшим за 8 символів.',
    name_taken: 'Ця назва вже зайнята.',
    account_exists: 'Такі назва або пошта вже зареєстровані.',
    credentials_required: 'Вкажіть пошту й пароль.',
    wrong_credentials: 'Невірна пошта або пароль.',
    not_signed_in: 'Сесія завершилася — увійдіть ще раз.',
    account_pending: 'Обліковий запис ще не підтверджено адміністратором.',
    account_blocked: 'Обліковий запис заблоковано.',
    invalid_credentials: 'Доступ відхилено.',
    bucket_exists: 'Бакет із такою назвою вже існує.',
    bucket_not_found: 'Бакет не знайдено.',
    bucket_not_empty: 'Бакет не порожній.',
    bucket_limit: 'Досягнуто ліміту бакетів.',
    nothing_to_update: 'Нічого змінювати.',
    validation: 'Невірне значення в одному з полів.',
    storage_error: 'Не вдалося створити теку на диску.',
    quota_exceeded: 'Перевищено квоту бакета.',
    too_large: 'Файл більший за дозволений розмір.',
    not_found: 'Не знайдено.',
    internal: 'Внутрішня помилка сервісу.',
    invalid_lang: 'Непідтримувана мова.',
    client_not_found: 'Клієнта не знайдено.',
    client_has_buckets: 'У клієнта є бакети — спочатку видаліть їх.',
    invalid_client: 'Вкажіть назву клієнта (до 60 символів).',
    key_not_found: 'Ключ не знайдено.',
    already_revoked: 'Ключ уже відкликано.',
    admin_disabled: 'ADMIN_PASS не заданий у .env — адмінку вимкнено.',
  } as Record<string, string>,
};

type Dict = typeof uk;

const en: Dict = {
  brand: 'file storage',
  loading: 'Loading…',
  signOut: 'Sign out',
  auth: {
    login: 'Sign in',
    register: 'Sign up',
    name: 'Client name',
    nameHint: 'Lowercase letters, digits, “-” and “_”. It shows up in bucket names.',
    email: 'Email',
    password: 'Password',
    passwordHint: 'At least 8 characters.',
    submitLogin: 'Sign in',
    submitRegister: 'Create account',
    busy: 'One moment…',
    afterRegister: 'An administrator enables access after sign-up. The key appears in your dashboard right after that.',
  },
  status: {
    pending: 'waiting for approval',
    active: 'active',
    blocked: 'blocked',
    pendingNote: 'Your request has been sent. Until an administrator approves it, no key is issued and no buckets can be created.',
    blockedNote: 'Access has been stopped by an administrator. Keys do not work, new buckets cannot be created.',
  },
  key: {
    title: 'Access key',
    none: 'No key yet. Generate one to call the API.',
    colStart: 'Prefix',
    colIssued: 'Issued',
    colState: 'State',
    live: 'active',
    until: (d: string) => `works until ${d}`,
    dead: 'disabled',
    generate: 'Generate key',
    regenerate: 'Regenerate key',
    confirm: 'Generate a new key? The current one keeps working for 24 hours, then stops.',
    once: 'The key is shown ONCE — only its fingerprint is stored. Copy it now.',
    grace: (h: number) => ` The previous key stays valid for ${h} more hours.`,
    copy: 'Copy',
  },
  buckets: {
    title: 'Buckets',
    of: (a: number, b: number) => `${a} of ${b}`,
    colName: 'Name',
    colFiles: 'Files',
    colUsed: 'Used',
    colVersions: 'Versions',
    colTtl: 'Retention',
    forever: 'unlimited',
    of2: (used: string, quota: string) => `${used} of ${quota}`,
    delete: 'Delete',
    deleteWithFiles: 'Delete with files',
    confirmDelete: (n: string) => `Delete bucket “${n}”?`,
    confirmForce: (n: string, c: number) =>
      `Bucket “${n}” holds ${c} ${c === 1 ? 'file' : 'files'}.\n\n`
      + 'They will be destroyed PERMANENTLY together with the bytes on disk. This cannot be undone.\n\n'
      + 'Type the bucket name to confirm:',
    deleted: (n: string) => `Bucket “${n}” deleted`,
    destroyed: (n: string, f: number, v: number, b: string) =>
      `Bucket “${n}” destroyed: ${f} file(s), ${v} version(s), ${b} freed`,
    cancelled: 'Deletion cancelled',
    limitReached: 'Bucket limit reached. An administrator can raise it.',
    create: 'Create bucket',
    keep: 'Versions',
    store: 'Keep for',
    namePlaceholder: 'orders',
    units: {
      weeks: ['week', 'weeks', 'weeks'] as Forms,
      months: ['month', 'months', 'months'] as Forms,
      years: ['year', 'years', 'years'] as Forms,
    },
  },
  files: {
    title: 'Files',
    bucket: 'Bucket',
    search: 'Search by name',
    searchHint: 'part of the name',
    upload: 'Upload a file',
    uploaded: (n: string) => `File “${n}” uploaded`,
    empty: 'This bucket has no files yet.',
    nothingFound: 'Nothing found.',
    noBuckets: 'Create a bucket first — files live inside one.',
    notUploaded: 'no content',
    colName: 'Name', colSize: 'Size', colType: 'Type', colDate: 'Uploaded',
    colKey: 'Key', showKey: 'show technical fields (key and type)',
    download: 'Download', links: 'Links', delete: 'Delete',
    linksCount: (n: number) => `Active links: ${n}`,
    shared: 'shared',
    confirmDelete: (n: string) => `Delete file “${n}”? It can still be restored within 30 days.`,
    deleted: (n: string) => `File “${n}” deleted`,
    linksFor: 'Permanent links for', close: 'Close',
    linksNote: 'A permanent link opens without a key and without signing in. You can revoke it at any time — it stops working immediately.',
    colLink: 'Link', colOpened: 'Opened', colState: 'State',
    linkForever: 'permanent', linkDead: 'revoked',
    newLink: 'Create link', revoke: 'Revoke',
    confirmRevoke: 'Revoke this link? Everyone using it loses access.',
  },
  admin: {
    title: 'administration',
    password: 'Administrator password',
    passwordHint: 'The password is kept only in this browser tab (sessionStorage) and disappears when you close it.',
    passRejected: 'Password rejected',
    refresh: 'Refresh',
    clients: 'Clients',
    keys: 'Keys',
    selfSignup: 'Clients sign up themselves at',
    signupNote: 'Until a request is approved, no key is issued and no buckets can be created.',
    client: 'Client',
    email: 'Email',
    state: 'State',
    bucketsCount: 'Buckets',
    liveKeys: 'Live keys',
    requested: 'Requested',
    approvedAt: 'Approved',
    approve: 'Approve',
    reject: 'Reject',
    block: 'Block',
    unblock: 'Unblock',
    bucketsFirst: 'delete the buckets first',
    noClients: 'No clients',
    approved: (n: string) => `Client “${n}” approved.`,
    mailSent: (e: string) => `Email sent to ${e}`,
    mailFailed: 'Email NOT sent: mail is not configured',
    confirmBlock: (n: string) => `Block client “${n}”? Their keys stop working within a minute.`,
    blocked: 'Client blocked',
    unblocked: 'Client unblocked',
    confirmDeleteClient: (n: string) => `Delete client “${n}” permanently?\n\n`
      + 'Their keys will be destroyed and the integration stops immediately. This cannot be undone.',
    clientDeleted: (n: string, k: number) => `Client “${n}” deleted, keys destroyed: ${k}`,
    newBucket: 'New bucket',
    owner: 'Owner (client)',
    nobody: 'nobody',
    quotaMb: 'Quota, MB',
    maxFileMb: 'Max file, MB',
    maxFile: 'Max file',
    keepVersions: 'Keep versions',
    archive: 'Archive after',
    noQuotaShort: 'no quota',
    usedOf: (q: string, p: number) => `of ${q} · ${p}%`,
    create: 'Create',
    nameHint: 'The name becomes a directory on disk: lowercase letters, digits, “-” and “_”. Empty “Keep for” means unlimited.',
    noBuckets: 'No buckets',
    bucketCreated: (n: string) => `Bucket “${n}” created`,
    bucketKept: 'Bucket deleted, the directory on disk is kept',
    edit: 'Edit',
    settings: 'Bucket settings',
    ownerHint: 'Owner (client from the key; empty = nobody)',
    ttlHint: 'Keep for (e.g. “5 years”, empty = unlimited)',
    quotaHint: 'Quota, MB (empty = unlimited)',
    maxHint: 'Max file size, MB',
    keepHint: 'Versions to keep',
    archiveHint: 'Archive after',
    cancel: 'Cancel',
    save: 'Save',
    settingsSaved: (n: string) => `Settings for “${n}” saved`,
    newKey: 'New key',
    issue: 'Issue',
    issued: 'Issued',
    keyPrefix: 'Key prefix',
    valid: 'valid',
    revokedAt: (d: string) => `revoked ${d}`,
    revoke: 'Revoke',
    noKeys: 'No keys',
    keyOnce: 'The key is shown ONCE — only its sha256 is stored. Copy it now.',
    copied: 'Copied',
    confirmRevoke: 'Revoke the key? The client stops working within a minute.',
    keyRevoked: 'Key revoked',
  },
  intervalForms: {
    years: ['year', 'years', 'years'] as Forms,
    months: ['month', 'months', 'months'] as Forms,
    days: ['day', 'days', 'days'] as Forms,
    hours: ['hour', 'hours', 'hours'] as Forms,
    minutes: ['minute', 'minutes', 'minutes'] as Forms,
  },
  bytes: ['B', 'KB', 'MB', 'GB', 'TB'],
  noQuota: 'unlimited',
  errors: {
    invalid_name: 'The name may contain lowercase letters, digits, “-” and “_” (2 to 31 characters).',
    invalid_email: 'That email address does not look valid.',
    weak_password: 'The password must be at least 8 characters long.',
    name_taken: 'This name is already taken.',
    account_exists: 'That name or email is already registered.',
    credentials_required: 'Enter your email and password.',
    wrong_credentials: 'Wrong email or password.',
    not_signed_in: 'Your session has ended — please sign in again.',
    account_pending: 'The account has not been approved by an administrator yet.',
    account_blocked: 'The account is blocked.',
    invalid_credentials: 'Access denied.',
    bucket_exists: 'A bucket with this name already exists.',
    bucket_not_found: 'Bucket not found.',
    bucket_not_empty: 'The bucket is not empty.',
    bucket_limit: 'Bucket limit reached.',
    nothing_to_update: 'Nothing to change.',
    validation: 'One of the fields has an invalid value.',
    storage_error: 'Could not create the directory on disk.',
    quota_exceeded: 'Bucket quota exceeded.',
    too_large: 'The file is larger than allowed.',
    not_found: 'Not found.',
    internal: 'Internal service error.',
    invalid_lang: 'Unsupported language.',
    client_not_found: 'Client not found.',
    client_has_buckets: 'The client still has buckets — delete them first.',
    invalid_client: 'Enter a client name (up to 60 characters).',
    key_not_found: 'Key not found.',
    already_revoked: 'The key is already revoked.',
    admin_disabled: 'ADMIN_PASS is not set in .env — the admin area is off.',
  },
};

const de: Dict = {
  brand: 'Dateispeicher',
  loading: 'Wird geladen…',
  signOut: 'Abmelden',
  auth: {
    login: 'Anmelden',
    register: 'Registrieren',
    name: 'Kundenname',
    nameHint: 'Kleinbuchstaben, Ziffern, „-“ und „_“. Er erscheint in den Bucket-Namen.',
    email: 'E-Mail',
    password: 'Passwort',
    passwordHint: 'Mindestens 8 Zeichen.',
    submitLogin: 'Anmelden',
    submitRegister: 'Konto anlegen',
    busy: 'Einen Moment…',
    afterRegister: 'Nach der Registrierung schaltet ein Administrator den Zugang frei. Der Schlüssel erscheint danach sofort im Kundenbereich.',
  },
  status: {
    pending: 'wartet auf Freigabe',
    active: 'aktiv',
    blocked: 'gesperrt',
    pendingNote: 'Ihre Anfrage wurde gesendet. Bis ein Administrator sie freigibt, wird kein Schlüssel ausgegeben und es lassen sich keine Buckets anlegen.',
    blockedNote: 'Der Zugang wurde vom Administrator gestoppt. Schlüssel funktionieren nicht, neue Buckets lassen sich nicht anlegen.',
  },
  key: {
    title: 'Zugriffsschlüssel',
    none: 'Noch kein Schlüssel vorhanden. Erzeugen Sie einen, um die API zu nutzen.',
    colStart: 'Anfang',
    colIssued: 'Ausgestellt',
    colState: 'Status',
    live: 'gültig',
    until: (d: string) => `gültig bis ${d}`,
    dead: 'deaktiviert',
    generate: 'Schlüssel erzeugen',
    regenerate: 'Schlüssel neu erzeugen',
    confirm: 'Neuen Schlüssel erzeugen? Der aktuelle gilt noch 24 Stunden und wird danach abgeschaltet.',
    once: 'Der Schlüssel wird NUR EINMAL angezeigt — gespeichert wird nur sein Fingerabdruck. Jetzt kopieren.',
    grace: (h: number) => ` Der vorherige Schlüssel gilt noch ${h} Stunden.`,
    copy: 'Kopieren',
  },
  buckets: {
    title: 'Buckets',
    of: (a: number, b: number) => `${a} von ${b}`,
    colName: 'Name',
    colFiles: 'Dateien',
    colUsed: 'Belegt',
    colVersions: 'Versionen',
    colTtl: 'Aufbewahrung',
    forever: 'unbegrenzt',
    of2: (used: string, quota: string) => `${used} von ${quota}`,
    delete: 'Löschen',
    deleteWithFiles: 'Mit Dateien löschen',
    confirmDelete: (n: string) => `Bucket „${n}“ löschen?`,
    confirmForce: (n: string, c: number) =>
      `Im Bucket „${n}“ ${c === 1 ? 'liegt 1 Datei' : `liegen ${c} Dateien`}.\n\n`
      + 'Sie werden ENDGÜLTIG zusammen mit den Daten auf der Festplatte gelöscht. Das lässt sich nicht rückgängig machen.\n\n'
      + 'Zum Bestätigen den Bucket-Namen eingeben:',
    deleted: (n: string) => `Bucket „${n}“ gelöscht`,
    destroyed: (n: string, f: number, v: number, b: string) =>
      `Bucket „${n}“ gelöscht: ${f} Datei(en), ${v} Version(en), ${b} freigegeben`,
    cancelled: 'Löschen abgebrochen',
    limitReached: 'Bucket-Limit erreicht. Ein Administrator kann es erhöhen.',
    create: 'Bucket anlegen',
    keep: 'Versionen',
    store: 'Aufbewahren',
    namePlaceholder: 'orders',
    units: {
      weeks: ['Woche', 'Wochen', 'Wochen'] as Forms,
      months: ['Monat', 'Monate', 'Monate'] as Forms,
      years: ['Jahr', 'Jahre', 'Jahre'] as Forms,
    },
  },
  files: {
    title: 'Dateien',
    bucket: 'Bucket',
    search: 'Nach Namen suchen',
    searchHint: 'Teil des Namens',
    upload: 'Datei hochladen',
    uploaded: (n: string) => `Datei „${n}“ hochgeladen`,
    empty: 'In diesem Bucket liegen noch keine Dateien.',
    nothingFound: 'Nichts gefunden.',
    noBuckets: 'Legen Sie zuerst einen Bucket an — Dateien liegen immer in einem Bucket.',
    notUploaded: 'ohne Inhalt',
    colName: 'Name', colSize: 'Größe', colType: 'Typ', colDate: 'Hochgeladen',
    colKey: 'Schlüssel', showKey: 'technische Felder anzeigen (Schlüssel und Typ)',
    download: 'Herunterladen', links: 'Links', delete: 'Löschen',
    linksCount: (n: number) => `Aktive Links: ${n}`,
    shared: 'geteilt',
    confirmDelete: (n: string) => `Datei „${n}“ löschen? Sie lässt sich noch 30 Tage wiederherstellen.`,
    deleted: (n: string) => `Datei „${n}“ gelöscht`,
    linksFor: 'Dauerhafte Links für', close: 'Schließen',
    linksNote: 'Ein dauerhafter Link öffnet sich ohne Schlüssel und ohne Anmeldung. Sie können ihn jederzeit widerrufen — er funktioniert dann sofort nicht mehr.',
    colLink: 'Link', colOpened: 'Geöffnet', colState: 'Status',
    linkForever: 'dauerhaft', linkDead: 'widerrufen',
    newLink: 'Link erstellen', revoke: 'Widerrufen',
    confirmRevoke: 'Diesen Link widerrufen? Alle, die ihn nutzen, verlieren den Zugriff.',
  },
  admin: {
    title: 'Verwaltung',
    password: 'Administrator-Passwort',
    passwordHint: 'Das Passwort bleibt nur in diesem Browser-Tab (sessionStorage) und verschwindet beim Schließen.',
    passRejected: 'Passwort abgelehnt',
    refresh: 'Aktualisieren',
    clients: 'Kunden',
    keys: 'Schlüssel',
    selfSignup: 'Kunden registrieren sich selbst unter',
    signupNote: 'Solange die Anfrage nicht freigegeben ist, wird kein Schlüssel ausgegeben und es entstehen keine Buckets.',
    client: 'Kunde',
    email: 'E-Mail',
    state: 'Status',
    bucketsCount: 'Buckets',
    liveKeys: 'Gültige Schlüssel',
    requested: 'Angefragt',
    approvedAt: 'Freigegeben',
    approve: 'Freigeben',
    reject: 'Ablehnen',
    block: 'Sperren',
    unblock: 'Entsperren',
    bucketsFirst: 'zuerst die Buckets löschen',
    noClients: 'Keine Kunden',
    approved: (n: string) => `Kunde „${n}“ freigegeben.`,
    mailSent: (e: string) => `E-Mail an ${e} gesendet`,
    mailFailed: 'E-Mail NICHT gesendet: Mailversand ist nicht konfiguriert',
    confirmBlock: (n: string) =>
      `Kunde „${n}“ sperren? Seine Schlüssel funktionieren innerhalb einer Minute nicht mehr.`,
    blocked: 'Kunde gesperrt',
    unblocked: 'Kunde entsperrt',
    confirmDeleteClient: (n: string) => `Kunde „${n}“ endgültig löschen?\n\n`
      + 'Seine Schlüssel werden vernichtet, die Integration stoppt sofort. Nicht umkehrbar.',
    clientDeleted: (n: string, k: number) => `Kunde „${n}“ gelöscht, vernichtete Schlüssel: ${k}`,
    newBucket: 'Neuer Bucket',
    owner: 'Eigentümer (Kunde)',
    nobody: 'niemand',
    quotaMb: 'Kontingent, MB',
    maxFileMb: 'Max. Datei, MB',
    maxFile: 'Max. Datei',
    keepVersions: 'Versionen behalten',
    archive: 'Archiv nach',
    noQuotaShort: 'ohne Kontingent',
    usedOf: (q: string, p: number) => `von ${q} · ${p}%`,
    create: 'Anlegen',
    nameHint: 'Der Name wird zum Verzeichnis: Kleinbuchstaben, Ziffern, „-“ und „_“. Leeres „Aufbewahren“ bedeutet unbegrenzt.',
    noBuckets: 'Keine Buckets',
    bucketCreated: (n: string) => `Bucket „${n}“ angelegt`,
    bucketKept: 'Bucket gelöscht, das Verzeichnis bleibt bestehen',
    edit: 'Bearbeiten',
    settings: 'Bucket-Einstellungen',
    ownerHint: 'Eigentümer (Kunde aus dem Schlüssel; leer = niemand)',
    ttlHint: 'Aufbewahren (z. B. „5 years“, leer = unbegrenzt)',
    quotaHint: 'Kontingent, MB (leer = unbegrenzt)',
    maxHint: 'Max. Dateigröße, MB',
    keepHint: 'Wie viele Versionen behalten',
    archiveHint: 'Archivieren nach',
    cancel: 'Abbrechen',
    save: 'Speichern',
    settingsSaved: (n: string) => `Einstellungen für „${n}“ gespeichert`,
    newKey: 'Neuer Schlüssel',
    issue: 'Ausstellen',
    issued: 'Ausgestellt',
    keyPrefix: 'Schlüsselanfang',
    valid: 'gültig',
    revokedAt: (d: string) => `widerrufen ${d}`,
    revoke: 'Widerrufen',
    noKeys: 'Keine Schlüssel',
    keyOnce: 'Der Schlüssel wird NUR EINMAL angezeigt — gespeichert wird nur sein sha256. Jetzt kopieren.',
    copied: 'Kopiert',
    confirmRevoke: 'Schlüssel widerrufen? Der Kunde stoppt innerhalb einer Minute.',
    keyRevoked: 'Schlüssel widerrufen',
  },
  intervalForms: {
    years: ['Jahr', 'Jahre', 'Jahre'] as Forms,
    months: ['Monat', 'Monate', 'Monate'] as Forms,
    days: ['Tag', 'Tage', 'Tage'] as Forms,
    hours: ['Stunde', 'Stunden', 'Stunden'] as Forms,
    minutes: ['Minute', 'Minuten', 'Minuten'] as Forms,
  },
  bytes: ['B', 'KB', 'MB', 'GB', 'TB'],
  noQuota: 'unbegrenzt',
  errors: {
    invalid_name: 'Der Name darf Kleinbuchstaben, Ziffern, „-“ und „_“ enthalten (2 bis 31 Zeichen).',
    invalid_email: 'Diese E-Mail-Adresse sieht nicht gültig aus.',
    weak_password: 'Das Passwort muss mindestens 8 Zeichen lang sein.',
    name_taken: 'Dieser Name ist bereits vergeben.',
    account_exists: 'Name oder E-Mail sind bereits registriert.',
    credentials_required: 'Bitte E-Mail und Passwort eingeben.',
    wrong_credentials: 'Falsche E-Mail oder falsches Passwort.',
    not_signed_in: 'Die Sitzung ist abgelaufen — bitte erneut anmelden.',
    account_pending: 'Das Konto wurde noch nicht von einem Administrator freigegeben.',
    account_blocked: 'Das Konto ist gesperrt.',
    invalid_credentials: 'Zugriff verweigert.',
    bucket_exists: 'Ein Bucket mit diesem Namen existiert bereits.',
    bucket_not_found: 'Bucket nicht gefunden.',
    bucket_not_empty: 'Der Bucket ist nicht leer.',
    bucket_limit: 'Bucket-Limit erreicht.',
    nothing_to_update: 'Nichts zu ändern.',
    validation: 'Eines der Felder hat einen ungültigen Wert.',
    storage_error: 'Das Verzeichnis auf der Festplatte konnte nicht angelegt werden.',
    quota_exceeded: 'Bucket-Kontingent überschritten.',
    too_large: 'Die Datei ist größer als erlaubt.',
    not_found: 'Nicht gefunden.',
    internal: 'Interner Fehler des Dienstes.',
    invalid_lang: 'Nicht unterstützte Sprache.',
    client_not_found: 'Kunde nicht gefunden.',
    client_has_buckets: 'Der Kunde hat noch Buckets — diese zuerst löschen.',
    invalid_client: 'Kundennamen angeben (bis 60 Zeichen).',
    key_not_found: 'Schlüssel nicht gefunden.',
    already_revoked: 'Der Schlüssel ist bereits widerrufen.',
    admin_disabled: 'ADMIN_PASS fehlt in .env — der Adminbereich ist aus.',
  },
};

const DICTS: Record<Lang, Dict> = { uk, en, de };

const STORAGE_KEY = 'fileApiLang';

export function detectLang(): Lang {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (isLang(saved)) return saved;
  for (const l of navigator.languages ?? [navigator.language]) {
    const short = l.slice(0, 2).toLowerCase();
    if (isLang(short)) return short;
  }
  return DEFAULT_LANG;
}

interface Ctx {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: Dict;
  /** Розмір у байтах мовою інтерфейсу */
  bytes: (n: string | number | null) => string;
  /** Інтервал з pg ({years: 5}) словами */
  interval: (v: Record<string, number> | null) => string;
  /** Дата з часом — там, де важлива точність */
  date: (s: string | null) => string;
  /** Тільки дата: у списках так компактніше */
  dateShort: (s: string | null) => string;
  plural: (n: number, forms: Forms) => string;
}

const I18n = createContext<Ctx | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(detectLang);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, lang);
    document.documentElement.lang = lang;
  }, [lang]);

  const t = DICTS[lang];
  const value: Ctx = {
    lang,
    setLang: setLangState,
    t,
    plural: (n, forms) => plural(lang, n, forms),
    bytes: (n) => {
      if (n === null) return t.noQuota;
      let v = Number(n);
      if (v < 1024) return `${v} ${t.bytes[0]}`;
      let i = 0;
      do { v /= 1024; i++; } while (v >= 1024 && i < t.bytes.length - 1);
      return `${v.toFixed(v < 10 ? 1 : 0)} ${t.bytes[i]}`;
    },
    interval: (v) => (v
      ? Object.entries(v)
        .filter(([, n]) => n)
        .map(([k, n]) => `${n} ${plural(lang, n, (t.intervalForms as any)[k] ?? [k, k, k])}`)
        .join(' ')
      : ''),
    date: (s) => (s
      ? new Date(s).toLocaleString(LOCALES[lang], { dateStyle: 'medium', timeStyle: 'short' })
      : '—'),
    dateShort: (s) => (s
      ? new Date(s).toLocaleDateString(LOCALES[lang], { day: '2-digit', month: '2-digit', year: 'numeric' })
      : '—'),
  };

  return <I18n.Provider value={value}>{children}</I18n.Provider>;
}

export function useI18n(): Ctx {
  const ctx = useContext(I18n);
  if (!ctx) throw new Error('useI18n поза I18nProvider');
  return ctx;
}

/** Текст помилки: спершу за кодом від сервера, інакше — те, що прислав сервер */
export function errorText(t: Dict, e: unknown): string {
  const code = (e as { code?: string })?.code;
  if (code && t.errors[code]) return t.errors[code];
  return (e as Error)?.message ?? String(e);
}
