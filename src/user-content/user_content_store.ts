import { Injectable } from "@nestjs/common";
import {
  selectQuery,
  insertQuery,
  updateQuery,
  execute,
  executeInTransaction,
  executeInTransactionReturning,
  sqlDialect,
  toBoolean,
  TABLES,
  type BuiltQuery,
  type SqlValue,
} from "../utils/sql";
import { resolveModelFormat, type ModelFormat } from "../utils/model-formats";

export type ContentType = "skin" | "cape" | "model";

export interface UserContentItem {
  id: number;
  userUuid: string;
  filePath: string;
  skinModel?: string | null;
  format?: ModelFormat;
  active?: boolean;
  createdAt?: string | null;
}

export interface ContentDeletionResult {
  item: UserContentItem;
  remainingCount: number;
}

export interface UserContentLimitExceededError extends Error {
  readonly userContentLimitExceeded: true;
}

export const isUserContentLimitExceededError = (
  error: unknown,
): error is UserContentLimitExceededError =>
  error instanceof Error &&
  (error as UserContentLimitExceededError).userContentLimitExceeded === true;

export const UserContentStoreToken = Symbol("UserContentMapStore");

export interface IUserContentStore {
  countByFilePath(filePath: string, type: ContentType): Promise<number>;
  findByUserUuid(userUuid: string, type: ContentType): Promise<UserContentItem[]>;
  findById(id: number, type: ContentType): Promise<UserContentItem | undefined>;
  save(
    userUuid: string,
    filePath: string,
    type: ContentType,
    skinModel?: string | null,
    format?: ModelFormat,
  ): Promise<UserContentItem>;
  saveWithinLimit(
    userUuid: string,
    filePath: string,
    type: ContentType,
    maxPerUser: number,
    skinModel?: string | null,
    format?: ModelFormat,
  ): Promise<UserContentItem>;
  deleteByIdAndCountRemaining(
    id: number,
    type: ContentType,
  ): Promise<ContentDeletionResult | undefined>;
  restoreDeleted(item: UserContentItem, type: ContentType): Promise<void>;
  updateActiveSkin(userUuid: string, skinId: number): Promise<boolean>;
  deactivateAllSkins(userUuid: string): Promise<void>;
}

function getTable(type: ContentType): "user_skins" | "user_capes" | "user_models" {
  if (type === "skin") return TABLES.user_skins;
  if (type === "cape") return TABLES.user_capes;
  return TABLES.user_models;
}

function getSelectColumns(type: ContentType): string[] {
  if (type === "skin")
    return ["id", "user_uuid", "file_path", "skin_model", "active", "created_at"];
  if (type === "model") return ["id", "user_uuid", "file_path", "format", "created_at"];
  return ["id", "user_uuid", "file_path", "created_at"];
}

function getInsertColumns(type: ContentType): string[] {
  if (type === "skin") return ["user_uuid", "file_path", "skin_model", "active"];
  if (type === "model") return ["user_uuid", "file_path", "format"];
  return ["user_uuid", "file_path"];
}

function getInsertValues(
  type: ContentType,
  userUuid: string,
  filePath: string,
  skinModel?: string | null,
  format?: ModelFormat,
): SqlValue[] {
  if (type === "skin") return [userUuid, filePath, skinModel ?? null, false];
  if (type === "model") return [userUuid, filePath, format ?? "cpm"];
  return [userUuid, filePath];
}

interface ContentRow extends Record<string, unknown> {
  id: number;
  user_uuid: string;
  file_path: string;
  skin_model?: string | null;
  format?: string | null;
  active?: boolean;
  created_at?: string | Date | null;
}

function toCreatedAt(value: string | Date | null | undefined): string | null {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return null;
}

function rowToItem(row: ContentRow, type: ContentType): UserContentItem {
  const createdAt = toCreatedAt(row.created_at);
  if (type === "model") {
    return {
      id: row.id,
      userUuid: row.user_uuid,
      filePath: row.file_path,
      format: resolveModelFormat(row.format ?? undefined),
      createdAt,
    };
  }
  return {
    id: row.id,
    userUuid: row.user_uuid,
    filePath: row.file_path,
    skinModel: row.skin_model ?? null,
    active: toBoolean(row.active),
    createdAt,
  };
}

