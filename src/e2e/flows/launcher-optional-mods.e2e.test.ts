/**
 * Сценарий: владелец публикует два необязательных мода через панель → панельный список
 * показывает имя и размер → публичный optional-mods отдаёт оба с верными SHA-1 → download
 * отдаёт байты 1-в-1 → в files/list и files/mods их нет → замена имени обновляет хеш →
 * удаление даёт пустой список и 404 на download → админ (не owner) ловит 403.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { api, bootFlowApp, flowTestsEnabled, type FlowApp } from "../../utils/tests/flow-postgres";

const OWNER = { username: "flo-owner", password: "owner-pass-1" };
const ADMIN = { username: "flo_admin", password: "admin-pass-1" };
const OPTIONAL_ROOT = join("public", "launcher", "optional-mods");
const ALPHA_NAME = "optional-flow-alpha.jar";
const BETA_NAME = "optional-flow-beta.jar";
const ALPHA_CONTENT = "optional-flow-alpha-content";
const ALPHA_REPLACED = "optional-flow-alpha-replaced-content";
const BETA_CONTENT = "optional-flow-beta-content";

const describeFlow = describe.skipIf(!flowTestsEnabled());

let flow: FlowApp;

interface PanelMod {
  name: string;
  size: number;
}

function sha1(content: string): string {
  return new Bun.CryptoHasher("sha1").update(content).digest("hex");
}

async function postForm(path: string, form: FormData, token: string): Promise<Response> {
  return fetch(`${flow.baseUrl}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  });
}

function modForm(files: [string, string][]): FormData {
  const form = new FormData();
  for (const [name, content] of files) {
    form.append("file", new Blob([content]), name);
  }
  return form;
}

async function publicOptionalMods(): Promise<{ body: Record<string, string>; total: number }> {
  const response = await api(flow.baseUrl).get("/v1/launcher/files/optional-mods");
  expect(response.status).toBe(200);
  const total = Number(response.headers.get("x-total-count"));
  return { body: (await response.json()) as Record<string, string>, total };
}

async function waitForOptionalKey(name: string, present: boolean): Promise<void> {
  const key = `optional-mods/${name}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    const { body } = await publicOptionalMods();
    if (present === key in body) return;
    await Bun.sleep(100);
  }
  throw new Error(`optional-mods/${name} не появился в индексе (present=${present})`);
}

async function waitForOptionalHash(name: string, hash: string): Promise<void> {
  const key = `optional-mods/${name}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    const { body } = await publicOptionalMods();
    if (body[key] === hash) return;
    await Bun.sleep(100);
  }
  throw new Error(`optional-mods/${name} не обновил хеш до ${hash}`);
}

describeFlow("Флоу: необязательные моды лаунчера", () => {
  beforeAll(async (): Promise<void> => {
    flow = await bootFlowApp({
      owner: OWNER,
      moveAside: [OPTIONAL_ROOT],
    });
  });

  afterAll(async (): Promise<void> => {
    rmSync(OPTIONAL_ROOT, { recursive: true, force: true });
    await flow?.cleanup();
  });

  it("владелец публикует необязательные моды, лаунчер получает их отдельным списком", async (): Promise<void> => {
    const ownerToken = flow.owner!.tokens.access_token;

    const upload = await postForm(
      "/v1/panel/launcher/optional-mods",
      modForm([
        [ALPHA_NAME, ALPHA_CONTENT],
        [BETA_NAME, BETA_CONTENT],
      ]),
      ownerToken,
    );
    expect(upload.status).toBe(201);
    expect(await upload.json()).toEqual({ uploaded: [ALPHA_NAME, BETA_NAME] });

    const panelList = await api(flow.baseUrl).get("/v1/panel/launcher/optional-mods", ownerToken);
    expect(panelList.status).toBe(200);
    const panelMods = ((await panelList.json()) as { mods: PanelMod[] }).mods;
    expect(panelMods).toContainEqual({ name: ALPHA_NAME, size: ALPHA_CONTENT.length });
    expect(panelMods).toContainEqual({ name: BETA_NAME, size: BETA_CONTENT.length });

    await waitForOptionalKey(ALPHA_NAME, true);
    await waitForOptionalKey(BETA_NAME, true);
    const publicList = await publicOptionalMods();
    expect(publicList.body[`optional-mods/${ALPHA_NAME}`]).toBe(sha1(ALPHA_CONTENT));
    expect(publicList.body[`optional-mods/${BETA_NAME}`]).toBe(sha1(BETA_CONTENT));

    const commonList = await api(flow.baseUrl).get("/v1/launcher/files/list");
    expect(commonList.status).toBe(200);
    const commonBody = (await commonList.json()) as Record<string, string>;
    expect(Object.keys(commonBody).filter((key) => key.startsWith("optional-mods/"))).toEqual([]);

    const modsList = await api(flow.baseUrl).get("/v1/launcher/files/mods");
    expect(modsList.status).toBe(200);
    const modsBody = (await modsList.json()) as Record<string, string>;
    expect(Object.keys(modsBody).filter((key) => key.startsWith("optional-mods/"))).toEqual([]);

    const downloaded = await api(flow.baseUrl).post("/v1/launcher/files/download", {
      url: `optional-mods/${ALPHA_NAME}`,
    });
    expect(downloaded.status).toBe(200);
    expect(await downloaded.text()).toBe(ALPHA_CONTENT);
  });

  it("замена мода с тем же именем обновляет хеш и размер", async (): Promise<void> => {
    const ownerToken = flow.owner!.tokens.access_token;

    const replace = await postForm(
      "/v1/panel/launcher/optional-mods",
      modForm([[ALPHA_NAME, ALPHA_REPLACED]]),
      ownerToken,
    );
    expect(replace.status).toBe(201);

    await waitForOptionalHash(ALPHA_NAME, sha1(ALPHA_REPLACED));

    const panelList = await api(flow.baseUrl).get("/v1/panel/launcher/optional-mods", ownerToken);
    const panelMods = ((await panelList.json()) as { mods: PanelMod[] }).mods;
    expect(panelMods).toContainEqual({ name: ALPHA_NAME, size: ALPHA_REPLACED.length });
  });

  it("удаление модов оставляет пустой список и 404 на скачивание", async (): Promise<void> => {
    const ownerToken = flow.owner!.tokens.access_token;

    const removed = await api(flow.baseUrl).del(
      `/v1/panel/launcher/optional-mods/${ALPHA_NAME}`,
      ownerToken,
    );
    expect(removed.status).toBe(200);

    const downloadGone = await api(flow.baseUrl).post("/v1/launcher/files/download", {
      url: `optional-mods/${ALPHA_NAME}`,
    });
    expect(downloadGone.status).toBe(404);

    const removedBeta = await api(flow.baseUrl).del(
      `/v1/panel/launcher/optional-mods/${BETA_NAME}`,
      ownerToken,
    );
    expect(removedBeta.status).toBe(200);

    await waitForOptionalKey(BETA_NAME, false);
    const publicList = await publicOptionalMods();
    expect(publicList.total).toBe(0);
    expect(Object.keys(publicList.body)).toEqual([]);
  });

  it("админ (не owner) не управляет необязательными модами", async (): Promise<void> => {
    const registration = await api(flow.baseUrl).post("/v1/common/auth/registration", {
      username: ADMIN.username,
      password: ADMIN.password,
    });
    expect(registration.status).toBe(201);

    const approved = await api(flow.baseUrl).patch(
      "/v1/panel/users/approve",
      { username: ADMIN.username, approved: true },
      flow.owner!.tokens.access_token,
    );
    expect(approved.status).toBe(200);

    const promoted = await api(flow.baseUrl).patch(
      "/v1/panel/users/role",
      { username: ADMIN.username, role: "admin" },
      flow.owner!.tokens.access_token,
    );
    expect(promoted.status).toBe(200);

    const login = await api(flow.baseUrl).post("/v1/common/auth/login", {
      username: ADMIN.username,
      password: ADMIN.password,
    });
    expect(login.status).toBe(201);
    const admin = (await login.json()) as { tokens: { access_token: string } };

    const list = await api(flow.baseUrl).get(
      "/v1/panel/launcher/optional-mods",
      admin.tokens.access_token,
    );
    expect(list.status).toBe(403);

    const upload = await postForm(
      "/v1/panel/launcher/optional-mods",
      modForm([["optional-flow-denied.jar", "denied"]]),
      admin.tokens.access_token,
    );
    expect(upload.status).toBe(403);

    const removed = await api(flow.baseUrl).del(
      "/v1/panel/launcher/optional-mods/optional-flow-denied.jar",
      admin.tokens.access_token,
    );
    expect(removed.status).toBe(403);
  });
});
