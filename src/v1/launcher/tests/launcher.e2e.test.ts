import { setupTestEnv } from "../../../utils/tests/test-env";
import { applyV1ApiPrefix } from "../../../utils/tests/v1-prefix";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type INestApplication, ValidationPipe } from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Test, TestingModule } from "@nestjs/testing";
import supertest from "supertest";
import type { Response as SuperagentResponse } from "superagent";
import { V1LauncherUpdateController } from "../update.controller";
import { V1LauncherConfigController } from "../config.controller";
import { V1LauncherFilesController } from "../files.controller";
import { LauncherService } from "../../../launcher/launcher.service";
import { LauncherReleasesService } from "../../../launcher/launcher-releases.service";
import { FilesService, FILES_LIST_EXCLUDED_FOLDERS } from "../../../files/files.service";
import { AppConfigToken } from "../../../config/app-config.provider";
import GlobalConfig from "../../../config/global-config";

const TEST_MOD_FILE = "public/launcher/mods/limacina-exclusion-test-mod.jar";
const TEST_MOD_KEY = "mods/limacina-exclusion-test-mod.jar";
const CONFIG_FILE = "config.toml";

const DOWNLOAD_FILE = "public/launcher/authlib-injector.jar";
const NESTED_DOWNLOAD_FILE = "public/launcher/mods/abnormals_core-1.16.5-3.3.1.jar";

const hasFilesRecursive = (dir: string): boolean => {
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some(
    (entry) => entry.isFile() || (entry.isDirectory() && hasFilesRecursive(join(dir, entry.name))),
  );
};

const HAS_CONFIG_FILE = existsSync(CONFIG_FILE);
const HAS_MODS_DIR = existsSync("public/launcher/mods");
const HAS_LAUNCHER_FILES = hasFilesRecursive("public/launcher");
const HAS_DOWNLOAD_FILE = existsSync(DOWNLOAD_FILE);
const HAS_NESTED_DOWNLOAD_FILE = existsSync(NESTED_DOWNLOAD_FILE);

const WATCHER_DEADLINE_MS = 4500;
const POLL_INTERVAL_MS = 100;
const MUTATION_SETTLE_MS = 400;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
  const deadline = Date.now() + WATCHER_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(POLL_INTERVAL_MS);
  }
};

const binaryParser = (
  res: SuperagentResponse,
  callback: (err: Error | null, body?: Buffer) => void,
): void => {
  res.setEncoding("binary");
  let data = "";
  res.on("data", (chunk: string) => {
    data += chunk;
  });
  res.on("end", () => {
    callback(null, Buffer.from(data, "binary"));
  });
};

