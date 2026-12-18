/** Версію і комміт вшиває збірка образу (Dockerfile ARG -> ENV); поза Docker — порожньо. */
export const SERVICE_NAME = 'file-api';
export const SERVICE_VERSION = process.env.APP_VERSION || 'dev';
export const SERVICE_COMMIT = process.env.APP_COMMIT || undefined;
