import { setupTestEnv } from "../../../utils/tests/test-env";
import { applyV1ApiPrefix } from "../../../utils/tests/v1-prefix";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type INestApplication,
  Injectable,
  InternalServerErrorException,
  Logger,
  ValidationPipe,
} from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Reflector } from "@nestjs/core";
import { Test, TestingModule } from "@nestjs/testing";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { PassportModule, PassportStrategy } from "@nestjs/passport";
import { ExtractJwt, Strategy } from "passport-jwt";
import fastifyMultipart from "@fastify/multipart";
import supertest from "supertest";
import { V1PanelUsersController } from "../users.controller";
import { V1PanelLogsController } from "../logs.controller";
import { V1PanelLauncherController } from "../launcher.controller";
import { V1PanelServerController } from "../server.controller";
import { AdminService } from "../../../admin/admin.service";
import { CronService } from "../../../cron/cron.service";
import { LogsService } from "../../../admin/logs.service";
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
import { TechnicalBootstrapService } from "../../../technical/technical-bootstrap.service";
import { TechnicalRestartService } from "../../../technical/technical-restart.service";
import { TechnicalRebuildService } from "../../../technical/technical-rebuild.service";
import { AdminMapStore, AdminMapStoreToken } from "../../../admin/admin_store";
import { AuthMapStore, AuthStoreToken } from "../../../auth/service/auth_store";
import { MemoryDb } from "../../../memory/memory-db";
import { UPLOAD_TMP_DIR } from "../../../launcher/launcher-files";
import GlobalConfig from "../../../config/global-config";
import { AppConfigToken } from "../../../config/app-config.provider";
import { JwtAuthGuard } from "../../../common/jwt-auth.guard";
import { RolesGuard } from "../../../common/roles.guard";

const CONFIG_FILE = "config.toml";
const CONFIG_BACKUP = "config.toml.bak";

function requestLine(id: string, url: string, remoteAddress: string, statusCode: number): string {
  return JSON.stringify({
    level: 30,
    time: 1,
    name: "Limacina",
    req: { id, method: "GET", url, remoteAddress, remotePort: 12345 },
    res: { statusCode, headers: {} },
    msg: "request completed",
    responseTime: 1,
  });
}

async function waitForCondition(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor: условие не выполнено за отведённое время");
    }
    await Bun.sleep(20);
  }
}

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

