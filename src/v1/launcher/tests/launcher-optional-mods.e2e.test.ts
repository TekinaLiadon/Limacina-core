import { setupTestEnv } from "../../../utils/tests/test-env";
import { applyV1ApiPrefix } from "../../../utils/tests/v1-prefix";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type INestApplication, ValidationPipe } from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Test, TestingModule } from "@nestjs/testing";
import supertest from "supertest";
import { V1LauncherFilesController } from "../files.controller";
import { FilesService } from "../../../files/files.service";
import { LauncherService } from "../../../launcher/launcher.service";

const OPTIONAL_MOD_KEY = "optional-mods/limacina-optional-mods-probe.jar";
const OPTIONAL_MOD_HASH = "d41d8cd98f00b204e9800998ecf8427e";
const REGULAR_MOD_KEY = "mods/limacina-optional-mods-probe.jar";
const REGULAR_MOD_HASH = "0123456789abcdef0123456789abcdef01234567";

describe("GET /v1/launcher/files/optional-mods", (): void => {
  let app: INestApplication;
  let filesService: FilesService;

  beforeAll(async (): Promise<void> => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [V1LauncherFilesController],
      providers: [
        FilesService,
        {
          provide: LauncherService,
          useValue: { getSyncFolders: (): string[] => [], getAdditiveFolders: (): string[] => [] },
        },
      ],
    }).compile();

    app = moduleFixture.createNestApplication(new FastifyAdapter());
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    applyV1ApiPrefix(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
    filesService = app.get(FilesService);
  });

  afterAll(async (): Promise<void> => {
    await app.close();
  });

  it("отдаёт карту файлов необязательных модов и исключает её из общего списка", async (): Promise<void> => {
    filesService.launcherHash.set(OPTIONAL_MOD_KEY, OPTIONAL_MOD_HASH);
    filesService.launcherHash.set(REGULAR_MOD_KEY, REGULAR_MOD_HASH);

    try {
      const optionalRes = await supertest(app.getHttpServer())
        .get("/v1/launcher/files/optional-mods")
        .expect(200);

      expect(optionalRes.body[OPTIONAL_MOD_KEY]).toBe(OPTIONAL_MOD_HASH);
      expect(optionalRes.body[REGULAR_MOD_KEY]).toBeUndefined();
      expect(Number(optionalRes.headers["x-total-count"])).toBeGreaterThanOrEqual(1);

      const listRes = await supertest(app.getHttpServer())
        .get("/v1/launcher/files/list")
        .expect(200);

      expect(listRes.body[OPTIONAL_MOD_KEY]).toBeUndefined();
    } finally {
      filesService.launcherHash.delete(OPTIONAL_MOD_KEY);
      filesService.launcherHash.delete(REGULAR_MOD_KEY);
    }
  });
});
