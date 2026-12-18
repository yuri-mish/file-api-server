import nodemailer from 'nodemailer';
import { cfg } from './config.js';
import { DEFAULT_LANG, isLang, type Lang } from './langs.js';
import { getLogger } from './logging/logger.js';
import { maskEmail } from './logging/redact.js';

const log = getLogger('mail');

// Перелік мов спільний із кабінетом — лежить у langs.ts
export { LANGS, isLang } from './langs.js';

const configured = Boolean(cfg.mail.host && cfg.mail.user);
if (!configured) log.warn({ op: 'mail.config' }, 'SMTP not configured, mail disabled');

// Без налаштувань або в сухому режимі лист нікуди не йде, але код лишається тим самим
const transporter = configured && !cfg.mail.dry
  ? nodemailer.createTransport({
    host: cfg.mail.host,
    port: cfg.mail.port,
    secure: cfg.mail.secure,
    auth: { user: cfg.mail.user, pass: cfg.mail.pass },
    pool: true,
  })
  : nodemailer.createTransport({ jsonTransport: true });

// pool тримає живі з'єднання; коли SMTP рве простійне, помилка не має валити процес
transporter.on('error', (err) => log.error({ op: 'mail.transport', err }, 'SMTP transport error'));

const from = cfg.mail.from || `"file-api" <${cfg.mail.user}>`;

export interface Message { subject: string; text: string; html: string }

interface ApprovalText {
  subject: string;
  hi: (name: string) => string;
  lead: string;
  steps: [string, string, string];
  warnKey: string;
  warnRegen: string;
  ignore: string;
}

const APPROVAL: Record<Lang, ApprovalText> = {
  uk: {
    subject: 'Доступ до файлового сховища відкрито',
    hi: (n) => `Вітаємо, ${n}!`,
    lead: 'Ваш обліковий запис підтверджено, доступ до файлового сховища відкрито.',
    steps: [
      'Увійдіть у кабінет',
      'Натисніть «Згенерувати ключ». Ключ показується ОДИН раз — збережіть його одразу.',
      'Створіть бакет і працюйте з файлами через API.',
    ],
    warnKey: 'Ключ — це пароль до ваших файлів: не пересилайте його в месенджерах і не кладіть у код.',
    warnRegen: 'Якщо ключ скомпрометовано, перегенеруйте його в кабінеті: старий працюватиме ще добу.',
    ignore: 'Якщо ви не реєструвалися, просто проігноруйте цей лист.',
  },
  en: {
    subject: 'Your file storage account is approved',
    hi: (n) => `Hello, ${n}!`,
    lead: 'Your account has been approved — the file storage is now available to you.',
    steps: [
      'Sign in to your dashboard',
      'Click “Generate key”. The key is shown ONCE — save it right away.',
      'Create a bucket and start working with files through the API.',
    ],
    warnKey: 'The key is a password to your files: never send it over messengers or commit it to code.',
    warnRegen: 'If the key leaks, regenerate it in the dashboard — the old one keeps working for 24 hours.',
    ignore: 'If you did not sign up, simply ignore this message.',
  },
  de: {
    subject: 'Ihr Zugang zum Dateispeicher ist freigeschaltet',
    hi: (n) => `Guten Tag, ${n}!`,
    lead: 'Ihr Konto wurde bestätigt — der Dateispeicher steht Ihnen ab sofort zur Verfügung.',
    steps: [
      'Melden Sie sich im Kundenbereich an',
      'Klicken Sie auf „Schlüssel erzeugen“. Der Schlüssel wird NUR EINMAL angezeigt — speichern Sie ihn sofort.',
      'Legen Sie einen Bucket an und arbeiten Sie über die API mit Dateien.',
    ],
    warnKey: 'Der Schlüssel ist das Passwort zu Ihren Dateien: niemals per Messenger versenden oder in den Code schreiben.',
    warnRegen: 'Bei Verdacht auf Missbrauch erzeugen Sie im Kundenbereich einen neuen — der alte gilt noch 24 Stunden.',
    ignore: 'Falls Sie sich nicht registriert haben, ignorieren Sie diese Nachricht bitte.',
  },
};

/** Лист про підтвердження облікового запису. Винесено окремо, щоб перевіряти без надсилання. */
export function approvalMessage(client: { name: string; lang?: string | null }): Message {
  const t = APPROVAL[isLang(client.lang) ? client.lang : DEFAULT_LANG];
  const url = `${cfg.publicBase}/v1/app`;

  const text = [
    t.hi(client.name), '',
    t.lead, '',
    `1. ${t.steps[0]}: ${url}`,
    `2. ${t.steps[1]}`,
    `3. ${t.steps[2]}`, '',
    t.warnKey,
    t.warnRegen, '',
    t.ignore,
  ].join('\n');

  const html = `
<div style="font:14px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1d2228;max-width:560px">
  <p>${esc(t.hi(client.name))}</p>
  <p>${esc(t.lead)}</p>
  <ol style="padding-left:18px">
    <li>${esc(t.steps[0])}: <a href="${esc(url)}" style="color:#2f6fdb">${esc(url)}</a></li>
    <li>${esc(t.steps[1])}</li>
    <li>${esc(t.steps[2])}</li>
  </ol>
  <p style="color:#6b7682;font-size:13px">${esc(t.warnKey)} ${esc(t.warnRegen)}</p>
  <p style="color:#6b7682;font-size:13px">${esc(t.ignore)}</p>
</div>`.trim();

  return { subject: t.subject, text, html };
}

/** Надсилає лист. Ніколи не кидає: проблеми з поштою не мають ламати основну дію. */
export async function send(to: string, m: Message): Promise<boolean> {
  if (!configured) return false;
  try {
    await transporter.sendMail({ from, to, subject: m.subject, text: m.text, html: m.html });
    log.info({ op: 'mail.send', outcome: 'ok', to: maskEmail(to), dry: cfg.mail.dry }, 'mail sent');
    return !cfg.mail.dry;
  } catch (e: any) {
    log.error({ op: 'mail.send', outcome: 'error', to: maskEmail(to), err: e }, 'mail failed');
    return false;
  }
}

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