function createUserContentLimitExceededError(
  userUuid: string,
  type: ContentType,
  maxPerUser: number,
): UserContentLimitExceededError {
  const name = type === "skin" ? "skins" : type === "cape" ? "capes" : "models";
  const error = new Error(
    `UserContentLimitExceeded: ${userUuid} ${name} limit ${maxPerUser} reached`,
  );
  return Object.assign(error, { userContentLimitExceeded: true as const });
}

@Injectable()
export class UserContentPostgresStore implements IUserContentStore {
  async countByFilePath(filePath: string, type: ContentType): Promise<number> {
    const table = getTable(type);
    const q = selectQuery("COUNT(*) AS count")
      .from(table)
      .where("file_path = $1", filePath)
      .build();
    const { rows } = await execute<{ count: number }>(q.sql, q.values);
    return Number(rows[0]?.count ?? 0);
  }

  async findByUserUuid(userUuid: string, type: ContentType): Promise<UserContentItem[]> {
    const table = getTable(type);
    const columns = getSelectColumns(type);
    const q = selectQuery(...columns)
      .from(table)
      .where("user_uuid = $1", userUuid)
      .build();
    const { rows } = await execute<ContentRow>(q.sql, q.values);
    return rows.map((row) => rowToItem(row, type));
  }

  async findById(id: number, type: ContentType): Promise<UserContentItem | undefined> {
    const table = getTable(type);
    const columns = getSelectColumns(type);
    const q = selectQuery(...columns)
      .from(table)
      .where("id = $1", id)
      .build();
    const { rows } = await execute<ContentRow>(q.sql, q.values);
    return rows[0] ? rowToItem(rows[0], type) : undefined;
  }

  async save(
    userUuid: string,
    filePath: string,
    type: ContentType,
    skinModel?: string | null,
    format?: ModelFormat,
  ): Promise<UserContentItem> {
    const table = getTable(type);
    const q = insertQuery(...getInsertColumns(type))
      .from(table)
      .values(...getInsertValues(type, userUuid, filePath, skinModel, format))
      .returning(...getSelectColumns(type))
      .build();
    const { rows } = await execute<ContentRow>(q.sql, q.values);
    return rowToItem(rows[0]!, type);
  }

  async saveWithinLimit(
    userUuid: string,
    filePath: string,
    type: ContentType,
    maxPerUser: number,
    skinModel?: string | null,
    format?: ModelFormat,
  ): Promise<UserContentItem> {
    const table = getTable(type);
    const selectColumns = getSelectColumns(type);
    const returningColumns = selectColumns.join(", ");

    const lock = selectQuery("uuid")
      .from(TABLES.users)
      .where("uuid = $1", userUuid)
      .forUpdate()
      .build();

    const insertColumns = getInsertColumns(type).join(", ");
    const insertValues = getInsertValues(type, userUuid, filePath, skinModel, format);
    const insertPlaceholders = insertValues.map((_, i) => `$${i + 2}`).join(", ");
    const insertSql =
      `INSERT INTO ${table} (${insertColumns}) ` +
      `SELECT ${insertPlaceholders} ` +
      `WHERE (SELECT COUNT(*) FROM ${table} WHERE user_uuid = $1) < $${insertValues.length + 2}`;

    const statements: BuiltQuery[] =
      sqlDialect() === "mariadb"
        ? [
            lock,
            { sql: insertSql, values: [userUuid, ...insertValues, maxPerUser] },
            selectQuery(...selectColumns)
              .from(table)
              .where("user_uuid = $1 AND file_path = $2", userUuid, filePath)
              .orderBy("id", "desc")
              .limit(1)
              .build(),
          ]
        : [
            lock,
            {
              sql: `${insertSql} RETURNING ${returningColumns}`,
              values: [userUuid, ...insertValues, maxPerUser],
            },
          ];

    const transactionResults = await executeInTransactionReturning<ContentRow>(statements);
    const mariadb = sqlDialect() === "mariadb";
    const insertSucceeded = mariadb
      ? (transactionResults[1]?.count ?? 0) > 0
      : (transactionResults[1]?.rows ?? []).length > 0;
    const results = mariadb
      ? (transactionResults[2]?.rows ?? [])
      : (transactionResults[1]?.rows ?? []);
    const [row] = results;
    if (!insertSucceeded || !row) {
      throw createUserContentLimitExceededError(userUuid, type, maxPerUser);
    }
    return rowToItem(row, type);
  }

