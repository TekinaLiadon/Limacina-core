import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { BadRequestException } from "@nestjs/common";
import { UserContentService } from "../user-content.service";
import { UserContentMapStore } from "../user_content_store";
import GlobalConfig, { type AppConfigType } from "../../config/global-config";

const BBMODEL_LIMIT_BYTES = 4194304;

const sha256 = (bytes: Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const modelBytes = (sizeBytes: number): Uint8Array => {
  const bytes = new Uint8Array(sizeBytes);
  bytes.fill(0x61);
  return bytes;
};

const MODELS_DIR = "public/models";

const findFileByHash = (username: string, hash: string): string | undefined => {
  const scanDir = (dir: string): string | undefined => {
    if (!existsSync(dir)) return undefined;
    for (const entry of readdirSync(dir)) {
      const entryPath = `${dir}/${entry}`;
      if (entry.includes(`${username}-${hash}.`)) return entryPath;
      if (!entry.includes(".")) {
        const nested = scanDir(entryPath);
        if (nested) return nested;
      }
    }
    return undefined;
  };
  return scanDir(MODELS_DIR);
};

describe("UserContentService — загрузка модели с форматом bbmodel", (): void => {
  let service: UserContentService;
  let store: UserContentMapStore;
  let config: AppConfigType;
  const writtenFiles: string[] = [];

  beforeAll(() => {
    config = GlobalConfig.parseEnvOrExit({
      ...process.env,
      MAX_MODELS_PER_USER: "5",
    });
    store = new UserContentMapStore();
    service = new UserContentService(store, config);
  });

  afterAll(() => {
    for (const filePath of writtenFiles) {
      if (existsSync(filePath)) unlinkSync(filePath);
    }
  });

  const trackFile = (url: string): void => {
    const filePath = `public/${url.replace(`${config.BASE_URL}/`, "")}`;
    if (!writtenFiles.includes(filePath)) writtenFiles.push(filePath);
  };

  it("загрузка 2 МБ с format=bbmodel возвращает формат и пишет файл в public/models/bbmodel/", async () => {
    const bytes = modelBytes(2 * 1024 * 1024);
    const upload = await service.uploadModel("fmt-svc-bb-0001", "fmtsvcbb", bytes, "bbmodel");
    trackFile(upload.url);

    expect(upload.format).toBe("bbmodel");
    expect(upload.url).toContain("/models/bbmodel/");
    expect(existsSync(`public/${upload.url.replace(`${config.BASE_URL}/`, "")}`)).toBe(true);
  });

  it("запись в сторе хранит формат bbmodel", async () => {
    const bytes = modelBytes(1024 * 1024);
    const upload = await service.uploadModel("fmt-svc-bb-0002", "fmtsvcbb", bytes, "bbmodel");
    trackFile(upload.url);

    const item = await store.findById(upload.id, "model");
    expect(item?.format).toBe("bbmodel");
  });

  it("список с фильтром bbmodel отдаёт запись, с фильтром cpm — нет", async () => {
    const bytes = modelBytes(1024 * 1024);
    const upload = await service.uploadModel("fmt-svc-bb-0003", "fmtsvcbb", bytes, "bbmodel");
    trackFile(upload.url);

    const bbList = await service.listModels("fmt-svc-bb-0003", "bbmodel");
    expect(bbList.some((item) => item.id === upload.id)).toBe(true);

    const cpmList = await service.listModels("fmt-svc-bb-0003", "cpm");
    expect(cpmList.some((item) => item.id === upload.id)).toBe(false);
  });
});

describe("UserContentService — загрузка модели без формата (совместимость)", (): void => {
  let service: UserContentService;
  let store: UserContentMapStore;
  let config: AppConfigType;
  const writtenFiles: string[] = [];

  beforeAll(() => {
    config = GlobalConfig.parseEnvOrExit({
      ...process.env,
      MAX_MODELS_PER_USER: "5",
    });
    store = new UserContentMapStore();
    service = new UserContentService(store, config);
  });

  afterAll(() => {
    for (const filePath of writtenFiles) {
      if (existsSync(filePath)) unlinkSync(filePath);
    }
  });

  const trackFile = (url: string): void => {
    const filePath = `public/${url.replace(`${config.BASE_URL}/`, "")}`;
    if (!writtenFiles.includes(filePath)) writtenFiles.push(filePath);
  };

  it("загрузка без поля format даёт cpm и пишет файл в public/models/cpm/", async () => {
    const bytes = modelBytes(1024);
    const upload = await service.uploadModel("fmt-svc-cpm-0001", "fmtsvccpm", bytes);
    trackFile(upload.url);

    expect(upload.format).toBe("cpm");
    expect(upload.url).toContain("/models/cpm/");
    expect(existsSync(`public/${upload.url.replace(`${config.BASE_URL}/`, "")}`)).toBe(true);
  });

  it("старая запись стора без формата читается как cpm в ответе и в списке", async () => {
    const legacyUrl = `${config.BASE_URL}/models/legacy-fmt-svc-0002.bin`;
    const legacy = await store.save("fmt-svc-cpm-0002", legacyUrl, "model");

    const items = await store.findByUserUuid("fmt-svc-cpm-0002", "model");
    expect(items.map((item) => item.id)).toContain(legacy.id);
    expect(items.find((item) => item.id === legacy.id)?.format).toBe("cpm");

    const list = await service.listModels("fmt-svc-cpm-0002");
    const legacyEntry = list.find((item) => item.id === legacy.id);
    expect(legacyEntry?.format).toBe("cpm");

    const bbList = await service.listModels("fmt-svc-cpm-0002", "bbmodel");
    expect(bbList.some((item) => item.id === legacy.id)).toBe(false);

    const cpmList = await service.listModels("fmt-svc-cpm-0002", "cpm");
    expect(cpmList.some((item) => item.id === legacy.id)).toBe(true);
  });
});

describe("UserContentService — неизвестный формат", (): void => {
  let service: UserContentService;
  let store: UserContentMapStore;
  let config: AppConfigType;

  beforeAll(() => {
    config = GlobalConfig.parseEnvOrExit({
      ...process.env,
      MAX_MODELS_PER_USER: "5",
    });
    store = new UserContentMapStore();
    service = new UserContentService(store, config);
  });

  afterAll(() => {
    if (!existsSync(MODELS_DIR)) return;
    for (const entry of readdirSync(MODELS_DIR)) {
      if (entry.startsWith("fmtsvcbad-")) unlinkSync(`${MODELS_DIR}/${entry}`);
    }
    for (const subdir of ["cpm", "bbmodel"]) {
      const dir = `${MODELS_DIR}/${subdir}`;
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir)) {
        if (entry.startsWith("fmtsvcbad-")) unlinkSync(`${dir}/${entry}`);
      }
    }
  });

  it("format вне whitelist даёт 400 с русским сообщением", async () => {
    const bytes = modelBytes(64);

    const rejection = service.uploadModel("fmt-svc-bad-0001", "fmtsvcbad", bytes, "figma");
    await expect(rejection).rejects.toBeInstanceOf(BadRequestException);

    const message = await rejection.catch((error: BadRequestException) => error.message);
    expect(typeof message === "string" && message.length).toBeGreaterThan(0);
  });

  it("при отказе запись в сторе и файл не создаются", async () => {
    const bytes = modelBytes(64);
    const hash = sha256(bytes);

    await expect(
      service.uploadModel("fmt-svc-bad-0002", "fmtsvcbad", bytes, "figma"),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect((await store.findByUserUuid("fmt-svc-bad-0002", "model")).length).toBe(0);
    expect(findFileByHash("fmtsvcbad", hash)).toBeUndefined();
  });
});

