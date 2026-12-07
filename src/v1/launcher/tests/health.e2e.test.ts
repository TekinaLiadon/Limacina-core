import { setupTestEnv } from "../../../utils/tests/test-env";
import { applyV1ApiPrefix } from "../../../utils/tests/v1-prefix";

setupTestEnv();

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type INestApplication } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { FastifyAdapter } from "@nestjs/platform-fastify";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { Test, TestingModule } from "@nestjs/testing";
import supertest from "supertest";
import { JwtAuthGuard } from "../../../common/jwt-auth.guard";
import { RolesGuard } from "../../../common/roles.guard";
import { IS_PUBLIC_KEY } from "../../../common/public.decorator";
import { V1LauncherHealthController } from "../health.controller";

describe("GET /v1/launcher/health", (): void => {
  let app: INestApplication;

  beforeAll(async (): Promise<void> => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      controllers: [V1LauncherHealthController],
    }).compile();

    app = moduleFixture.createNestApplication(new FastifyAdapter());
    const reflector = app.get(Reflector);
    app.useGlobalGuards(new JwtAuthGuard(reflector), new RolesGuard(reflector));
    applyV1ApiPrefix(app);
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  });

  afterAll(async (): Promise<void> => {
    await app.close();
  });

  it("отвечает 200 без токена под глобальными гардами", async (): Promise<void> => {
    const res = await supertest(app.getHttpServer()).get("/v1/launcher/health").expect(200);

    expect(res.body).toEqual({ success: true });
  });

  it("маршрут помечен @Public и не инжектит сервисов", async (): Promise<void> => {
    const reflector = app.get(Reflector);

    expect(reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [V1LauncherHealthController])).toBe(
      true,
    );
    expect(V1LauncherHealthController.length).toBe(0);
  });

  it("опубликован в Swagger с тегом launcher_health", async (): Promise<void> => {
    const document = SwaggerModule.createDocument(app, new DocumentBuilder().build());
    const operation = document.paths["/v1/launcher/health"]?.get;

    expect(operation?.tags).toContain("launcher_health");
    expect(operation?.responses["200"]).toBeDefined();
  });

  it("не меняет ответ между вызовами (без побочных эффектов)", async (): Promise<void> => {
    const first = await supertest(app.getHttpServer()).get("/v1/launcher/health").expect(200);
    const second = await supertest(app.getHttpServer()).get("/v1/launcher/health").expect(200);

    expect(second.body).toEqual(first.body);
    expect(second.headers["set-cookie"]).toBeUndefined();
  });
});