  async updateActiveSkin(userUuid: string, skinId: number): Promise<boolean> {
    const targetQuery = selectQuery("id")
      .from(TABLES.user_skins)
      .where("id = $1 AND user_uuid = $2", skinId, userUuid)
      .build();
    const target = await execute(targetQuery.sql, targetQuery.values);
    if (target.rows.length === 0) return false;

    const lock = selectQuery("uuid")
      .from(TABLES.users)
      .where("uuid = $1", userUuid)
      .forUpdate()
      .build();

    const deactivate = updateQuery()
      .from(TABLES.user_skins)
      .set("active", false)
      .where(
        "user_uuid = $1 AND EXISTS (SELECT 1 FROM user_skins WHERE id = $2 AND user_uuid = $1)",
        userUuid,
        skinId,
      )
      .build();

    const activate = updateQuery()
      .from(TABLES.user_skins)
      .set("active", true)
      .where("id = $1 AND user_uuid = $2", skinId, userUuid)
      .build();

    const results = await executeInTransactionReturning<ContentRow>([lock, deactivate, activate]);
    return (results[2]?.count ?? 0) > 0;
  }

  async deactivateAllSkins(userUuid: string): Promise<void> {
    const q = updateQuery()
      .from(TABLES.user_skins)
      .set("active", false)
      .where("user_uuid = $1", userUuid)
      .build();
    await execute(q.sql, q.values);
  }

  async deleteByIdAndCountRemaining(
    id: number,
    type: ContentType,
  ): Promise<ContentDeletionResult | undefined> {
    const table = getTable(type);
    const selectColumns = getSelectColumns(type);
    const existingQuery = selectQuery(...selectColumns)
      .from(table)
      .where("id = $1", id)
      .build();
    const existing = await execute<ContentRow>(existingQuery.sql, existingQuery.values);
    const [item] = existing.rows;
    if (!item) return undefined;

    const lock = selectQuery("uuid")
      .from(TABLES.users)
      .where("uuid = $1", item.user_uuid)
      .forUpdate()
      .build();

    const results = await executeInTransactionReturning<
      ContentRow & { same_path_total: number | string }
    >([
      lock,
      {
        sql: `DELETE FROM ${table} WHERE id = $1 RETURNING id`,
        values: [id],
      },
      {
        sql: `SELECT COUNT(*) AS same_path_total FROM ${table} WHERE file_path = $1`,
        values: [item.file_path],
      },
    ]);
    if ((results[1]?.count ?? 0) === 0) return undefined;

    const remainingCount = Number(results[2]?.rows[0]?.same_path_total ?? 0);
    return { item: rowToItem(item, type), remainingCount };
  }

  async restoreDeleted(item: UserContentItem, type: ContentType): Promise<void> {
    const table = getTable(type);
    const columns = ["id", ...getInsertColumns(type)];
    const values: SqlValue[] =
      type === "skin"
        ? [item.id, item.userUuid, item.filePath, item.skinModel ?? null, item.active === true]
        : type === "model"
          ? [item.id, item.userUuid, item.filePath, item.format ?? "cpm"]
          : [item.id, item.userUuid, item.filePath];
    const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
    const insert: BuiltQuery = {
      sql: `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${placeholders})`,
      values,
    };
    if (type !== "skin" || item.active !== true) {
      await execute(insert.sql, insert.values);
      return;
    }
    const deactivate = updateQuery()
      .from(TABLES.user_skins)
      .set("active", false)
      .where("user_uuid = $1", item.userUuid)
      .build();
    await executeInTransaction([deactivate, insert]);
  }
}

