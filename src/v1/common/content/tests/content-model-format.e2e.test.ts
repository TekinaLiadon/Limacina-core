import { setupTestEnv } from "../../../../utils/tests/test-env";
import { applyV1ApiPrefix } from "../../../../utils/tests/v1-prefix";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { type INestApplication, Injectable } from "@nestjs/common";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { Reflector } from "@nestjs/core";
import { Test, TestingModule } from "@nestjs/testing";
import { JwtModule, JwtService } from "@nestjs/jwt";
import { PassportModule, PassportStrategy } from "@nestjs/passport";
import { ExtractJwt, Strategy } from "passport-jwt";
import fastifyMultipart from "@fastify/multipart";
import supertest from "supertest";
import { V1ContentController } from "../content.controller";
import { UserContentService } from "../../../../user-content/user-content.service";
import {
  UserContentMapStore,
  UserContentStoreToken,
} from "../../../../user-content/user_content_store";
import GlobalConfig from "../../../../config/global-config";
import { AppConfigToken } from "../../../../config/app-config.provider";
import { JwtAuthGuard } from "../../../../common/jwt-auth.guard";
import { RolesGuard } from "../../../../common/roles.guard";

const BBMODEL_LIMIT_BYTES = 4194304;

interface UserIdentity {
  uuid: string;
  username: string;
}

const BB_USER: UserIdentity = { uuid: "v1fmt-bb-0001", username: "v1fmtbb" };
const CPM_USER: UserIdentity = { uuid: "v1fmt-cpm-0001", username: "v1fmtcpm" };
const BAD_USER: UserIdentity = { uuid: "v1fmt-bad-0001", username: "v1fmtbad" };
const LIMIT_USER: UserIdentity = { uuid: "v1fmt-lim-0001", username: "v1fmtlim" };

const sha256 = (bytes: Uint8Array | Buffer): string =>
  new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

const modelBytes = (sizeBytes: number): Buffer => {
  const bytes = Buffer.alloc(sizeBytes, 0x61);
  return bytes;
};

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
  return scanDir("public/models");
};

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

