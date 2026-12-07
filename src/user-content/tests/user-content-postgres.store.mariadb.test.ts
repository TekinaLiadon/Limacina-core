import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterAll, describe, expect, it } from "bun:test";
import { UserContentPostgresStore } from "../user_content_store";
import { installFakeSqlClient, resetSqlClient } from "../../utils/tests/sql-fake";

const fake = installFakeSqlClient("mariadb");
afterAll(resetSqlClient);

const store = new UserContentPostgresStore();

describe("UserContentPostgresStore — форма updateActiveSkin на mariadb", () => {
  it("guarded deactivate и activate без RETURNING, повторные плейсхолдеры разворачиваются", async () => {
    fake.onSql(({ sql }) => {
      if (sql.includes("SELECT id FROM user_skins")) return [{ id: 42 }];
      return [];
    });

    expect(await store.updateActiveSkin("uuid-1", 42)).toBeFalse();

    const [, lock, deactivate, activate] = fake.sqlCalls.slice(-4);
    expect(lock?.sql).toBe("SELECT uuid FROM users WHERE uuid = ? FOR UPDATE");
    expect(deactivate?.sql).toBe(
      "UPDATE user_skins SET active = ? WHERE user_uuid = ? AND EXISTS (SELECT 1 FROM user_skins WHERE id = ? AND user_uuid = ?)",
    );
    expect(deactivate?.values).toEqual([false, "uuid-1", 42, "uuid-1"]);
    expect(activate?.sql).toBe("UPDATE user_skins SET active = ? WHERE id = ? AND user_uuid = ?");
    expect(activate?.values).toEqual([true, 42, "uuid-1"]);
  });
});
