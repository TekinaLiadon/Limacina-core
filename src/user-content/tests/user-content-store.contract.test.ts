import { setupTestEnv } from "../../utils/tests/test-env";

setupTestEnv();

import { afterAll, beforeAll, beforeEach, expect, it } from "bun:test";
import {
  UserContentMapStore,
  UserContentPostgresStore,
  isUserContentLimitExceededError,
  type IUserContentStore,
} from "../user_content_store";
import { generateUuid } from "../../utils/uuid";
import {
  cleanupTrackedUsers,
  createPostgresUser,
  ensurePostgresSchema,
} from "../../utils/tests/postgres-suite";
import { contractDescribeEach } from "../../utils/tests/driver-contract";

interface ContentDriverContext {
  store: IUserContentStore;
  makeUser: () => Promise<{ uuid: string }>;
}

const mapContext = (): ContentDriverContext => {
  const store = new UserContentMapStore();
  const makeUser = async (): Promise<{ uuid: string }> => ({ uuid: generateUuid() });
  return { store, makeUser };
};

const postgresContext = (): ContentDriverContext => {
  const store = new UserContentPostgresStore();
  const makeUser = async (): Promise<{ uuid: string }> => {
    const user = await createPostgresUser({ usernamePrefix: "pgcct" });
    return { uuid: user.uuid };
  };
  return { store, makeUser };
};

afterAll(cleanupTrackedUsers);

