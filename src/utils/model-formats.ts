export const MODEL_FORMATS = ["cpm", "bbmodel"] as const;

export type ModelFormat = (typeof MODEL_FORMATS)[number];

export const MODEL_FORMAT_LIMITS: Record<ModelFormat, number> = {
  cpm: 262144,
  bbmodel: 4194304,
};

export const MODEL_MAX_UPLOAD_BYTES = Math.max(...Object.values(MODEL_FORMAT_LIMITS));

export interface ModelFormatInvalidError extends Error {
  readonly modelFormatInvalid: true;
}

export const isModelFormatInvalidError = (error: unknown): error is ModelFormatInvalidError =>
  error instanceof Error && (error as ModelFormatInvalidError).modelFormatInvalid === true;

const createModelFormatInvalidError = (value: string): ModelFormatInvalidError => {
  const error = new Error(`Неизвестный формат модели: ${value}`);
  return Object.assign(error, { modelFormatInvalid: true as const });
};

const isWhitelistValue = (value: string): value is ModelFormat =>
  (MODEL_FORMATS as readonly string[]).includes(value);

export const resolveModelFormat = (value: string | undefined): ModelFormat => {
  if (value === undefined) return "cpm";
  if (!isWhitelistValue(value)) throw createModelFormatInvalidError(value);
  return value;
};

export const modelFormatDirectory = (format: ModelFormat): string => `models/${format}`;
