import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterAll, describe, expect, it } from "bun:test";
import {
  UserContentMapStore,
  UserContentPostgresStore,
  isUserContentLimitExceededError,
} from "../user_content_store";
import { installFakeSqlClient, resetSqlClient } from "../../utils/tests/sql-fake";

const fake = installFakeSqlClient();
afterAll(resetSqlClient);

const postgresStore = new UserContentPostgresStore();

function modelRow(overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    id: 1,
    user_uuid: "fmt-uuid-1",
    file_path: "http://localhost:3005/models/model.bin",
    ...overrides,
  };
}

function lastCalls(count: number) {
  return fake.sqlCalls.slice(fake.sqlCalls.length - count);
}

describe("UserContentMapStore — формат моделей", (): void => {
  const store = new UserContentMapStore();

  it("save сохраняет формат bbmodel у записи модели", async () => {
    const item = await store.save(
      "fmt-map-0001",
      "http://localhost:3005/models/bbmodel/m-1.bin",
      "model",
      undefined,
      "bbmodel",
    );

    expect(item.format).toBe("bbmodel");
    const stored = await store.findById(item.id, "model");
    expect(stored?.format).toBe("bbmodel");
  });

  it("saveWithinLimit сохраняет формат bbmodel у записи модели", async () => {
    const item = await store.saveWithinLimit(
      "fmt-map-0002",
      "http://localhost:3005/models/bbmodel/m-2.bin",
      "model",
      3,
      undefined,
      "bbmodel",
    );

    expect(item.format).toBe("bbmodel");
    expect(await store.countByFilePath(item.filePath, "model")).toBe(1);
  });

  it("save без формата читается как cpm (старые записи не ломаются)", async () => {
    const item = await store.save(
      "fmt-map-0003",
      "http://localhost:3005/models/legacy-1.bin",
      "model",
    );

    expect(item.format).toBe("cpm");
  });

  it("findByUserUuid отдаёт формат каждой записи модели", async () => {
    const cpm = await store.save(
      "fmt-map-0004",
      "http://localhost:3005/models/cpm/c-1.bin",
      "model",
      undefined,
      "cpm",
    );
    const bb = await store.save(
      "fmt-map-0004",
      "http://localhost:3005/models/bbmodel/b-1.bin",
      "model",
      undefined,
      "bbmodel",
    );

    const items = await store.findByUserUuid("fmt-map-0004", "model");
    const formatsById = new Map(items.map((item) => [item.id, item.format]));
    expect(formatsById.get(cpm.id)).toBe("cpm");
    expect(formatsById.get(bb.id)).toBe("bbmodel");
  });

  it("скин не несёт формат", async () => {
    const item = await store.save(
      "fmt-map-0005",
      "http://localhost:3005/textures/s-1.png",
      "skin",
      "slim",
    );

    expect(item.skinModel).toBe("slim");
    expect(item.format).toBeUndefined();
  });
});

describe("UserContentPostgresStore — формат моделей (мок SQL-клиента)", (): void => {
  it("findByUserUuid модели выбирает колонку format и мапит её в запись", async () => {
    fake.onSql(() => [modelRow({ id: 11, format: "bbmodel" })]);

    const items = await postgresStore.findByUserUuid("fmt-uuid-1", "model");

    expect(items[0]).toEqual({
      id: 11,
      userUuid: "fmt-uuid-1",
      filePath: "http://localhost:3005/models/model.bin",
      format: "bbmodel",
      createdAt: null,
    });
    const [call] = lastCalls(1);
    expect(call?.sql).toContain("format");
  });

  it("строка модели без значения формата читается как cpm", async () => {
    fake.onSql(() => [modelRow({ id: 12, format: undefined })]);

    const items = await postgresStore.findByUserUuid("fmt-uuid-1", "model");

    expect(items[0]?.format).toBe("cpm");
  });

  it("save модели вставляет формат bbmodel", async () => {
    fake.onSql(() => [modelRow({ id: 13, format: "bbmodel" })]);

    const item = await postgresStore.save(
      "fmt-uuid-1",
      "http://localhost:3005/models/bbmodel/m-3.bin",
      "model",
      undefined,
      "bbmodel",
    );

    expect(item.format).toBe("bbmodel");
    const [call] = lastCalls(1);
    expect(call?.sql).toContain("INSERT INTO user_models");
    expect(call?.sql).toContain("format");
    expect(call?.values).toContain("bbmodel");
  });

  it("save модели без формата вставляет cpm", async () => {
    fake.onSql(() => [modelRow({ id: 14, format: "cpm" })]);

    await postgresStore.save("fmt-uuid-1", "http://localhost:3005/models/cpm/m-4.bin", "model");

    const [call] = lastCalls(1);
    expect(call?.values).toContain("cpm");
  });

  it("save плаща не трогает колонку формата", async () => {
    fake.onSql(() => [modelRow({ id: 15 })]);

    await postgresStore.save("fmt-uuid-1", "http://localhost:3005/capes/c-1.png", "cape");

    const [call] = lastCalls(1);
    expect(call?.sql).toContain("INSERT INTO user_capes");
    expect(call?.sql).not.toContain("format");
  });

  it("saveWithinLimit модели возвращает колонку format и передаёт значение формата", async () => {
    fake.onSql(({ sql }) =>
      sql.includes("INSERT INTO") ? [modelRow({ id: 16, format: "bbmodel" })] : [],
    );

    const item = await postgresStore.saveWithinLimit(
      "fmt-uuid-1",
      "http://localhost:3005/models/bbmodel/m-5.bin",
      "model",
      3,
      undefined,
      "bbmodel",
    );

    expect(item.format).toBe("bbmodel");
    const [lock, insert] = lastCalls(2);
    expect(lock?.sql).toContain("FOR UPDATE");
    expect(insert?.sql).toContain("INSERT INTO user_models");
    expect(insert?.sql).toContain("format");
    expect(insert?.values).toContain("bbmodel");
  });

  it("saveWithinLimit превышение общего слота не зависит от формата", async () => {
    fake.onSql(() => []);

    let caught: unknown;
    try {
      await postgresStore.saveWithinLimit(
        "fmt-uuid-1",
        "http://localhost:3005/models/bbmodel/m-6.bin",
        "model",
        0,
        undefined,
        "bbmodel",
      );
    } catch (error) {
      caught = error;
    }

    expect(isUserContentLimitExceededError(caught)).toBeTrue();
  });
});