describe("V1 launcher эндпоинты", (): void => {
  let app: INestApplication;
  let filesService: FilesService;
  let launcherService: LauncherService;
  let hadConfigFile = false;
  let originalConfigContent = "";

  beforeAll(async () => {
    if (existsSync(CONFIG_FILE)) {
      hadConfigFile = true;
      originalConfigContent = readFileSync(CONFIG_FILE, "utf-8");
    }

    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [
        V1LauncherUpdateController,
        V1LauncherConfigController,
        V1LauncherFilesController,
      ],
      providers: [
        LauncherService,
        LauncherReleasesService,
        FilesService,
        { provide: AppConfigToken, useFactory: () => GlobalConfig.parseEnvOrExit() },
      ],
    }).compile();

    app = moduleFixture.createNestApplication(new FastifyAdapter());
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    applyV1ApiPrefix(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    filesService = app.get(FilesService);
    launcherService = app.get(LauncherService);
  });

  afterAll(async () => {
    await app.close();

    if (hadConfigFile && !existsSync(CONFIG_FILE)) {
      writeFileSync(CONFIG_FILE, originalConfigContent);
    }
  });

  describe("GET /v1/launcher/config", () => {
    const waitForConfig = async (expected: (body: Record<string, unknown>) => boolean) => {
      await waitFor(async () => {
        const res = await supertest(app.getHttpServer()).get("/v1/launcher/config");
        return res.status === 200 && expected(res.body);
      });
    };

    it.skipIf(!HAS_CONFIG_FILE)("возвращает конфиг лаунчера", async () => {
      const res = await supertest(app.getHttpServer()).get("/v1/launcher/config").expect(200);

      expect(typeof res.body.projectName).toBe("string");
      expect(typeof res.body.mcVersion).toBe("string");
      expect(typeof res.body.online).toBe("boolean");
    });

    it("возвращает 404 если config.toml не найден", async () => {
      const backupContent = existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, "utf-8") : "";
      await sleep(MUTATION_SETTLE_MS);
      if (existsSync(CONFIG_FILE)) {
        unlinkSync(CONFIG_FILE);
      }

      try {
        let status = 200;
        await waitFor(async () => {
          const res = await supertest(app.getHttpServer()).get("/v1/launcher/config");
          ({ status } = res);
          return status === 404;
        });

        expect(status).toBe(404);
      } finally {
        if (backupContent) {
          writeFileSync(CONFIG_FILE, backupContent);
          await waitForConfig(() => true);
        } else if (existsSync(CONFIG_FILE)) {
          unlinkSync(CONFIG_FILE);
        }
      }
    });

    it("возвращает 404 при битом config.toml, а не 500", async () => {
      const backupContent = existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, "utf-8") : "";
      await sleep(MUTATION_SETTLE_MS);

      try {
        writeFileSync(CONFIG_FILE, "это не toml [");

        let status = 200;
        await waitFor(async () => {
          const res = await supertest(app.getHttpServer()).get("/v1/launcher/config");
          ({ status } = res);
          return status === 404;
        });

        expect(status).toBe(404);
      } finally {
        if (backupContent) {
          writeFileSync(CONFIG_FILE, backupContent);
          await waitForConfig(() => true);
        } else {
          unlinkSync(CONFIG_FILE);
        }
      }
    });

    it("возвращает syncFolders по умолчанию (mods), если поле не задано", async () => {
      const backupContent = existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, "utf-8") : "";
      await sleep(MUTATION_SETTLE_MS);

      try {
        writeFileSync(
          CONFIG_FILE,
          'projectName = "default-sync-test"\nmcVersion = "1.20.1"\nmodLoader = "fabric"\nloaderVersion = "0.15.0"\njvmArgs = []\nminMemory = "2G"\nmaxMemory = "4G"\nonline = true\n',
        );

        await waitForConfig((body) => body["projectName"] === "default-sync-test");
        const res = await supertest(app.getHttpServer()).get("/v1/launcher/config").expect(200);

        expect(res.body.syncFolders).toEqual(["mods"]);
        expect(res.body.additiveFolders).toEqual([]);
      } finally {
        if (backupContent) {
          writeFileSync(CONFIG_FILE, backupContent);
          await waitForConfig(() => true);
        } else if (existsSync(CONFIG_FILE)) {
          unlinkSync(CONFIG_FILE);
        }
      }
    });

    it("подхватывает изменение config.toml без рестарта", async () => {
      const backupContent = existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE, "utf-8") : "";
      await sleep(MUTATION_SETTLE_MS);

      try {
        writeFileSync(
          CONFIG_FILE,
          'projectName = "watcher-test"\nmcVersion = "1.20.1"\nmodLoader = "fabric"\nloaderVersion = "0.15.0"\njvmArgs = []\nminMemory = "2G"\nmaxMemory = "4G"\nonline = true\n',
        );

        await waitForConfig((body) => body["projectName"] === "watcher-test");
      } finally {
        if (backupContent) {
          writeFileSync(CONFIG_FILE, backupContent);
          await waitForConfig((body) => body["projectName"] !== "watcher-test");
        } else if (existsSync(CONFIG_FILE)) {
          unlinkSync(CONFIG_FILE);
        }
      }
    });
  });

  describe("Файлы лаунчера", () => {
    it("GET /v1/launcher/files/list возвращает список файлов", async () => {
      const res = await supertest(app.getHttpServer()).get("/v1/launcher/files/list").expect(200);

      expect(typeof res.body).toBe("object");
    });

    it.skipIf(!HAS_MODS_DIR)("GET /v1/launcher/files/list не включает моды", async () => {
      writeFileSync(TEST_MOD_FILE, "fake-mod-content");
      try {
        filesService.launcherHash.set(TEST_MOD_KEY, "d41d8cd98f00b204e9800998ecf8427e");

        const res = await supertest(app.getHttpServer()).get("/v1/launcher/files/list").expect(200);

        expect(Object.keys(res.body)).not.toContain(TEST_MOD_KEY);
      } finally {
        filesService.launcherHash.delete(TEST_MOD_KEY);
        unlinkSync(TEST_MOD_FILE);
      }
    });

    it("GET /v1/launcher/files/list не включает папки из FILES_LIST_EXCLUDED_FOLDERS", async () => {
      const excludedKey = "resourcepacks/limacina-exclusion-test-pack.zip";
      const backup = [...FILES_LIST_EXCLUDED_FOLDERS];
      try {
        FILES_LIST_EXCLUDED_FOLDERS.push("resourcepacks");
        filesService.launcherHash.set(excludedKey, "d41d8cd98f00b204e9800998ecf8427e");

        const res = await supertest(app.getHttpServer()).get("/v1/launcher/files/list").expect(200);

        expect(Object.keys(res.body)).not.toContain(excludedKey);
      } finally {
        FILES_LIST_EXCLUDED_FOLDERS.length = 0;
        FILES_LIST_EXCLUDED_FOLDERS.push(...backup);
        filesService.launcherHash.delete(excludedKey);
      }
    });

    it("GET /v1/launcher/files/sync отдаёт папки из syncFolders и исключает их из общего списка", async () => {
      const syncKey = "sync-e2e-fixture/data.bin";
      const originalGetSyncFolders = launcherService.getSyncFolders;
      launcherService.getSyncFolders = () => ["sync-e2e-fixture"];
      filesService.launcherHash.set(syncKey, "sync-e2e-hash");
      try {
        const syncRes = await supertest(app.getHttpServer())
          .get("/v1/launcher/files/sync")
          .expect(200);

        expect(syncRes.body[syncKey]).toBe("sync-e2e-hash");
        expect(Number(syncRes.headers["x-total-count"])).toBeGreaterThanOrEqual(1);

        const listRes = await supertest(app.getHttpServer())
          .get("/v1/launcher/files/list")
          .expect(200);
        expect(Object.keys(listRes.body)).not.toContain(syncKey);
      } finally {
        launcherService.getSyncFolders = originalGetSyncFolders;
        filesService.launcherHash.delete(syncKey);
      }
    });

    it("GET /v1/launcher/files/sync поддерживает пагинацию", async () => {
      const originalGetSyncFolders = launcherService.getSyncFolders;
      const seeded = ["sync-e2e-page/a.jar", "sync-e2e-page/b.jar"];
      launcherService.getSyncFolders = () => ["sync-e2e-page"];
      seeded.forEach((key) => filesService.launcherHash.set(key, "sync-e2e-page-hash"));
      try {
        const res = await supertest(app.getHttpServer())
          .get("/v1/launcher/files/sync?limit=1&offset=0")
          .expect(200);

        expect(Object.keys(res.body)).toHaveLength(1);
        expect(Number(res.headers["x-total-count"])).toBeGreaterThanOrEqual(2);
      } finally {
        launcherService.getSyncFolders = originalGetSyncFolders;
        seeded.forEach((key) => filesService.launcherHash.delete(key));
      }
    });

    it("GET /v1/launcher/files/additive отдаёт папки из additiveFolders и исключает их из общего списка", async () => {
      const additiveKey = "additive-e2e-fixture/data.bin";
      const originalGetAdditiveFolders = launcherService.getAdditiveFolders;
      launcherService.getAdditiveFolders = () => ["additive-e2e-fixture"];
      filesService.launcherHash.set(additiveKey, "additive-e2e-hash");
      try {
        const additiveRes = await supertest(app.getHttpServer())
          .get("/v1/launcher/files/additive")
          .expect(200);

        expect(additiveRes.body[additiveKey]).toBe("additive-e2e-hash");
        expect(Number(additiveRes.headers["x-total-count"])).toBeGreaterThanOrEqual(1);

        const listRes = await supertest(app.getHttpServer())
          .get("/v1/launcher/files/list")
          .expect(200);
        expect(Object.keys(listRes.body)).not.toContain(additiveKey);
      } finally {
        launcherService.getAdditiveFolders = originalGetAdditiveFolders;
        filesService.launcherHash.delete(additiveKey);
      }
    });

    it("GET /v1/launcher/files/additive поддерживает пагинацию", async () => {
      const originalGetAdditiveFolders = launcherService.getAdditiveFolders;
      const seeded = ["additive-e2e-page/a.jar", "additive-e2e-page/b.jar"];
      launcherService.getAdditiveFolders = () => ["additive-e2e-page"];
      seeded.forEach((key) => filesService.launcherHash.set(key, "additive-e2e-page-hash"));
      try {
        const res = await supertest(app.getHttpServer())
          .get("/v1/launcher/files/additive?limit=1&offset=0")
          .expect(200);

        expect(Object.keys(res.body)).toHaveLength(1);
        expect(Number(res.headers["x-total-count"])).toBeGreaterThanOrEqual(2);
      } finally {
        launcherService.getAdditiveFolders = originalGetAdditiveFolders;
        seeded.forEach((key) => filesService.launcherHash.delete(key));
      }
    });

    it("GET /v1/launcher/files/mods удалён как легаси", async () => {
      await supertest(app.getHttpServer()).get("/v1/launcher/files/mods").expect(404);
    });

    it("getList режет отсортированный список по offset/limit без пересечения страниц", () => {
      const seededKeys = [
        "pagination-aaa.txt",
        "pagination-bbb.txt",
        "pagination-ccc.txt",
        "pagination-ddd.txt",
      ];
      try {
        seededKeys.forEach((key, index) => {
          filesService.launcherHash.set(key, `pagination-hash-${index}`);
        });

        const full = filesService.getList();
        const firstPage = filesService.getList(0, 2);
        const secondPage = filesService.getList(2, 2);
        const allKeys = Object.keys(full.files).sort();

        expect(Object.keys(firstPage.files)).toEqual(allKeys.slice(0, 2));
        expect(Object.keys(secondPage.files)).toEqual(allKeys.slice(2, 4));
        expect(firstPage.total).toBe(full.total);
        expect(secondPage.total).toBe(full.total);

        expect(filesService.getList().files).toEqual(full.files);
        expect(filesService.getList(undefined, undefined).files).toEqual(full.files);
      } finally {
        seededKeys.forEach((key) => filesService.launcherHash.delete(key));
      }
    });

    it.skipIf(!HAS_LAUNCHER_FILES)(
      "GET /v1/launcher/files/list?limit=1 отдаёт страницу с X-Total-Count",
      async () => {
        const res = await supertest(app.getHttpServer())
          .get("/v1/launcher/files/list?limit=1&offset=0")
          .expect(200);

        expect(Object.keys(res.body)).toHaveLength(1);
        expect(Number(res.headers["x-total-count"])).toBeGreaterThanOrEqual(1);
      },
    );

    it("GET /v1/launcher/files/list отклоняет невалидный limit (400)", async () => {
      await supertest(app.getHttpServer()).get("/v1/launcher/files/list?limit=0").expect(400);
      await supertest(app.getHttpServer()).get("/v1/launcher/files/list?limit=nope").expect(400);
    });

    it.skipIf(!HAS_MODS_DIR)("getHash отдаёт sha1-хеш (40 hex)", async () => {
      writeFileSync(TEST_MOD_FILE, "fake-mod-content");
      try {
        const hash = await filesService.getHash(TEST_MOD_FILE);

        expect(hash).toMatch(/^[0-9a-f]{40}$/);
      } finally {
        unlinkSync(TEST_MOD_FILE);
      }
    });

    it.skipIf(!HAS_DOWNLOAD_FILE)(
      "POST /v1/launcher/files/download отдаёт файл по указанному пути",
      async () => {
        const res = await supertest(app.getHttpServer())
          .post("/v1/launcher/files/download")
          .parse(binaryParser)
          .send({ url: "authlib-injector.jar" })
          .expect(200);

        expect(res.headers["content-type"]).toBe("application/octet-stream");
        expect(res.headers["content-disposition"]).toContain("authlib-injector.jar");
        expect(res.body.length).toBeGreaterThan(0);
      },
    );

    it.skipIf(!HAS_NESTED_DOWNLOAD_FILE)(
      "POST /v1/launcher/files/download отдаёт файл из вложенной директории",
      async () => {
        const res = await supertest(app.getHttpServer())
          .post("/v1/launcher/files/download")
          .parse(binaryParser)
          .send({ url: "mods/abnormals_core-1.16.5-3.3.1.jar" })
          .expect(200);

        expect(res.headers["content-disposition"]).toContain("abnormals_core");
        expect(res.body.length).toBeGreaterThan(0);
      },
    );

    it("POST /v1/launcher/files/download возвращает 404 для несуществующего файла", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/launcher/files/download")
        .send({ url: "missing-file.jar" })
        .expect(404);
    });

    it("блокирует выход за пределы папки launcher (path traversal)", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/launcher/files/download")
        .send({ url: "../../.env" })
        .expect(400);
    });

    it("блокирует абсолютный путь", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/launcher/files/download")
        .send({ url: "/etc/passwd" })
        .expect(400);
    });
  });
});