@Injectable()
export class UserContentMapStore implements IUserContentStore {
  private readonly skins = new Map<number, UserContentItem>();
  private readonly capes = new Map<number, UserContentItem>();
  private readonly models = new Map<number, UserContentItem>();
  private nextSkinId = 1;
  private nextCapeId = 1;
  private nextModelId = 1;

  private getStore(type: ContentType): Map<number, UserContentItem> {
    if (type === "skin") return this.skins;
    if (type === "cape") return this.capes;
    return this.models;
  }

  private getNextId(type: ContentType): number {
    if (type === "skin") return this.nextSkinId++;
    if (type === "cape") return this.nextCapeId++;
    return this.nextModelId++;
  }

  async countByFilePath(filePath: string, type: ContentType): Promise<number> {
    let count = 0;
    for (const item of this.getStore(type).values()) {
      if (item.filePath === filePath) count++;
    }
    return count;
  }

  async findByUserUuid(userUuid: string, type: ContentType): Promise<UserContentItem[]> {
    const result: UserContentItem[] = [];
    for (const item of this.getStore(type).values()) {
      if (item.userUuid === userUuid) result.push(item);
    }
    return result;
  }

  async findById(id: number, type: ContentType): Promise<UserContentItem | undefined> {
    return this.getStore(type).get(id);
  }

  async save(
    userUuid: string,
    filePath: string,
    type: ContentType,
    skinModel?: string | null,
    format?: ModelFormat,
  ): Promise<UserContentItem> {
    const id = this.getNextId(type);
    const createdAt = new Date().toISOString();
    const item: UserContentItem =
      type === "model"
        ? { id, userUuid, filePath, format: format ?? "cpm", createdAt }
        : { id, userUuid, filePath, skinModel: skinModel ?? null, active: false, createdAt };
    this.getStore(type).set(id, item);
    return item;
  }

  async saveWithinLimit(
    userUuid: string,
    filePath: string,
    type: ContentType,
    maxPerUser: number,
    skinModel?: string | null,
    format?: ModelFormat,
  ): Promise<UserContentItem> {
    const store = this.getStore(type);
    let count = 0;
    for (const item of store.values()) {
      if (item.userUuid === userUuid) count++;
    }
    if (count >= maxPerUser) {
      throw createUserContentLimitExceededError(userUuid, type, maxPerUser);
    }
    return this.save(userUuid, filePath, type, skinModel, format);
  }

  async deleteByIdAndCountRemaining(
    id: number,
    type: ContentType,
  ): Promise<ContentDeletionResult | undefined> {
    const store = this.getStore(type);
    const item = store.get(id);
    if (!item) return undefined;
    store.delete(id);

    let remainingCount = 0;
    for (const other of store.values()) {
      if (other.filePath === item.filePath) remainingCount++;
    }

    return { item, remainingCount };
  }

  async restoreDeleted(item: UserContentItem, type: ContentType): Promise<void> {
    const store = this.getStore(type);
    const restored: UserContentItem =
      type === "model"
        ? {
            id: item.id,
            userUuid: item.userUuid,
            filePath: item.filePath,
            format: item.format ?? "cpm",
            createdAt: item.createdAt ?? null,
          }
        : {
            id: item.id,
            userUuid: item.userUuid,
            filePath: item.filePath,
            skinModel: item.skinModel ?? null,
            active: item.active === true,
            createdAt: item.createdAt ?? null,
          };
    store.set(item.id, restored);
    if (type === "skin" && restored.active) {
      await this.updateActiveSkin(item.userUuid, item.id);
    }
  }

  async updateActiveSkin(userUuid: string, skinId: number): Promise<boolean> {
    const target = this.skins.get(skinId);
    if (!target || target.userUuid !== userUuid) return false;
    for (const item of this.skins.values()) {
      if (item.userUuid !== userUuid) continue;
      const updated: UserContentItem = { ...item, active: item.id === skinId };
      this.skins.set(item.id, updated);
    }
    return true;
  }

  async deactivateAllSkins(userUuid: string): Promise<void> {
    const { skins } = this;
    for (const item of skins.values()) {
      if (item.userUuid !== userUuid) continue;
      skins.set(item.id, { ...item, active: false });
    }
  }
}