describe("V1 common/content — формат моделей", (): void => {
  let app: INestApplication;
  let jwtService: JwtService;
  const tokens = new Map<string, string>();

  const tokenOf = (user: UserIdentity): string => {
    const token = tokens.get(user.uuid);
    expect(token).toBeDefined();
    return token!;
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        PassportModule,
        JwtModule.register({
          secret: "test-access-secret",
          signOptions: { expiresIn: 31536000 },
        }),
      ],
      controllers: [V1ContentController],
      providers: [
        UserContentService,
        {
          provide: AppConfigToken,
          useFactory: () =>
            GlobalConfig.parseEnvOrExit({ ...process.env, MAX_MODELS_PER_USER: "10" }),
        },
        TestJwtStrategy,
        {
          provide: UserContentStoreToken,
          useClass: UserContentMapStore,
        },
      ],
    }).compile();

    app = moduleFixture.createNestApplication(new FastifyAdapter());
    await app.getHttpAdapter().getInstance().register(fastifyMultipart);
    const reflector = app.get(Reflector);
    app.useGlobalGuards(new JwtAuthGuard(reflector), new RolesGuard(reflector));
    jwtService = moduleFixture.get(JwtService);
    applyV1ApiPrefix(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();

    for (const user of [BB_USER, CPM_USER, BAD_USER, LIMIT_USER]) {
      tokens.set(
        user.uuid,
        jwtService.sign({ typ: "access", sub: user.uuid, username: user.username, role: "user" }),
      );
    }
  });

  afterAll(async () => {
    const store = app.get(UserContentStoreToken);
    for (const user of [BB_USER, CPM_USER, BAD_USER, LIMIT_USER]) {
      for (const item of await store.findByUserUuid(user.uuid, "model")) {
        const localPath = item.filePath.replace(/^https?:\/\/[^/]+\//, "public/");
        if (existsSync(localPath)) unlinkSync(localPath);
        await store.deleteByIdAndCountRemaining(item.id, "model");
      }
    }
    await app.close();
  });

  const uploadModel = async (
    user: UserIdentity,
    bytes: Buffer,
    format?: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const request = supertest(app.getHttpServer())
      .post("/v1/common/content/models")
      .set("Authorization", `Bearer ${tokenOf(user)}`)
      .attach("file", bytes, "model.bin");
    if (format !== undefined) request.field("format", format);
    return request;
  };

  describe("Загрузка с format=bbmodel", () => {
    it("возвращает 201 с format=bbmodel и файлом в public/models/bbmodel/", async () => {
      const bytes = modelBytes(2 * 1024 * 1024);
      const res = await uploadModel(BB_USER, bytes, "bbmodel");

      expect(res.status).toBe(201);
      expect(res.body["format"]).toBe("bbmodel");

      const url = res.body["url"] as string;
      expect(url).toContain("/models/bbmodel/");
      const localPath = url.replace(/^https?:\/\/[^/]+\//, "public/");
      expect(existsSync(localPath)).toBe(true);
    });

    it("список ?format=bbmodel отдаёт запись, ?format=cpm — нет", async () => {
      const bytes = modelBytes(1024 * 1024);
      const res = await uploadModel(BB_USER, bytes, "bbmodel");
      expect(res.status).toBe(201);
      const modelId = res.body["id"] as number;

      const bbList = await supertest(app.getHttpServer())
        .get(`/v1/common/content/models/${BB_USER.uuid}?format=bbmodel`)
        .set("Authorization", `Bearer ${tokenOf(BB_USER)}`)
        .expect(200);
      expect(bbList.body.some((item: { id: number }) => item.id === modelId)).toBe(true);

      const cpmList = await supertest(app.getHttpServer())
        .get(`/v1/common/content/models/${BB_USER.uuid}?format=cpm`)
        .set("Authorization", `Bearer ${tokenOf(BB_USER)}`)
        .expect(200);
      expect(cpmList.body.some((item: { id: number }) => item.id === modelId)).toBe(false);
    });
  });

  describe("Загрузка без поля format (совместимость)", () => {
    it("возвращает 201 с format=cpm и файлом в public/models/cpm/", async () => {
      const bytes = modelBytes(1024);
      const res = await uploadModel(CPM_USER, bytes);

      expect(res.status).toBe(201);
      expect(res.body["format"]).toBe("cpm");

      const url = res.body["url"] as string;
      expect(url).toContain("/models/cpm/");
      const localPath = url.replace(/^https?:\/\/[^/]+\//, "public/");
      expect(existsSync(localPath)).toBe(true);
    });

    it("старая запись user_models без формата отдаётся как cpm в списке", async () => {
      const store = app.get(UserContentStoreToken);
      const legacy = await store.save(
        CPM_USER.uuid,
        `http://localhost:3005/models/legacy-${sha256(Buffer.from("legacy-cpm"))}.bin`,
        "model",
      );

      const list = await supertest(app.getHttpServer())
        .get(`/v1/common/content/models/${CPM_USER.uuid}`)
        .set("Authorization", `Bearer ${tokenOf(CPM_USER)}`)
        .expect(200);

      const legacyEntry = list.body.find(
        (item: { id: number; format?: string }) => item.id === legacy.id,
      );
      expect(legacyEntry).toBeDefined();
      expect(legacyEntry?.format).toBe("cpm");

      await store.deleteByIdAndCountRemaining(legacy.id, "model");
    });
  });

  describe("Неизвестный формат", () => {
    it("format=figma вне whitelist даёт 400 с сообщением", async () => {
      const bytes = modelBytes(64);
      const res = await uploadModel(BAD_USER, bytes, "figma");

      expect(res.status).toBe(400);
      expect(typeof res.body["message"]).toBe("string");
      expect((res.body["message"] as string).length).toBeGreaterThan(0);
    });

    it("при отказе запись и файл не создаются", async () => {
      const bytes = modelBytes(64);
      const hash = sha256(bytes);
      const res = await uploadModel(BAD_USER, bytes, "figma");

      expect(res.status).toBe(400);

      const store = app.get(UserContentStoreToken);
      expect((await store.findByUserUuid(BAD_USER.uuid, "model")).length).toBe(0);
      expect(findFileByHash(BAD_USER.username, hash)).toBeUndefined();
    });
  });

  describe("Лимиты размеров по форматам", () => {
    it("cpm больше 256 КБ даёт 400", async () => {
      const bytes = modelBytes(257 * 1024);
      const hash = sha256(bytes);
      const res = await uploadModel(LIMIT_USER, bytes, "cpm");

      expect(res.status).toBe(400);

      const store = app.get(UserContentStoreToken);
      const items = await store.findByUserUuid(LIMIT_USER.uuid, "model");
      expect(items.some((item: { filePath: string }) => item.filePath.includes(hash))).toBe(false);
      expect(findFileByHash(LIMIT_USER.username, hash)).toBeUndefined();
    });

    it("bbmodel 2 МБ проходит лимит", async () => {
      const bytes = modelBytes(2 * 1024 * 1024);
      const res = await uploadModel(LIMIT_USER, bytes, "bbmodel");

      expect(res.status).toBe(201);
      expect(res.body["format"]).toBe("bbmodel");
      expect(
        existsSync((res.body["url"] as string).replace(/^https?:\/\/[^/]+\//, "public/")),
      ).toBe(true);
    });

    it("bbmodel больше 4 МБ даёт ошибку размера", async () => {
      const bytes = modelBytes(BBMODEL_LIMIT_BYTES + 1);
      const hash = sha256(bytes);
      const res = await uploadModel(LIMIT_USER, bytes, "bbmodel");

      expect(res.status).toBe(400);

      const store = app.get(UserContentStoreToken);
      const items = await store.findByUserUuid(LIMIT_USER.uuid, "model");
      expect(items.some((item: { filePath: string }) => item.filePath.includes(hash))).toBe(false);
      expect(findFileByHash(LIMIT_USER.username, hash)).toBeUndefined();
    });
  });
});
