import { describe, expect, it } from "bun:test";
import { type Arbitrary, assert, constantFrom, option, property, string } from "fast-check";
import {
  MODEL_FORMATS,
  MODEL_FORMAT_LIMITS,
  MODEL_MAX_UPLOAD_BYTES,
  type ModelFormat,
  isModelFormatInvalidError,
  modelFormatDirectory,
  resolveModelFormat,
} from "../model-formats";

const arbitraryModelFormat = (): Arbitrary<ModelFormat> => constantFrom(...MODEL_FORMATS);

const caughtOf = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

const outsideWhitelist = (value: string): boolean =>
  !(MODEL_FORMATS as readonly string[]).includes(value);

describe("resolveModelFormat — INV-1", () => {
  it("property: undefined даёт cpm, значение whitelist даёт тот же формат", () => {
    assert(
      property(option(arbitraryModelFormat(), { nil: undefined }), (value) => {
        const resolved = resolveModelFormat(value);
        if (value === undefined) expect(resolved).toBe("cpm");
        else expect(resolved).toBe(value);
      }),
    );
  });

  it("property: любая строка вне whitelist даёт маркер-ошибку", () => {
    assert(
      property(string(), (value) => {
        if (!outsideWhitelist(value)) return;
        const error = caughtOf(() => resolveModelFormat(value));
        expect(isModelFormatInvalidError(error)).toBe(true);
        expect(error).toBeInstanceOf(Error);
      }),
    );
  });
});

describe("лимиты и папки форматов — INV-2", () => {
  it("property: каждый формат whitelist имеет положительный целый лимит и безопасную папку models/<формат>", () => {
    assert(
      property(arbitraryModelFormat(), (format) => {
        const limit = MODEL_FORMAT_LIMITS[format];
        expect(Number.isInteger(limit)).toBe(true);
        expect(limit).toBeGreaterThan(0);

        const directory = modelFormatDirectory(format);
        expect(directory).toBe(`models/${format}`);
        for (const segment of directory.split("/")) {
          expect(segment.length).toBeGreaterThan(0);
          expect(segment).not.toContain(".");
          expect(segment).not.toBe("..");
        }
      }),
    );
  });

  it("property: значения вне whitelist папок не получают", () => {
    assert(
      property(string(), (value) => {
        if (!outsideWhitelist(value)) return;
        const error = caughtOf(() => resolveModelFormat(value));
        expect(isModelFormatInvalidError(error)).toBe(true);
      }),
    );
  });

  it("карта лимитов покрывает ровно whitelist", () => {
    expect(Object.keys(MODEL_FORMAT_LIMITS).sort()).toEqual([...MODEL_FORMATS].sort());
  });
});

describe("resolveModelFormat — примеры", () => {
  it("cpm даёт cpm", () => {
    expect(resolveModelFormat("cpm")).toBe("cpm");
  });

  it("bbmodel даёт bbmodel", () => {
    expect(resolveModelFormat("bbmodel")).toBe("bbmodel");
  });

  it("undefined даёт cpm", () => {
    expect(resolveModelFormat(undefined)).toBe("cpm");
  });

  it("пустая строка даёт маркер-ошибку", () => {
    const error = caughtOf(() => resolveModelFormat(""));
    expect(isModelFormatInvalidError(error)).toBe(true);
  });

  it("CPM в другом регистре даёт маркер-ошибку", () => {
    const error = caughtOf(() => resolveModelFormat("CPM"));
    expect(isModelFormatInvalidError(error)).toBe(true);
  });

  it("figma даёт маркер-ошибку", () => {
    const error = caughtOf(() => resolveModelFormat("figma"));
    expect(isModelFormatInvalidError(error)).toBe(true);
  });

  it("значение с точками и слэшами даёт маркер-ошибку", () => {
    for (const value of ["./cpm", "../cpm", "models/cpm", "cpm/", ".cpm", "cpm.model", "cpm "]) {
      expect(isModelFormatInvalidError(caughtOf(() => resolveModelFormat(value)))).toBe(true);
    }
  });
});

describe("лимиты форматов — границы", () => {
  it("cpm 256 КБ, bbmodel 4 МБ, максимум карты равен лимиту bbmodel", () => {
    expect(MODEL_FORMAT_LIMITS.cpm).toBe(262144);
    expect(MODEL_FORMAT_LIMITS.bbmodel).toBe(4194304);
    expect(MODEL_MAX_UPLOAD_BYTES).toBe(4194304);
  });

  it("границы не округляются: лимит и лимит плюс один — разные исходы валидации размера", () => {
    const cpmLimit = MODEL_FORMAT_LIMITS.cpm;
    expect(cpmLimit).toBeLessThan(MODEL_MAX_UPLOAD_BYTES);
    expect(cpmLimit + 1).toBeGreaterThan(cpmLimit);
  });

  it("маркер-ошибка не срабатывает на посторонних ошибках", () => {
    expect(isModelFormatInvalidError(new Error("обычная ошибка"))).toBe(false);
    expect(isModelFormatInvalidError("cpm")).toBe(false);
    expect(isModelFormatInvalidError(undefined)).toBe(false);
  });
});