describe("UserContentService — лимиты размеров по форматам", (): void => {
  let service: UserContentService;
  let store: UserContentMapStore;
  let config: AppConfigType;
  const writtenFiles: string[] = [];

  beforeAll(() => {
    config = GlobalConfig.parseEnvOrExit({
      ...process.env,
      MAX_MODELS_PER_USER: "5",
    });
    store = new UserContentMapStore();
    service = new UserContentService(store, config);
  });

  afterAll(() => {
    for (const filePath of writtenFiles) {
      if (existsSync(filePath)) unlinkSync(filePath);
    }
  });

  const trackFile = (url: string): void => {
    const filePath = `public/${url.replace(`${config.BASE_URL}/`, "")}`;
    if (!writtenFiles.includes(filePath)) writtenFiles.push(filePath);
  };

  it("cpm больше 256 КБ отклоняется лимитом формата", async () => {
    const bytes = modelBytes(257 * 1024);
    const hash = sha256(bytes);

    await expect(
      service.uploadModel("fmt-svc-lim-0001", "fmtsvclim", bytes, "cpm"),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect((await store.findByUserUuid("fmt-svc-lim-0001", "model")).length).toBe(0);
    expect(findFileByHash("fmtsvclim", hash)).toBeUndefined();
  });

  it("bbmodel 2 МБ проходит лимит формата", async () => {
    const bytes = modelBytes(2 * 1024 * 1024);
    const upload = await service.uploadModel("fmt-svc-lim-0002", "fmtsvclim", bytes, "bbmodel");
    trackFile(upload.url);

    expect(upload.format).toBe("bbmodel");
    expect(existsSync(`public/${upload.url.replace(`${config.BASE_URL}/`, "")}`)).toBe(true);
  });

  it("bbmodel больше 4 МБ отклоняется с ошибкой размера", async () => {
    const bytes = modelBytes(BBMODEL_LIMIT_BYTES + 1);
    const hash = sha256(bytes);

    await expect(
      service.uploadModel("fmt-svc-lim-0003", "fmtsvclim", bytes, "bbmodel"),
    ).rejects.toBeInstanceOf(BadRequestException);

    expect((await store.findByUserUuid("fmt-svc-lim-0003", "model")).length).toBe(0);
    expect(findFileByHash("fmtsvclim", hash)).toBeUndefined();
  });
});
