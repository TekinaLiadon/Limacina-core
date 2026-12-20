import { setupTestEnv } from "../../../utils/tests/test-env";
import { applyV1ApiPrefix } from "../../../utils/tests/v1-prefix";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type INestApplication, Injectable, ValidationPipe } from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Reflector } from "@nestjs/core";
import { Test, TestingModule } from "@nestjs/testing";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { PassportModule, PassportStrategy } from "@nestjs/passport";
import { ExtractJwt, Strategy } from "passport-jwt";
import fastifyMultipart from "@fastify/multipart";
import supertest from "supertest";
import { V1PanelLauncherController } from "../launcher.controller";
import { ReleasePublishService } from "../../../launcher/release-publish.service";
import { ConfigUpdateService } from "../../../launcher/config-update.service";
import {
  ModsService,
  OPTIONAL_MODS_CACHE_KEY,
  OPTIONAL_MODS_LOCK_KEY,
} from "../../../files/mods.service";
import { OPTIONAL_MODS_SERVICE } from "../../../files/files.module";
import { FilesService } from "../../../files/files.service";
import { CacheStoreToken, type ICacheStore } from "../../../cache/cache_store";
import { CacheMapStore } from "../../../memory/cache_map_store";
import { MemoryDb } from "../../../memory/memory-db";
import { UPLOAD_TMP_DIR, MULTIPART_FILE_SIZE_LIMIT_BYTES } from "../../../launcher/launcher-files";
import { JwtAuthGuard } from "../../../common/jwt-auth.guard";
import { RolesGuard } from "../../../common/roles.guard";

@Injectable()
class TestJwtStrategy extends PassportStrategy(Strategy) {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: "test-access-secret",
    });
  }

  validate(payload: { sub: string; username: string; role: string }) {
    return { uuid: payload.sub, username: payload.username, role: payload.role };
  }
}