describe("V1 panel эндпоинты", (): void => {
  const memoryDb = new MemoryDb();
  let app: INestApplication;
  let jwtService: JwtService;
  let adminToken: string;
  let ownerToken: string;
  let userToken: string;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        PassportModule,
        JwtModule.register({
          secret: "test-access-secret",
          signOptions: { expiresIn: 31536000 },
        }),
      ],
      controllers: [
        V1PanelUsersController,
        V1PanelLogsController,
        V1PanelLauncherController,
        V1PanelServerController,
      ],
      providers: [
        AdminService,
        CronService,
        LogsService,
        ReleasePublishService,
        ConfigUpdateService,
        FilesService,
        ModsService,
        {
          provide: OPTIONAL_MODS_SERVICE,
          inject: [CacheStoreToken],
          useFactory: (cache: ICacheStore): ModsService =>
            new ModsService(cache, join("public", "launcher", "optional-mods"), UPLOAD_TMP_DIR, {
              cacheKey: OPTIONAL_MODS_CACHE_KEY,
              lockKey: OPTIONAL_MODS_LOCK_KEY,
            }),
        },
        { provide: CacheStoreToken, useFactory: () => new CacheMapStore(memoryDb) },
        TechnicalBootstrapService,
        TechnicalRestartService,
        TechnicalRebuildService,
        { provide: AppConfigToken, useFactory: () => GlobalConfig.parseEnvOrExit() },
        TestJwtStrategy,
        {
          provide: AdminMapStoreToken,
          useFactory: () => new AdminMapStore(memoryDb),
        },
        {
          provide: AuthStoreToken,
          useFactory: () => new AuthMapStore(memoryDb),
        },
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
      sub: "admin-uuid",
      username: "admin",
      role: "admin",
    });
    ownerToken = jwtService.sign({
      typ: "access",
      sub: "owner-uuid",
      username: "owner",
      role: "owner",
    });
    userToken = jwtService.sign({
      typ: "access",
      sub: "user-uuid",
      username: "user",
      role: "user",
    });

    const authStoreInstance = moduleFixture.get(AuthStoreToken);
    await authStoreInstance.saveUser({
      uuid: "user-uuid",
      username: "user",
      passwordHash: await Bun.password.hash("useroldpass"),
      role: "user",
      approved: false,
      banned: false,
    });

    const users = [
      { uuid: "admin-uuid", username: "admin", role: "admin", approved: true },
      { uuid: "alice-uuid", username: "alice", role: "user", approved: true },
      { uuid: "bob-uuid", username: "bob", role: "user", approved: false },
      { uuid: "carol-uuid", username: "carol", role: "user", approved: true },
      { uuid: "roleuser-uuid", username: "roleuser", role: "user", approved: true },
      { uuid: "futureowner-uuid", username: "futureowner", role: "user", approved: true },
      { uuid: "owner-uuid", username: "owner", role: "owner", approved: true },
      { uuid: "secondadmin-uuid", username: "secondadmin", role: "admin", approved: true },
      { uuid: "modtarget-uuid", username: "modtarget", role: "moderator", approved: true },
    ];
    for (const { uuid, username, role, approved } of users) {
      await authStoreInstance.saveUser({
        uuid,
        username,
        passwordHash: "placeholder-hash",
        role,
        approved,
        banned: false,
      });
    }

    await authStoreInstance.recordInstallId("alice-uuid", "v1-11111111111111111111111111111111");
    await authStoreInstance.recordInstallId("alice-uuid", "v1-22222222222222222222222222222222");

    const deletedTargets: Array<[string, string]> = [
      ["dana", "user"],
      ["dave", "user"],
      ["derek", "user"],
      ["deletedadmin", "admin"],
      ["deletedowner", "owner"],
      ["deletedmod", "moderator"],
    ];
    for (const [username, role] of deletedTargets) {
      await authStoreInstance.saveUser({
        uuid: `${username}-uuid`,
        username,
        passwordHash: "placeholder-hash",
        role,
        approved: true,
        banned: false,
      });
      await authStoreInstance.deleteUser(`${username}-uuid`);
    }
  });

  afterAll(async () => {
    await app.close();
  });

  describe("POST /v1/panel/users/init-owner", () => {
    it("возвращает 409 если владелец уже создан", async () => {
      const res = await supertest(app.getHttpServer())
        .post("/v1/panel/users/init-owner")
        .send({ username: "bootowner2", password: "securepassword", token: "any-token" })
        .expect(409);

      expect(res.body.message).toContain("Владелец уже создан");
    });

    it("возвращает 400 при коротком пароле", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/panel/users/init-owner")
        .send({ username: "test", password: "123", token: "any-token" })
        .expect(400);
    });
  });

  describe("GET /v1/panel/users", () => {
    it("возвращает пользователей с пагинацией", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      const usernames = res.body.items.map((u: { username: string }) => u.username);
      expect(usernames).toContain("admin");
      expect(usernames).toContain("alice");
      expect(usernames).toContain("user");
      expect(res.body.total).toBeGreaterThanOrEqual(6);
      expect(res.body.limit).toBe(10);
      expect(res.body.offset).toBe(0);
      expect(res.body.items[0]).toHaveProperty("uuid");
      expect(res.body.items[0]).toHaveProperty("role");
      expect(res.body.items[0]).toHaveProperty("approved");
      expect(res.body.items[0]).toHaveProperty("banned");
    });

    it("фильтрует неодобренных через approved=false", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?approved=false")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.items.map((u: { username: string }) => u.username)).toEqual(["bob", "user"]);
      expect(res.body.total).toBe(2);
      expect(res.body.items.every((u: { approved: boolean }) => u.approved === false)).toBe(true);
    });

    it("фильтрует одобренных через approved=true", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?approved=true")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.total).toBe(8);
      expect(res.body.items.every((u: { approved: boolean }) => u.approved === true)).toBe(true);
    });

    it("ищет по username с начала имени без учёта регистра", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=ALI")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.items.map((u: { username: string }) => u.username)).toEqual(["alice"]);
      expect(res.body.total).toBe(1);
    });

    it("не ищет по подстроке в середине юзернейма", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=li")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.items).toEqual([]);
      expect(res.body.total).toBe(0);
    });

    it("комбинирует поиск по username с фильтром approved", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=car&approved=true")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.items.map((u: { username: string }) => u.username)).toEqual(["carol"]);
      expect(res.body.total).toBe(1);
    });

    it("овнеру отдаёт installIds: текущий ID и историю", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=alice")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].installIds).toEqual([
        "v1-22222222222222222222222222222222",
        "v1-11111111111111111111111111111111",
      ]);
    });

    it("овнеру отдаёт пустой installIds без телеметрии", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=carol")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.body.items[0].installIds).toEqual([]);
    });

    it("админу не отдаёт installIds", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=alice")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].installIds).toEqual([]);
    });

    it("овнер ищет по текущему и историческому install ID", async () => {
      for (const installId of [
        "v1-22222222222222222222222222222222",
        "v1-11111111111111111111111111111111",
      ]) {
        const res = await supertest(app.getHttpServer())
          .get(`/v1/panel/users?installId=${installId}`)
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);

        expect(res.body.items.map((u: { username: string }) => u.username)).toEqual(["alice"]);
        expect(res.body.total).toBe(1);
      }
    });

    it("овнер ищет по подстроке install ID без учёта регистра", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?installId=V1-1111")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.body.items.map((u: { username: string }) => u.username)).toEqual(["alice"]);
    });

    it("овнер получает пустой список при отсутствии совпадений по install ID", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?installId=v1-ffffffffffffffffffffffffffffffff")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.body.items).toEqual([]);
      expect(res.body.total).toBe(0);
    });

    it("админу запрещает поиск по install ID", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?installId=v1-11111111111111111111111111111111")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);

      expect(res.body.message).toBe("Поиск по ID установки доступен только владельцу");
    });

    it("возвращает 400 при невалидном installId", async () => {
      for (const installId of ["zzz", "a".repeat(36), ""]) {
        await supertest(app.getHttpServer())
          .get(`/v1/panel/users?installId=${installId}`)
          .set("Authorization", `Bearer ${adminToken}`)
          .expect(400);
      }
    });

    it("пагинрует через limit и offset", async () => {
      const firstPage = await supertest(app.getHttpServer())
        .get("/v1/panel/users?limit=2")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(firstPage.body.items.map((u: { username: string }) => u.username)).toEqual([
        "admin",
        "alice",
      ]);
      expect(firstPage.body.limit).toBe(2);

      const secondPage = await supertest(app.getHttpServer())
        .get("/v1/panel/users?limit=2&offset=2")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(secondPage.body.items.map((u: { username: string }) => u.username)).toEqual([
        "bob",
        "carol",
      ]);
      expect(secondPage.body.offset).toBe(2);
      const { total } = secondPage.body;
      expect(total).toBe(firstPage.body.total);
      expect(firstPage.body.items.length + secondPage.body.items.length).toBeLessThanOrEqual(total);
    });

    it("возвращает пустую страницу при offset за пределами списка", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?offset=100")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.items).toEqual([]);
      expect(res.body.total).toBeGreaterThan(0);
    });

    it("возвращает 400 при невалидном approved", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users?approved=maybe")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 400 при limit вне диапазона", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users?limit=0")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);

      await supertest(app.getHttpServer())
        .get("/v1/panel/users?limit=101")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 400 при отрицательном offset", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users?offset=-1")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 400 при пустом username", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 400 при username длиннее 64 символов", async () => {
      await supertest(app.getHttpServer())
        .get(`/v1/panel/users?username=${"a".repeat(65)}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 403 для не-админа", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users")
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer()).get("/v1/panel/users").expect(401);
    });

    it("не отдаёт удалённый эндпоинт unapproved", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users/unapproved")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(404);
    });
  });

  describe("PATCH /v1/panel/users/approve", () => {
    it("одобряет пользователя", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/approve")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "user", approved: true })
        .expect(200);

      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users?approved=false")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.items.some((u: { username: string }) => u.username === "user")).toBe(false);

      const store = app.get(AdminMapStoreToken, { strict: false });
      await store.saveUser({
        uuid: "user-uuid",
        username: "user",
        role: "user",
        approved: false,
        banned: false,
      });
    });

    it("отклоняет юзернейм длиннее 64 символов (400, а не ошибка БД)", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/approve")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "x".repeat(65), approved: true })
        .expect(400);

      expect(JSON.stringify(res.body)).toContain("username: максимум 64 символов");
    });

    it("отклоняет ник с недопустимыми символами (400, не 404)", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/approve")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "john/doe", approved: true })
        .expect(400);

      expect(JSON.stringify(res.body)).toContain("username: только латиница, цифры и _");
    });
  });

  describe("PATCH /v1/panel/users/ban", () => {
    it("банит и разбанивает пользователя", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/ban")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "user", banned: true })
        .expect(200);

      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      const target = res.body.items.find((u: { username: string }) => u.username === "user");
      expect(target.banned).toBe(true);

      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/ban")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "user", banned: false })
        .expect(200);
    });

    it("отклоняет ник с недопустимыми символами (400, не 404)", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/ban")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "john/doe", banned: true })
        .expect(400);

      expect(JSON.stringify(res.body)).toContain("username: только латиница, цифры и _");
    });
  });

  describe("PATCH /v1/panel/users/role", () => {
    it("изменяет роль пользователя", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/role")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "roleuser", role: "moderator" })
        .expect(200);

      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      const target = res.body.items.find((u: { username: string }) => u.username === "roleuser");
      expect(target.role).toBe("moderator");
    });

    it("возвращает 400 при недопустимой роли", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/role")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "roleuser", role: "superadmin" })
        .expect(400);
    });

    it("отклоняет ник с недопустимыми символами (400, не 404)", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/role")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "john/doe", role: "user" })
        .expect(400);

      expect(JSON.stringify(res.body)).toContain("username: только латиница, цифры и _");
    });

    it("возвращает 403 при попытке админа выдать роль admin", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/role")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "roleuser", role: "admin" })
        .expect(403);

      const store = app.get(AdminMapStoreToken, { strict: false });
      expect((await store.findByUsername("roleuser"))?.role).not.toBe("admin");
    });

    it("владелец может выдать роль admin", async () => {
      try {
        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/role")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ username: "roleuser", role: "admin" })
          .expect(200);

        const store = app.get(AdminMapStoreToken, { strict: false });
        expect((await store.findByUsername("roleuser"))?.role).toBe("admin");
      } finally {
        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/role")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ username: "roleuser", role: "user" })
          .expect(200);
      }
    });

    it("админ может выдать роль ниже своей", async () => {
      try {
        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/role")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ username: "alice", role: "moderator" })
          .expect(200);

        const store = app.get(AdminMapStoreToken, { strict: false });
        expect((await store.findByUsername("alice"))?.role).toBe("moderator");
      } finally {
        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/role")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ username: "alice", role: "user" })
          .expect(200);
      }
    });
  });

  describe("PATCH /v1/panel/users/password", () => {
    it("владелец задаёт новый пароль без знания старого", async () => {
      const authStore = app.get(AuthStoreToken, { strict: false });
      await authStore.saveRefresh(
        "password-test-jti",
        { userId: "user-uuid", username: "user" },
        new Date(Date.now() + 60 * 60 * 1000),
      );

      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "user", password: "ownernewpass" })
        .expect(200);

      expect(res.body.success).toBe(true);

      const stored = await authStore.findByUsername("user");
      expect(await Bun.password.verify("ownernewpass", stored!.passwordHash)).toBe(true);
      expect(await Bun.password.verify("useroldpass", stored!.passwordHash)).toBe(false);
      expect(stored?.passwordChangedAt).toBeInstanceOf(Date);
      expect(await authStore.findRefresh("password-test-jti")).toBeUndefined();
    });

    it("возвращает 403 для админа", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "user", password: "adminsetpass" })
        .expect(403);
    });

    it("возвращает 403 для не-админа", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ username: "user", password: "usersetpass" })
        .expect(403);
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .send({ username: "user", password: "anypass123" })
        .expect(401);
    });

    it("возвращает 404 для несуществующего пользователя", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "nonexistent", password: "anypass123" })
        .expect(404);
    });

    it("возвращает 403 при попытке изменить пароль владельца", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "owner", password: "anypass123" })
        .expect(403);
    });

    it("возвращает 400 при коротком пароле", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "user", password: "123" })
        .expect(400);
    });

    it("отклоняет ник с недопустимыми символами (400, не 404)", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/password")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "john/doe", password: "anypass123" })
        .expect(400);

      expect(JSON.stringify(res.body)).toContain("username: только латиница, цифры и _");
    });
  });

  describe("PATCH /v1/panel/users/owner", () => {
    it("владелец назначает пользователя овнером, роли синхронны в обоих сторах", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/owner")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "futureowner" })
        .expect(200);

      expect(res.body.success).toBe(true);

      const adminStore = app.get(AdminMapStoreToken, { strict: false });
      const authStore = app.get(AuthStoreToken, { strict: false });
      expect((await adminStore.findByUsername("futureowner"))?.role).toBe("owner");
      expect((await authStore.findByUsername("futureowner"))?.role).toBe("owner");
      expect((await adminStore.findByUsername("owner"))?.role).toBe("owner");
    });

    it("возвращает 403 для админа", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/owner")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "futureowner" })
        .expect(403);
    });

    it("возвращает 403 для не-админа", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/owner")
        .set("Authorization", `Bearer ${userToken}`)
        .send({ username: "futureowner" })
        .expect(403);
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/owner")
        .send({ username: "futureowner" })
        .expect(401);
    });

    it("возвращает 404 для несуществующего пользователя", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/owner")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "nonexistent" })
        .expect(404);
    });

    it("отклоняет ник с недопустимыми символами (400, не 404)", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/owner")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "john/doe" })
        .expect(400);

      expect(JSON.stringify(res.body)).toContain("username: только латиница, цифры и _");
    });
  });

  describe("DELETE /v1/panel/users/:username", () => {
    it("удаляет пользователя", async () => {
      const res = await supertest(app.getHttpServer())
        .delete("/v1/panel/users/modtarget")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.username).toBe("modtarget");

      const live = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=modtarget")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);
      expect(live.body.items.map((u: { username: string }) => u.username)).not.toContain(
        "modtarget",
      );

      const store = app.get(AdminMapStoreToken, { strict: false });
      await store.restoreUser("modtarget");

      const restored = await supertest(app.getHttpServer())
        .get("/v1/panel/users?username=modtarget")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);
      expect(restored.body.items.map((u: { username: string }) => u.username)).toContain(
        "modtarget",
      );
    });

    it("возвращает 404 для несуществующего пользователя", async () => {
      await supertest(app.getHttpServer())
        .delete("/v1/panel/users/nonexistent")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(404);
    });

    it("возвращает 403 при удалении другого админа админом", async () => {
      await supertest(app.getHttpServer())
        .delete("/v1/panel/users/secondadmin")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
    });

    it("возвращает 403 при удалении владельца админом", async () => {
      await supertest(app.getHttpServer())
        .delete("/v1/panel/users/owner")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
    });

    it("админ может удалить пользователя с ролью ниже", async () => {
      await supertest(app.getHttpServer())
        .delete("/v1/panel/users/modtarget")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      const store = app.get(AdminMapStoreToken, { strict: false });
      await store.restoreUser("modtarget");
    });

    it("удаление отзывает доступ в auth-сторе и чистит refresh-токены", async () => {
      const adminStore = app.get(AdminMapStoreToken, { strict: false });
      const authStore = app.get(AuthStoreToken, { strict: false });
      await adminStore.saveUser({
        uuid: "deletable-uuid",
        username: "deletable",
        role: "user",
        approved: true,
        banned: false,
      });
      await authStore.saveUser({
        uuid: "deletable-uuid",
        username: "deletable",
        passwordHash: await Bun.password.hash("deletemepass"),
        role: "user",
        approved: true,
        banned: false,
      });
      await authStore.saveRefresh(
        "deletable-jti",
        { userId: "deletable-uuid", username: "deletable" },
        new Date(Date.now() + 60 * 60 * 1000),
      );

      try {
        await supertest(app.getHttpServer())
          .delete("/v1/panel/users/deletable")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);

        expect(await authStore.findByUsername("deletable")).toBeUndefined();
        expect(await authStore.userExists("deletable")).toBe(false);
        expect(await authStore.findRefresh("deletable-jti")).toBeUndefined();
      } finally {
        await adminStore.deleteUser("deletable");
        await authStore.deleteUser("deletable-uuid");
      }
    });

    it("возвращает 400 для юзернейма длиннее 64 символов", async () => {
      await supertest(app.getHttpServer())
        .delete(`/v1/panel/users/${"a".repeat(65)}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("пропускает юзернейм длиной 64 символа к поиску пользователя", async () => {
      await supertest(app.getHttpServer())
        .delete(`/v1/panel/users/${"a".repeat(64)}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(404);
    });
  });

  describe("GET /v1/panel/users/deleted", () => {
    it("возвращает удалённых пользователей с пагинацией для владельца", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      const usernames = res.body.items.map((u: { username: string }) => u.username);
      for (const expected of ["dana", "dave", "derek", "deletedadmin", "deletedowner"]) {
        expect(usernames).toContain(expected);
      }
      expect(res.body.total).toBeGreaterThanOrEqual(6);
      expect(res.body.limit).toBe(10);
      expect(res.body.offset).toBe(0);
      expect(res.body.items[0]).toHaveProperty("role");
      expect(res.body.items[0]).toHaveProperty("approved");
      expect(res.body.items[0]).toHaveProperty("banned");
      expect(res.body.items[0]).toHaveProperty("deletedAt");
    });

    it("пагинрует через limit и offset", async () => {
      const firstPage = await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?limit=2")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(firstPage.body.items.length).toBe(2);
      expect(firstPage.body.total).toBeGreaterThanOrEqual(6);

      const secondPage = await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?limit=2&offset=2")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(secondPage.body.offset).toBe(2);
      expect(secondPage.body.total).toBe(firstPage.body.total);
      const firstPageNames = firstPage.body.items.map((u: { username: string }) => u.username);
      const secondPageNames = secondPage.body.items.map((u: { username: string }) => u.username);
      for (const name of secondPageNames) {
        expect(firstPageNames).not.toContain(name);
      }
    });

    it("ищет по username с начала имени без учёта регистра", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?username=deleted")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      const usernames = res.body.items.map((u: { username: string }) => u.username);
      expect(usernames).toContain("deletedadmin");
      expect(usernames).toContain("deletedowner");
      expect(usernames).toContain("deletedmod");
      expect(res.body.total).toBe(3);
    });

    it("не ищет по подстроке в середине юзернейма", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?username=ana")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(res.body.items).toEqual([]);
      expect(res.body.total).toBe(0);
    });

    it("возвращает 403 для админа", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
    });

    it("возвращает 403 для не-админа", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted")
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer()).get("/v1/panel/users/deleted").expect(401);
    });

    it("возвращает 400 при limit вне диапазона", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?limit=0")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(400);

      await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?limit=101")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(400);
    });

    it("возвращает 400 при отрицательном offset", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?offset=-1")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(400);
    });

    it("возвращает 400 при пустом username", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?username=")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(400);
    });
  });

  describe("PATCH /v1/panel/users/:username/restore", () => {
    it("восстанавливает удалённого пользователя", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/deletedmod/restore")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(res.body.username).toBe("deletedmod");

      const store = app.get(AdminMapStoreToken, { strict: false });
      await store.deleteUser("deletedmod");
    });

    it("возвращает 403 при восстановлении удалённого админа админом", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/deletedadmin/restore")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
    });

    it("возвращает 403 при восстановлении удалённого владельца админом", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/deletedowner/restore")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
    });

    it("админ может восстановить удалённого модератора", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/deletedmod/restore")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      const store = app.get(AdminMapStoreToken, { strict: false });
      await store.deleteUser("deletedmod");
    });

    it("владелец может восстановить удалённого админа", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/deletedadmin/restore")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      const store = app.get(AdminMapStoreToken, { strict: false });
      await store.deleteUser("deletedadmin");
    });

    it("восстановление возвращает доступ в auth-сторе", async () => {
      const adminStore = app.get(AdminMapStoreToken, { strict: false });
      const authStore = app.get(AuthStoreToken, { strict: false });
      const passwordHash = await Bun.password.hash("restorablepass");
      await adminStore.saveUser({
        uuid: "restorable-uuid",
        username: "restorable",
        role: "user",
        approved: true,
        banned: false,
      });
      await authStore.saveUser({
        uuid: "restorable-uuid",
        username: "restorable",
        passwordHash,
        role: "user",
        approved: true,
        banned: false,
      });

      try {
        await supertest(app.getHttpServer())
          .delete("/v1/panel/users/restorable")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);

        expect(await authStore.findByUsername("restorable")).toBeUndefined();

        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/restorable/restore")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);

        const restored = await authStore.findByUsername("restorable");
        expect(restored?.uuid).toBe("restorable-uuid");
        expect(restored?.passwordHash).toBe(passwordHash);
      } finally {
        await adminStore.deleteUser("restorable");
        await authStore.deleteUser("restorable-uuid");
      }
    });

    it("возвращает 404 для несуществующего удалённого пользователя", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/nonexistent/restore")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(404);
    });

    it("возвращает 400 для юзернейма длиннее 64 символов", async () => {
      await supertest(app.getHttpServer())
        .patch(`/v1/panel/users/${"a".repeat(65)}/restore`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(400);
    });

    it("возвращает 409 если юзернейм занят живым пользователем", async () => {
      const store = app.get(AdminMapStoreToken, { strict: false });
      await store.saveUser({
        uuid: "occupied-old-uuid",
        username: "occupied",
        role: "user",
        approved: true,
        banned: false,
      });
      await store.deleteUser("occupied");
      await store.saveUser({
        uuid: "occupied-live-uuid",
        username: "occupied",
        role: "user",
        approved: true,
        banned: false,
      });

      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/users/occupied/restore")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(409);

      expect(res.body.message).toContain("занят");
      expect((await store.findByUsername("occupied"))?.uuid).toBe("occupied-live-uuid");
      expect(await store.findDeletedByUsername("occupied")).toBeDefined();

      await store.deleteUser("occupied");
    });
  });

  describe("Иерархия ролей при мутациях", () => {
    it("admin не может забанить другого admin", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/ban")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "secondadmin", banned: true })
        .expect(403);
    });

    it("admin не может изменить роль другого admin", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/role")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "secondadmin", role: "user" })
        .expect(403);
    });

    it("admin не может изменить одобрение другого admin", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/approve")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ username: "secondadmin", approved: false })
        .expect(403);
    });

    it("owner может забанить и разбанить admin", async () => {
      try {
        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/ban")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ username: "secondadmin", banned: true })
          .expect(200);
      } finally {
        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/ban")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ username: "secondadmin", banned: false });
      }
    });
  });

  describe("Аудит мутаций", () => {
    it("успех пишется в log, отказ — в error, с актором и целью", async () => {
      const store = app.get(AdminMapStoreToken, { strict: false });
      const authStore = app.get(AuthStoreToken, { strict: false });
      await store.saveUser({
        uuid: "audituser-uuid",
        username: "audituser",
        role: "user",
        approved: true,
        banned: false,
      });
      await authStore.saveUser({
        uuid: "audituser-uuid",
        username: "audituser",
        passwordHash: "placeholder-hash",
        role: "user",
        approved: true,
        banned: false,
      });

      const logSpy = spyOn(Logger.prototype, "log");
      const errorSpy = spyOn(Logger.prototype, "error");
      try {
        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/ban")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ username: "audituser", banned: true })
          .expect(200);

        const successPayloads = logSpy.mock.calls.map((call) => JSON.stringify(call));
        expect(
          successPayloads.some(
            (payload) =>
              payload.includes("audituser") && payload.includes("admin") && payload.includes("ban"),
          ),
        ).toBe(true);

        await supertest(app.getHttpServer())
          .patch("/v1/panel/users/ban")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ username: "secondadmin", banned: true })
          .expect(403);

        const refusalPayloads = errorSpy.mock.calls.map((call) => JSON.stringify(call));
        expect(
          refusalPayloads.some(
            (payload) => payload.includes("secondadmin") && payload.includes("admin"),
          ),
        ).toBe(true);
      } finally {
        logSpy.mockRestore();
        errorSpy.mockRestore();
        await store.setBanned("audituser", false);
        await store.deleteUser("audituser");
        await authStore.deleteUser("audituser-uuid");
      }
    });
  });

  describe("Повторное удаление пользователя", () => {
    it("перезаписывает запись в удалённых при повторном удалении", async () => {
      const store = app.get(AdminMapStoreToken, { strict: false });
      const authStore = app.get(AuthStoreToken, { strict: false });
      await store.saveUser({
        uuid: "repeatuser-uuid",
        username: "repeatuser",
        role: "user",
        approved: true,
        banned: false,
      });
      await authStore.saveUser({
        uuid: "repeatuser-uuid",
        username: "repeatuser",
        passwordHash: "placeholder-hash",
        role: "user",
        approved: true,
        banned: false,
      });

      await supertest(app.getHttpServer())
        .delete("/v1/panel/users/repeatuser")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/repeatuser/restore")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      await supertest(app.getHttpServer())
        .patch("/v1/panel/users/ban")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ username: "repeatuser", banned: true })
        .expect(200);

      await supertest(app.getHttpServer())
        .delete("/v1/panel/users/repeatuser")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      const deleted = await supertest(app.getHttpServer())
        .get("/v1/panel/users/deleted?username=repeatuser")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      const matches = deleted.body.items.filter(
        (u: { username: string }) => u.username === "repeatuser",
      );
      expect(matches.length).toBe(1);
      expect(matches[0].banned).toBe(true);
    });
  });

  function stubRestartPipeline(
    restartService: TechnicalRestartService,
    rebuildService: TechnicalRebuildService,
  ): {
    signalled: () => boolean;
    steps: () => string[];
  } {
    let shutdownSignalled = false;
    const stepCalls: string[] = [];
    restartService.sendShutdownSignal = () => {
      shutdownSignalled = true;
    };
    rebuildService.gitPull = async () => {
      stepCalls.push("gitPull");
      return { before: "rev-before", after: "rev-after" };
    };
    rebuildService.installDependencies = async () => {
      stepCalls.push("installDependencies");
    };
    rebuildService.runMigrations = async () => {
      stepCalls.push("runMigrations");
    };
    rebuildService.buildBinary = async () => {
      stepCalls.push("buildBinary");
    };
    return {
      signalled: () => shutdownSignalled,
      steps: () => stepCalls,
    };
  }

  describe("POST /v1/panel/server/restart", () => {
    it("без body перезапускает сервер без пересборки", async () => {
      const stub = stubRestartPipeline(
        app.get(TechnicalRestartService),
        app.get(TechnicalRebuildService),
      );

      const res = await supertest(app.getHttpServer())
        .post("/v1/panel/server/restart")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(201);

      expect(res.body.success).toBe(true);
      await Bun.sleep(500);
      expect(stub.signalled()).toBe(true);
      expect(stub.steps()).toEqual([]);
    });

    it("rebuild: true отвечает 202 и выполняет конвейер в фоне", async () => {
      const stub = stubRestartPipeline(
        app.get(TechnicalRestartService),
        app.get(TechnicalRebuildService),
      );

      const res = await supertest(app.getHttpServer())
        .post("/v1/panel/server/restart")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ rebuild: true })
        .expect(202);

      expect(res.body.success).toBe(true);
      await waitForCondition(() => stub.steps().length === 4);
      await waitForCondition(() => stub.signalled());
    });

    it("rebuild: true при упавшем шаге: 202, ошибка в статусе, без перезапуска", async () => {
      const restartService = app.get(TechnicalRestartService);
      const rebuildService = app.get(TechnicalRebuildService);
      const stub = stubRestartPipeline(restartService, rebuildService);
      rebuildService.gitPull = async () => {
        throw new InternalServerErrorException("Пересборка не удалась на шаге git pull");
      };

      await supertest(app.getHttpServer())
        .post("/v1/panel/server/restart")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ rebuild: true })
        .expect(202);

      await waitForCondition(() => rebuildService.getRebuildStatus().lastError !== null);
      await Bun.sleep(500);
      expect(stub.signalled()).toBe(false);
      expect(stub.steps()).toEqual([]);
    });

    it("возвращает 409 пока пересборка выполняется", async () => {
      const restartService = app.get(TechnicalRestartService);
      const rebuildService = app.get(TechnicalRebuildService);
      stubRestartPipeline(restartService, rebuildService);
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      rebuildService.gitPull = async () => {
        await gate;
        return { before: "rev-before", after: "rev-after" };
      };

      try {
        await supertest(app.getHttpServer())
          .post("/v1/panel/server/restart")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ rebuild: true })
          .expect(202);
        await waitForCondition(() => rebuildService.getRebuildStatus().inProgress);

        await supertest(app.getHttpServer())
          .post("/v1/panel/server/restart")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ rebuild: true })
          .expect(409);
      } finally {
        release();
      }

      await waitForCondition(() => !rebuildService.getRebuildStatus().inProgress);
    });

    it("возвращает 400 при не-булевом rebuild", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/panel/server/restart")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ rebuild: "yes" })
        .expect(400);
    });

    it("возвращает 403 для админа", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/panel/server/restart")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ rebuild: true })
        .expect(403);
    });

    it("возвращает 403 для обычного пользователя", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/panel/server/restart")
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer()).post("/v1/panel/server/restart").expect(401);
    });
  });

  describe("GET /v1/panel/server/rebuild", () => {
    it("отдаёт статус выполняющейся и завершённой пересборки", async () => {
      const restartService = app.get(TechnicalRestartService);
      const rebuildService = app.get(TechnicalRebuildService);
      const stub = stubRestartPipeline(restartService, rebuildService);
      let release = (): void => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      rebuildService.gitPull = async () => {
        await gate;
        return { before: "rev-before", after: "rev-after" };
      };

      try {
        await supertest(app.getHttpServer())
          .post("/v1/panel/server/restart")
          .set("Authorization", `Bearer ${ownerToken}`)
          .send({ rebuild: true })
          .expect(202);

        await waitForCondition(() => rebuildService.getRebuildStatus().inProgress);

        const running = await supertest(app.getHttpServer())
          .get("/v1/panel/server/rebuild")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);
        expect(running.body.inProgress).toBe(true);
      } finally {
        release();
      }

      await waitForCondition(() => !rebuildService.getRebuildStatus().inProgress);

      const done = await supertest(app.getHttpServer())
        .get("/v1/panel/server/rebuild")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);
      expect(done.body.inProgress).toBe(false);
      expect(done.body.lastError).toBeNull();
      expect(done.body.revisionBefore).toBe("rev-before");
      expect(done.body.revisionAfter).toBe("rev-after");
      expect(stub.signalled()).toBe(true);
    });

    it("возвращает 403 для админа и обычного пользователя", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/server/rebuild")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
      await supertest(app.getHttpServer())
        .get("/v1/panel/server/rebuild")
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer()).get("/v1/panel/server/rebuild").expect(401);
    });
  });

  describe("GET /v1/panel/logs", () => {
    const FILTER_DATE = "2099-06-15";
    const FILTER_LOG_FILE = join(process.cwd(), "logs", `${FILTER_DATE}.log`);

    beforeAll(() => {
      mkdirSync(join(process.cwd(), "logs"), { recursive: true });
      writeFileSync(
        FILTER_LOG_FILE,
        [
          JSON.stringify({
            level: 30,
            time: 1,
            name: "Limacina",
            context: "App",
            msg: "Идет запуск...",
          }),
          requestLine("req-1", "/v1/common/auth/login", "127.0.0.1", 200),
          requestLine("req-2", "/v1/common/auth/registration", "192.168.1.10", 400),
          requestLine("req-3", "/v1/panel/logs", "10.0.0.5", 500),
          "not-a-json-line",
        ].join("\n"),
      );
    });

    afterAll(() => {
      rmSync(FILTER_LOG_FILE, { force: true });
    });

    it("возвращает логи за сегодня", async () => {
      const today = new Date().toISOString().slice(0, 10);
      const res = await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${today}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body).toHaveProperty("date", today);
      expect(res.body).toHaveProperty("total");
      expect(Array.isArray(res.body.lines)).toBe(true);
    });

    it("не возвращает строки без кода статуса", async () => {
      const res = await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.total).toBe(3);
      expect(res.body.lines.length).toBe(3);
      const statusCodes = res.body.lines.map((line: string) => JSON.parse(line).res.statusCode);
      expect(statusCodes).toEqual([200, 400, 500]);
    });

    it("фильтрует по статус-коду", async () => {
      const res = await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}&statusCode=400`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.total).toBe(1);
      expect(JSON.parse(res.body.lines[0]).res.statusCode).toBe(400);
    });

    it("фильтрует по url как по подстроке без учёта регистра", async () => {
      const res = await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}&url=/COMMON/auth`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.total).toBe(2);
      const urls = res.body.lines.map((line: string) => JSON.parse(line).req.url);
      expect(urls).toEqual(["/v1/common/auth/login", "/v1/common/auth/registration"]);
    });

    it("фильтрует по ip как по подстроке", async () => {
      const res = await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}&ip=192.168.`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.total).toBe(1);
      expect(JSON.parse(res.body.lines[0]).req.remoteAddress).toBe("192.168.1.10");
    });

    it("комбинирует фильтры", async () => {
      const res = await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}&statusCode=200&url=login&ip=127.0.0.1`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(res.body.total).toBe(1);
      expect(JSON.parse(res.body.lines[0]).req.url).toBe("/v1/common/auth/login");
    });

    it("возвращает 400 при статус-коде вне диапазона", async () => {
      await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}&statusCode=99`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 400 при нечисловом статус-коде", async () => {
      await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}&statusCode=abc`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 400 при пустом фильтре url", async () => {
      await supertest(app.getHttpServer())
        .get(`/v1/panel/logs?date=${FILTER_DATE}&url=`)
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 400 при неверном формате даты", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/logs?date=not-a-date")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(400);
    });

    it("возвращает 403 для не-админа", async () => {
      await supertest(app.getHttpServer())
        .get("/v1/panel/logs")
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);
    });
  });

  describe("GET /v1/panel/logs/dates", () => {
    it("возвращает список доступных дат", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/logs/dates")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
    });
  });

  describe("PATCH /v1/panel/launcher/config", () => {
    beforeAll(() => {
      if (existsSync(CONFIG_FILE)) {
        renameSync(CONFIG_FILE, CONFIG_BACKUP);
      }
    });

    afterAll(() => {
      if (existsSync(CONFIG_FILE)) {
        unlinkSync(CONFIG_FILE);
      }
      if (existsSync(CONFIG_BACKUP)) {
        renameSync(CONFIG_BACKUP, CONFIG_FILE);
      }
    });

    const validConfig = {
      projectName: "V1TestProject",
      mcVersion: "1.21.1",
      modLoader: "neoforge",
      loaderVersion: "21.1.0",
      jvmArgs: ["-XX:+UseG1GC"],
      minMemory: "-Xms512M",
      maxMemory: "-Xmx2048M",
      online: true,
    };

    it("создаёт конфиг (единственная точка записи)", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send(validConfig)
        .expect(200);

      expect(res.body.projectName).toBe("V1TestProject");

      const content = readFileSync(CONFIG_FILE, "utf-8");
      expect(content).toContain("V1TestProject");
      expect(existsSync(`${CONFIG_FILE}.tmp`)).toBe(false);
    });

    it("повторная запись конфига заменяет файл целиком и подчищает temp", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ ...validConfig, projectName: "V1SecondWrite" })
        .expect(200);

      const content = readFileSync(CONFIG_FILE, "utf-8");
      expect(content).toContain("V1SecondWrite");
      expect(existsSync(`${CONFIG_FILE}.tmp`)).toBe(false);
    });

    it("возвращает 403 для не-админа", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${userToken}`)
        .send(validConfig)
        .expect(403);
    });

    it("возвращает 403 для админа — запись конфига привилегия овнера", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(validConfig)
        .expect(403);
    });

    it("возвращает 400 при отсутствии обязательных полей", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ projectName: "OnlyName" })
        .expect(400);
    });

    it("возвращает 400 при невалидных данных", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ ...validConfig, online: "not-a-bool" })
        .expect(400);
    });

    it("сохраняет additiveFolders и исключает из них папки из syncFolders", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({
          ...validConfig,
          syncFolders: ["mods"],
          additiveFolders: [" config/ ", "mods", "config\\sub"],
        })
        .expect(200);

      expect(res.body.additiveFolders).toEqual(["config", "config/sub"]);
      const content = readFileSync(CONFIG_FILE, "utf-8");
      expect(content).toContain("additiveFolders = [");
      expect(content).toContain('"config/sub"');
    });

    it("возвращает 400 при additiveFolders не-массивом", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ ...validConfig, additiveFolders: "config" })
        .expect(400);
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/config")
        .send(validConfig)
        .expect(401);
    });
  });

  describe("GET /v1/panel/launcher/folders", () => {
    const ROOT = join("public", "launcher");
    const FIXTURE_PREFIX = `folders-e2e-${process.pid}`;
    const FIXTURE_A = join(ROOT, `${FIXTURE_PREFIX}-a`);
    const FIXTURE_B = join(ROOT, `${FIXTURE_PREFIX}-b`);
    const FIXTURE_HIDDEN = join(ROOT, `.${FIXTURE_PREFIX}-hidden`);

    beforeAll(() => {
      mkdirSync(FIXTURE_A, { recursive: true });
      mkdirSync(FIXTURE_B, { recursive: true });
      mkdirSync(FIXTURE_HIDDEN, { recursive: true });
    });

    afterAll(() => {
      rmSync(FIXTURE_A, { recursive: true, force: true });
      rmSync(FIXTURE_B, { recursive: true, force: true });
      rmSync(FIXTURE_HIDDEN, { recursive: true, force: true });
    });

    it("возвращает 401 без токена и 403 для не-овнера", async () => {
      await supertest(app.getHttpServer()).get("/v1/panel/launcher/folders").expect(401);
      await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/folders")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
      await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/folders")
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);
    });

    it("owner получает доступные папки без скрытых и optional-mods", async () => {
      const res = await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/folders")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(200);

      expect(Array.isArray(res.body.folders)).toBe(true);
      expect(res.body.folders).toContain(`${FIXTURE_PREFIX}-a`);
      expect(res.body.folders).toContain(`${FIXTURE_PREFIX}-b`);
      expect(res.body.folders).not.toContain(`.${FIXTURE_PREFIX}-hidden`);
      expect(res.body.folders).not.toContain("optional-mods");
      expect(res.body.folders.indexOf(`${FIXTURE_PREFIX}-a`)).toBeLessThan(
        res.body.folders.indexOf(`${FIXTURE_PREFIX}-b`),
      );
    });
  });

  describe("Моды лаунчера (/v1/panel/launcher/mods)", () => {
    const MODS_ROOT = join("public", "launcher", "mods");
    const MODS_BACKUP = join("public", "launcher", `.mods-backup-${process.pid}`);
    let hadModsDir = false;

    beforeAll(() => {
      hadModsDir = existsSync(MODS_ROOT);
      if (hadModsDir) {
        renameSync(MODS_ROOT, MODS_BACKUP);
      }
    });

    afterAll(() => {
      rmSync(MODS_ROOT, { recursive: true, force: true });
      rmSync(UPLOAD_TMP_DIR, { recursive: true, force: true });
      if (hadModsDir) {
        mkdirSync(join("public", "launcher"), { recursive: true });
        renameSync(MODS_BACKUP, MODS_ROOT);
      }
    });

    it("возвращает 401 без токена и 403 для не-овнера", async () => {
      await supertest(app.getHttpServer()).get("/v1/panel/launcher/mods").expect(401);
      await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/mods")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
      await supertest(app.getHttpServer())
        .get("/v1/panel/launcher/mods")
        .set("Authorization", `Bearer ${userToken}`)
        .expect(403);
      await supertest(app.getHttpServer())
        .post("/v1/panel/launcher/mods")
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from("mod"), "admin-mod.jar")
        .expect(403);
      await supertest(app.getHttpServer())
        .delete("/v1/panel/launcher/mods/admin-mod.jar")
        .set("Authorization", `Bearer ${adminToken}`)
        .expect(403);
    });

    it("загружает несколько модов, отдаёт список и удаляет по одному", async () => {
      try {
        const upload = await supertest(app.getHttpServer())
          .post("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .attach("file", Buffer.from("one"), "e2e-one.jar")
          .attach("files", Buffer.from("two-bytes"), "e2e-two.jar")
          .expect(201);

        expect(upload.body).toEqual({ uploaded: ["e2e-one.jar", "e2e-two.jar"] });
        expect(readFileSync(join(MODS_ROOT, "e2e-one.jar"), "utf-8")).toBe("one");
        expect(readFileSync(join(MODS_ROOT, "e2e-two.jar"), "utf-8")).toBe("two-bytes");

        const list = await supertest(app.getHttpServer())
          .get("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);
        expect(list.body.mods).toContainEqual({ name: "e2e-one.jar", size: 3 });
        expect(list.body.mods).toContainEqual({ name: "e2e-two.jar", size: 9 });

        const deleted = await supertest(app.getHttpServer())
          .delete("/v1/panel/launcher/mods/e2e-one.jar")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);
        expect(deleted.body).toEqual({ success: true });
        expect(existsSync(join(MODS_ROOT, "e2e-one.jar"))).toBeFalse();

        const afterDelete = await supertest(app.getHttpServer())
          .get("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);
        const names = afterDelete.body.mods.map((mod: { name: string }) => mod.name);
        expect(names).not.toContain("e2e-one.jar");
        expect(names).toContain("e2e-two.jar");
      } finally {
        rmSync(join(MODS_ROOT, "e2e-one.jar"), { force: true });
        rmSync(join(MODS_ROOT, "e2e-two.jar"), { force: true });
      }
    });

    it("заменяет мод с тем же именем", async () => {
      try {
        mkdirSync(MODS_ROOT, { recursive: true });
        writeFileSync(join(MODS_ROOT, "e2e-replace.jar"), "old-content");

        await supertest(app.getHttpServer())
          .post("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .attach("file", Buffer.from("new-content"), "e2e-replace.jar")
          .expect(201);

        expect(readFileSync(join(MODS_ROOT, "e2e-replace.jar"), "utf-8")).toBe("new-content");
        expect(existsSync(UPLOAD_TMP_DIR) ? readdirSync(UPLOAD_TMP_DIR) : []).toEqual([]);
      } finally {
        rmSync(join(MODS_ROOT, "e2e-replace.jar"), { force: true });
      }
    });

    it("кеширует список на 30 секунд и сбрасывает кеш после загрузки", async () => {
      const externalPath = join(MODS_ROOT, "e2e-external.jar");
      const uploadPath = join(MODS_ROOT, "e2e-invalidate.jar");
      try {
        mkdirSync(MODS_ROOT, { recursive: true });
        await supertest(app.getHttpServer())
          .get("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);

        writeFileSync(externalPath, "external");

        const cached = await supertest(app.getHttpServer())
          .get("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);
        expect(cached.body.mods.map((mod: { name: string }) => mod.name)).not.toContain(
          "e2e-external.jar",
        );

        await supertest(app.getHttpServer())
          .post("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .attach("file", Buffer.from("fresh"), "e2e-invalidate.jar")
          .expect(201);

        const fresh = await supertest(app.getHttpServer())
          .get("/v1/panel/launcher/mods")
          .set("Authorization", `Bearer ${ownerToken}`)
          .expect(200);
        const names = fresh.body.mods.map((mod: { name: string }) => mod.name);
        expect(names).toContain("e2e-external.jar");
        expect(names).toContain("e2e-invalidate.jar");
      } finally {
        rmSync(externalPath, { force: true });
        rmSync(uploadPath, { force: true });
      }
    });

    it("отклоняет не-.jar и загрузку без файлов", async () => {
      await supertest(app.getHttpServer())
        .post("/v1/panel/launcher/mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .attach("file", Buffer.from("zip"), "e2e-mod.zip")
        .expect(400);

      await supertest(app.getHttpServer())
        .post("/v1/panel/launcher/mods")
        .set("Authorization", `Bearer ${ownerToken}`)
        .field("comment", "no-files")
        .expect(400);
    });

    it("возвращает 404 для отсутствующего мода и 400 для недопустимого имени", async () => {
      await supertest(app.getHttpServer())
        .delete("/v1/panel/launcher/mods/e2e-missing.jar")
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(404);

      await supertest(app.getHttpServer())
        .delete(`/v1/panel/launcher/mods/${encodeURIComponent("..\\secret.jar")}`)
        .set("Authorization", `Bearer ${ownerToken}`)
        .expect(400);
    });
  });

  describe("PATCH /v1/panel/launcher/release (tauri-plugin-updater)", () => {
    const RELEASES_ROOT = join("public", "releases");
    const RELEASES_BACKUP = join("public", "releases.bak");
    const RELEASE_VERSION = "6.6.1";

    let releasesRootExisted = false;

    const releaseArtifact = (version: string, fileName: string): string =>
      join(RELEASES_ROOT, version, fileName);

    beforeAll(() => {
      releasesRootExisted = existsSync(RELEASES_ROOT);
      if (releasesRootExisted) {
        renameSync(RELEASES_ROOT, RELEASES_BACKUP);
      }
    });

    afterAll(() => {
      rmSync(RELEASES_ROOT, { recursive: true, force: true });
      rmSync(UPLOAD_TMP_DIR, { recursive: true, force: true });
      if (releasesRootExisted) {
        renameSync(RELEASES_BACKUP, RELEASES_ROOT);
      }
    });

    it("возвращает 401 без токена", async () => {
      await supertest(app.getHttpServer()).patch("/v1/panel/launcher/release").expect(401);
    });

    it("возвращает 400 без поля version", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${ownerToken}`)
        .attach("windows-x86_64", Buffer.from("installer"), "Setup.exe")
        .attach("windows-x86_64_sig", Buffer.from("sig"), "Setup.exe.sig")
        .expect(400);
    });

    it("возвращает 400 при невалидной версии", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${ownerToken}`)
        .field("version", "bad-version")
        .expect(400);
    });

    it("возвращает 400 при неизвестном имени файлового поля", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${ownerToken}`)
        .field("version", RELEASE_VERSION)
        .attach("linux_x64", Buffer.from("installer"), "app.AppImage")
        .expect(400);
    });

    it("возвращает 400 при неподдерживаемом расширении артефакта", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${ownerToken}`)
        .field("version", RELEASE_VERSION)
        .attach("windows-x86_64", Buffer.from("installer"), "Setup.msi")
        .attach("windows-x86_64_sig", Buffer.from("sig"), "Setup.exe.sig")
        .expect(400);
    });

    it("возвращает 400 при неполной паре артефакт+подпись", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${ownerToken}`)
        .field("version", RELEASE_VERSION)
        .attach("windows-x86_64", Buffer.from("installer"), "Setup.exe")
        .expect(400);
    });

    it("публикует релиз: артефакт и подпись по каноническим путям, temp чистится", async () => {
      const res = await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${ownerToken}`)
        .field("version", RELEASE_VERSION)
        .attach("windows-x86_64", Buffer.from("installer-content"), "Setup.exe")
        .attach("windows-x86_64_sig", Buffer.from("sig-content"), "Setup.exe.sig")
        .expect(200);

      expect(res.body).toEqual({
        version: RELEASE_VERSION,
        published: ["windows-x86_64"],
      });
      expect(
        readFileSync(
          releaseArtifact(RELEASE_VERSION, `Limacina-${RELEASE_VERSION}-windows-x86_64.exe`),
          "utf-8",
        ),
      ).toBe("installer-content");
      expect(
        readFileSync(
          releaseArtifact(RELEASE_VERSION, `Limacina-${RELEASE_VERSION}-windows-x86_64.exe.sig`),
          "utf-8",
        ),
      ).toBe("sig-content");
      expect(existsSync(UPLOAD_TMP_DIR) ? readdirSync(UPLOAD_TMP_DIR) : []).toEqual([]);
    });

    it("повторная публикация заменяет файлы релиза", async () => {
      const artifactPath = releaseArtifact(
        RELEASE_VERSION,
        `Limacina-${RELEASE_VERSION}-windows-x86_64.exe`,
      );

      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${ownerToken}`)
        .field("version", RELEASE_VERSION)
        .attach("windows-x86_64", Buffer.from("installer-v2"), "Setup.exe")
        .attach("windows-x86_64_sig", Buffer.from("sig-v2"), "Setup.exe.sig")
        .expect(200);

      expect(readFileSync(artifactPath, "utf-8")).toBe("installer-v2");
      expect(
        readdirSync(join(RELEASES_ROOT, RELEASE_VERSION)).some((file) =>
          file.endsWith(".replaced"),
        ),
      ).toBe(false);
    });

    it("возвращает 403 для админа — публикация релиза привилегия овнера", async () => {
      await supertest(app.getHttpServer())
        .patch("/v1/panel/launcher/release")
        .set("Authorization", `Bearer ${adminToken}`)
        .field("version", RELEASE_VERSION)
        .attach("windows-x86_64", Buffer.from("installer"), "Setup.exe")
        .attach("windows-x86_64_sig", Buffer.from("sig"), "Setup.exe.sig")
        .expect(403);
    });
  });
});