contractDescribeEach("контракт IUserContentStore", (driver) => {
  let ctx: ContentDriverContext;

  beforeEach(() => {
    ctx = driver.driver === "map" ? mapContext() : postgresContext();
  });

  if (driver.driver === "postgres") {
    beforeAll(ensurePostgresSchema);
  }

  it("save создаёт скин с моделью и неактивным флагом", async () => {
    const user = await ctx.makeUser();

    const skin = await ctx.store.save(user.uuid, "skins/ct-slim.png", "skin", "slim");

    expect(skin.id).toBeGreaterThan(0);
    expect(skin.userUuid).toBe(user.uuid);
    expect(skin.filePath).toBe("skins/ct-slim.png");
    expect(skin.skinModel).toBe("slim");
    expect(skin.active).toBe(false);

    const plain = await ctx.store.save(user.uuid, "skins/ct-plain.png", "skin");
    expect(plain.skinModel).toBeNull();
  });

  it("плащи держат флаг active, модели несут формат cpm (одинаково в обоих драйверах)", async () => {
    const user = await ctx.makeUser();
    const cape = await ctx.store.save(user.uuid, "capes/ct-flag.png", "cape");
    const model = await ctx.store.save(user.uuid, "models/ct-flag.txt", "model");

    expect(cape.active).toBe(false);
    expect(model.format).toBe("cpm");

    expect((await ctx.store.findById(cape.id, "cape"))?.active).toBe(false);
    expect((await ctx.store.findById(model.id, "model"))?.format).toBe("cpm");

    const capes = await ctx.store.findByUserUuid(user.uuid, "cape");
    const models = await ctx.store.findByUserUuid(user.uuid, "model");
    expect(capes.map((item) => item.active)).toEqual([false]);
    expect(models.map((item) => item.format)).toEqual(["cpm"]);
  });

  it("типы контента разделяются по таблицам", async () => {
    const user = await ctx.makeUser();
    const skin = await ctx.store.save(user.uuid, "skins/one.png", "skin");
    const cape = await ctx.store.save(user.uuid, "capes/one.png", "cape");
    const model = await ctx.store.save(user.uuid, "models/one.txt", "model");

    const skins = await ctx.store.findByUserUuid(user.uuid, "skin");
    const capes = await ctx.store.findByUserUuid(user.uuid, "cape");
    const models = await ctx.store.findByUserUuid(user.uuid, "model");

    expect(skins.map((item) => item.id)).toEqual([skin.id]);
    expect(capes.map((item) => item.id)).toEqual([cape.id]);
    expect(models.map((item) => item.id)).toEqual([model.id]);
  });

  it("findById находит запись своего типа, неизвестный id — undefined", async () => {
    const user = await ctx.makeUser();
    const skin = await ctx.store.save(user.uuid, "skins/find-me.png", "skin");
    const cape = await ctx.store.save(user.uuid, "capes/find-me.png", "cape");

    const skinRow = await ctx.store.findById(skin.id, "skin");
    expect(skinRow?.filePath).toBe("skins/find-me.png");
    expect(skinRow?.userUuid).toBe(user.uuid);
    expect((await ctx.store.findById(cape.id, "cape"))?.filePath).toBe("capes/find-me.png");

    expect(await ctx.store.findById(999_999_999, "skin")).toBeUndefined();
    expect(await ctx.store.findById(999_999_999, "cape")).toBeUndefined();
  });

  it("countByFilePath считает пути в своей таблице типов", async () => {
    const user = await ctx.makeUser();
    await ctx.store.save(user.uuid, "skins/count-a.png", "skin");
    await ctx.store.save(user.uuid, "skins/count-a.png", "skin");
    await ctx.store.save(user.uuid, "capes/count-a.png", "cape");

    expect(await ctx.store.countByFilePath("skins/count-a.png", "skin")).toBe(2);
    expect(await ctx.store.countByFilePath("capes/count-a.png", "cape")).toBe(1);
    expect(await ctx.store.countByFilePath("skins/missing.png", "skin")).toBe(0);
  });

  it("saveWithinLimit вставляет под лимитом и отклоняет сверх лимита", async () => {
    const user = await ctx.makeUser();

    await ctx.store.saveWithinLimit(user.uuid, "capes/lim-1.png", "cape", 2);
    const second = await ctx.store.saveWithinLimit(user.uuid, "capes/lim-2.png", "cape", 2);
    expect(second.id).toBeGreaterThan(0);
    expect((await ctx.store.findByUserUuid(user.uuid, "cape")).length).toBe(2);

    const exceed = await ctx.store.saveWithinLimit(user.uuid, "capes/lim-3.png", "cape", 2).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(isUserContentLimitExceededError(exceed)).toBe(true);
    expect((await ctx.store.findByUserUuid(user.uuid, "cape")).length).toBe(2);

    const skin = await ctx.store.saveWithinLimit(
      user.uuid,
      "skins/lim-skin.png",
      "skin",
      2,
      "slim",
    );
    expect(skin.skinModel).toBe("slim");
    expect(skin.active).toBe(false);
  });

  it("deleteByIdAndCountRemaining удаляет запись и считает оставшиеся ссылки на файл", async () => {
    const first = await ctx.makeUser();
    const second = await ctx.makeUser();
    const ownFirst = await ctx.store.save(first.uuid, "skins/shared-path.png", "skin");
    const ownSecond = await ctx.store.save(first.uuid, "skins/shared-path.png", "skin");
    const foreign = await ctx.store.save(second.uuid, "skins/shared-path.png", "skin");

    const removedShared = await ctx.store.deleteByIdAndCountRemaining(ownFirst.id, "skin");
    expect(removedShared?.item.id).toBe(ownFirst.id);
    expect(removedShared?.remainingCount).toBe(2);

    const removedSecond = await ctx.store.deleteByIdAndCountRemaining(ownSecond.id, "skin");
    expect(removedSecond?.remainingCount).toBe(1);

    const removedForeign = await ctx.store.deleteByIdAndCountRemaining(foreign.id, "skin");
    expect(removedForeign?.remainingCount).toBe(0);

    expect(await ctx.store.findById(ownFirst.id, "skin")).toBeUndefined();
    expect(await ctx.store.deleteByIdAndCountRemaining(ownFirst.id, "skin")).toBeUndefined();
  });

  it("restoreDeleted возвращает строку с прежним id и активностью, снимая active с остальных", async () => {
    const user = await ctx.makeUser();
    const first = await ctx.store.save(user.uuid, "skins/restore-first.png", "skin");
    const second = await ctx.store.save(user.uuid, "skins/restore-second.png", "skin");
    await ctx.store.updateActiveSkin(user.uuid, first.id);
    const removed = await ctx.store.deleteByIdAndCountRemaining(first.id, "skin");
    if (!removed) throw new Error("скин не удалён");
    await ctx.store.updateActiveSkin(user.uuid, second.id);

    await ctx.store.restoreDeleted(removed.item, "skin");

    const skins = await ctx.store.findByUserUuid(user.uuid, "skin");
    expect(skins.map((item) => item.id).toSorted()).toEqual([first.id, second.id].toSorted());
    expect(skins.filter((item) => item.active).map((item) => item.id)).toEqual([first.id]);
  });

  it("updateActiveSkin переключает активный скин и не трогает чужие", async () => {
    const first = await ctx.makeUser();
    const second = await ctx.makeUser();
    const firstSkin = await ctx.store.save(first.uuid, "skins/first.png", "skin");
    const secondSkin = await ctx.store.save(first.uuid, "skins/second.png", "skin");
    const foreignSkin = await ctx.store.save(second.uuid, "skins/foreign.png", "skin");

    const activated = await ctx.store.updateActiveSkin(first.uuid, secondSkin.id);
    expect(activated).toBe(true);

    const skins = await ctx.store.findByUserUuid(first.uuid, "skin");
    const activeById = new Map(skins.map((item) => [item.id, item.active]));
    expect(activeById.get(firstSkin.id)).toBe(false);
    expect(activeById.get(secondSkin.id)).toBe(true);

    const foreign = await ctx.store.findByUserUuid(second.uuid, "skin");
    expect(foreign.map((item) => item.active)).toEqual([false]);

    expect(foreignSkin.id).toBeGreaterThan(0);
  });

  it("updateActiveSkin с чужим id отвечает false и не меняет состояние", async () => {
    const first = await ctx.makeUser();
    const second = await ctx.makeUser();
    const ownSkin = await ctx.store.save(first.uuid, "skins/own.png", "skin");
    const foreignSkin = await ctx.store.save(second.uuid, "skins/foreign.png", "skin");

    expect(await ctx.store.updateActiveSkin(first.uuid, ownSkin.id)).toBe(true);
    expect(await ctx.store.updateActiveSkin(second.uuid, foreignSkin.id)).toBe(true);

    expect(await ctx.store.updateActiveSkin(first.uuid, foreignSkin.id)).toBe(false);

    expect((await ctx.store.findById(ownSkin.id, "skin"))?.active).toBe(true);
    expect((await ctx.store.findById(foreignSkin.id, "skin"))?.active).toBe(true);
  });

  it("updateActiveSkin с несуществующим id отвечает false и не меняет состояние", async () => {
    const first = await ctx.makeUser();
    const ownSkin = await ctx.store.save(first.uuid, "skins/own.png", "skin");

    expect(await ctx.store.updateActiveSkin(first.uuid, ownSkin.id)).toBe(true);
    expect(await ctx.store.updateActiveSkin(first.uuid, ownSkin.id + 10_000)).toBe(false);

    expect((await ctx.store.findById(ownSkin.id, "skin"))?.active).toBe(true);
  });

  it("deactivateAllSkins снимает активный флаг и не трогает чужие", async () => {
    const first = await ctx.makeUser();
    const second = await ctx.makeUser();
    const firstSkin = await ctx.store.save(first.uuid, "skins/first.png", "skin");
    const foreignSkin = await ctx.store.save(second.uuid, "skins/foreign.png", "skin");
    await ctx.store.updateActiveSkin(first.uuid, firstSkin.id);
    await ctx.store.updateActiveSkin(second.uuid, foreignSkin.id);

    await ctx.store.deactivateAllSkins(first.uuid);

    expect((await ctx.store.findById(firstSkin.id, "skin"))?.active).toBe(false);
    expect((await ctx.store.findById(foreignSkin.id, "skin"))?.active).toBe(true);
  });
});