describe("Необязательные моды (/v1/panel/launcher/optional-mods)", (): void => {
  const OPTIONAL_ROOT = join("public", "launcher", "optional-mods");
  const MODS_ROOT = join("public", "launcher", "mods");
  const OPTIONAL_BACKUP = join("public", "launcher", `.optional-mods-backup-${process.pid}`);
  const OVER_LIMIT_BUFFER = Buffer.alloc(MULTIPART_FILE_SIZE_LIMIT_BYTES + 1, 0x61);

  const memoryDb = new MemoryDb();
  let app: INestApplication;
  let jwtService: JwtService;
  let adminToken: string;
  let ownerToken: string;
  let userToken: string;
  let hadOptionalDir = false;

  beforeAll(async (): Promise<void> => {
    hadOptionalDir = existsSync(OPTIONAL_ROOT);
    if (hadOptionalDir) {
      renameSync(OPTIONAL_ROOT, OPTIONAL_BACKUP);
    }

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        PassportModule,
        JwtModule.register({
          secret: "test-access-secret",
          signOptions: { expiresIn: 31536000 },
        }),
      ],
      controllers: [V1PanelLauncherController],
      providers: [
        ReleasePublishService,
        ConfigUpdateService,
        FilesService,
        ModsService,
        {
          provide: OPTIONAL_MODS_SERVICE,
          inject: [CacheStoreToken],
          useFactory: (cache: ICacheStore): ModsService =>
            new ModsService(cache, OPTIONAL_ROOT, UPLOAD_TMP_DIR, {
              cacheKey: OPTIONAL_MODS_CACHE_KEY,
              lockKey: OPTIONAL_MODS_LOCK_KEY,
            }),
        },
        { provide: CacheStoreToken, useFactory: () => new CacheMapStore(memoryDb) },
        TestJwtStrategy,
      ],
    }).compile();

    app = moduleFixture.createNestApplication(new FastifyAdapter());
    await app.getHttpAdapter().getInstance().register(fastifyMultipart);
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    const reflector = app.get(Reflector);
    app.useGlobalGuards(new JwtAuthGuard(reflector), new RolesGuard(reflector));
    jwtService = moduleFixture.get(JwtService);
    applyV1ApiPrefix(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    adminToken = jwtService.sign({
      typ: "access",
      sub: "optional-admin-uuid",
      username: "optional-admin",
      role: "admin",
    });
    ownerToken = jwtService.sign({
      typ: "access",
      sub: "optional-owner-uuid",
      username: "optional-owner",
      role: "owner",
    });
    userToken = jwtService.sign({
      typ: "access",
      sub: "optional-user-uuid",
      username: "optional-user",
      role: "user",
    });
  });

  afterAll(async (): Promise<void> => {
    await app.close();
    rmSync(OPTIONAL_ROOT, { recursive: true, force: true });
    rmSync(UPLOAD_TMP_DIR, { recursive: true, force: true });
    if (hadOptionalDir) {
      mkdirSync(join("public", "launcher"), { recursive: true });
      renameSync(OPTIONAL_BACKUP, OPTIONAL_ROOT);
    }
  });

  it("возвращает 401 без токена и 403 для не-овнера", async (): Promise<void> => {
    await supertest(app.getHttpServer()).get("/v1/panel/launcher/optional-mods").expect(401);
    await supertest(app.getHttpServer())
      .get("/v1/panel/launcher/optional-mods")
      .set("Authorization", `Bearer ${adminToken}`)
      .expect(403);
    await supertest(app.getHttpServer())
      .get("/v1/panel/launcher/optional-mods")
      .set("Authorization", `Bearer ${userToken}`)
      .expect(403);
    await supertest(app.getHttpServer())
      .post("/v1/panel/launcher/optional-mods")
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("mod"), "admin-optional-mod.jar")
      .expect(403);
    await supertest(app.getHttpServer())
      .delete("/v1/panel/launcher/optional-mods/admin-optional-mod.jar")
      .set("Authorization", `Bearer ${userToken}`)
      .expect(403);
  });

  it("загружает несколько модов, отдаёт список с размерами и удаляет по одному", async (): Promise<void> => {
    try {
      const upload = await supertest(app.getHttpServer())
        .post("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .attach("file", Buffer.from("one"), "e2e-optional-one.jar")
        .attach("files", Buffer.from("two-bytes"), "e2e-optional-two.jar")
        .expect(201);

      expect(upload.body).toEqual({ uploaded: ["e2e-optional-one.jar", "e2e-optional-two.jar"] });
      expect(readFileSync(join(OPTIONAL_ROOT, "e2e-optional-one.jar"), "utf-8")).toBe("one");
      expect(readFileSync(join(OPTIONAL_ROOT, "e2e-optional-two.jar"), "utf-8")).toBe("two-bytes");

      const list = await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      expect(list.body.mods).toContainEqual({ name: "e2e-optional-one.jar", size: 3 });
      expect(list.body.mods).toContainEqual({ name: "e2e-optional-two.jar", size: 9 });

      const deleted = await supertest(app.getHttpServer())
        .delete("/v1/panel/launcher/optional-mods/e2e-optional-one.jar")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      expect(deleted.body).toEqual({ success: true });
      expect(existsSync(join(OPTIONAL_ROOT, "e2e-optional-one.jar"))).toBeFalse();

      const afterDelete = await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      const names = afterDelete.body.mods.map((mod: { name: string }) => mod.name);
      expect(names).not.toContain("e2e-optional-one.jar");
      expect(names).toContain("e2e-optional-two.jar");
    } finally {
      rmSync(join(OPTIONAL_ROOT, "e2e-optional-one.jar"), { force: true });
      rmSync(join(OPTIONAL_ROOT, "e2e-optional-two.jar"), { force: true });
    }
  });

  it("заменяет мод с тем же именем и не оставляет временных файлов", async (): Promise<void> => {
    try {
      mkdirSync(OPTIONAL_ROOT, { recursive: true });
      writeFileSync(join(OPTIONAL_ROOT, "e2e-optional-replace.jar"), "old-content");

      await supertest(app.getHttpServer())
        .post("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .attach("file", Buffer.from("new-content"), "e2e-optional-replace.jar")
        .expect(201);

      expect(readFileSync(join(OPTIONAL_ROOT, "e2e-optional-replace.jar"), "utf-8")).toBe(
        "new-content",
      );
      expect(existsSync(UPLOAD_TMP_DIR) ? readdirSync(UPLOAD_TMP_DIR) : []).toEqual([]);
    } finally {
      rmSync(join(OPTIONAL_ROOT, "e2e-optional-replace.jar"), { force: true });
    }
  });

  it("не смешивает имена с обычными модами", async (): Promise<void> => {
    const sharedName = "e2e-optional-shared.jar";
    const modsSharedPath = join(MODS_ROOT, sharedName);
    const optionalSharedPath = join(OPTIONAL_ROOT, sharedName);
    mkdirSync(MODS_ROOT, { recursive: true });
    writeFileSync(modsSharedPath, "regular");

    try {
      const upload = await supertest(app.getHttpServer())
        .post("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .attach("file", Buffer.from("optional"), sharedName)
        .expect(201);
      expect(upload.body).toEqual({ uploaded: [sharedName] });
      expect(readFileSync(modsSharedPath, "utf-8")).toBe("regular");

      await supertest(app.getHttpServer())
        .delete(`/v1/panel/launcher/optional-mods/${sharedName}`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      expect(existsSync(optionalSharedPath)).toBeFalse();
      expect(existsSync(modsSharedPath)).toBeTrue();
    } finally {
      rmSync(optionalSharedPath, { force: true });
      rmSync(modsSharedPath, { force: true });
    }
  });

  it("кеширует список на 30 секунд и сбрасывает кеш после загрузки", async (): Promise<void> => {
    const externalPath = join(OPTIONAL_ROOT, "e2e-optional-external.jar");
    const uploadPath = join(OPTIONAL_ROOT, "e2e-optional-invalidate.jar");
    try {
      mkdirSync(OPTIONAL_ROOT, { recursive: true });
      await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      writeFileSync(externalPath, "external");

      const cached = await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      expect(cached.body.mods.map((mod: { name: string }) => mod.name)).not.toContain(
        "e2e-optional-external.jar",
      );

      await supertest(app.getHttpServer())
        .post("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .attach("file", Buffer.from("fresh"), "e2e-optional-invalidate.jar")
        .expect(201);

      const fresh = await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/optional-mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      const names = fresh.body.mods.map((mod: { name: string }) => mod.name);
      expect(names).toContain("e2e-optional-external.jar");
      expect(names).toContain("e2e-optional-invalidate.jar");
    } finally {
      rmSync(externalPath, { force: true });
      rmSync(uploadPath, { force: true });
    }
  });

  it("отклоняет не-.jar, загрузку без файлов и файл сверх лимита", async (): Promise<void> => {
    await supertest(app.getHttpServer())
      .post("/v1/panel/launcher/optional-mods")
      .set("Authorization", `Bearer ${ownerToken}`)
      .attach("file", Buffer.from("zip"), "e2e-optional-mod.zip")
      .expect(400);

    await supertest(app.getHttpServer())
      .post("/v1/panel/launcher/optional-mods")
      .set("Authorization", `Bearer ${ownerToken}`)
      .field("comment", "no-files")
      .expect(400);

    await supertest(app.getHttpServer())
      .post("/v1/panel/launcher/optional-mods")
      .set("Authorization", `Bearer ${ownerToken}`)
      .attach("file", OVER_LIMIT_BUFFER, "e2e-optional-huge.jar")
      .expect(413);
  });

  it("возвращает 404 для отсутствующего мода и 400 для недопустимого имени", async (): Promise<void> => {
    await supertest(app.getHttpServer())
      .delete("/v1/panel/launcher/optional-mods/e2e-optional-missing.jar")
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(404);

    await supertest(app.getHttpServer())
      .delete(`/v1/panel/launcher/optional-mods/${encodeURIComponent("..\\optional-secret.jar")}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(400);

    await supertest(app.getHttpServer())
      .delete(`/v1/panel/launcher/optional-mods/${encodeURIComponent(".hidden.jar")}`)
      .set("Authorization", `Bearer ${ownerToken}`)
      .expect(400);
  });
});
