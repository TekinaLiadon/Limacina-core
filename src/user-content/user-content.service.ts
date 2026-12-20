import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import {
  UserContentStoreToken,
  isUserContentLimitExceededError,
  type ContentType,
  type IUserContentStore,
  type UserContentItem,
} from "./user_content_store";
import type { UserContentUploadResponseDto } from "./dto/dto";
import { AppConfigToken } from "../config/app-config.provider";
import type { AppConfigType } from "../config/global-config";
import { YggdrasilStoreToken, type IYggdrasilStore } from "../yggdrasil/service/yggdrasil_store";
import { sanitizeFilePrefix } from "../utils/file-prefix";
import { PngStructureError, sanitizePng } from "../utils/png";
import {
  TEXTURE_DIRECTORIES,
  buildContentLocation,
  releaseContentFile,
} from "../utils/content-files";
import {
  MAX_TEXTURE_BYTES,
  DEFAULT_SKIN_PATH,
  type SkinModel,
  type TextureFileIssue,
  type TextureKind,
  buildDefaultSkinUrl,
  storedTextureSizeIssue,
  textureFileIssue,
} from "../utils/texture";
import { lastById } from "../utils/collection";
import {
  MODEL_FORMAT_LIMITS,
  isModelFormatInvalidError,
  modelFormatDirectory,
  resolveModelFormat,
  type ModelFormat,
} from "../utils/model-formats";
import { withPathLock } from "../utils/path-lock";

const CONTENT_DIRECTORIES: readonly string[] = [...TEXTURE_DIRECTORIES, "models"];

interface ProfileTextureSnapshot {
  skinUrl: string | null;
  skinModel: string | null;
  capeUrl: string | null;
}

const hasBinaryBytes = (file: Uint8Array): boolean =>
  file.some((byte) => byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d);

@Injectable()
export class UserContentService {
  private readonly logger = new Logger(UserContentService.name);
  private readonly defaultSkinUrl: string;

  constructor(
    @Inject(UserContentStoreToken) private readonly store: IUserContentStore,
    @Inject(AppConfigToken) private readonly config: AppConfigType,
    @Optional() @Inject(YggdrasilStoreToken) private readonly profileStore?: IYggdrasilStore,
  ) {
    this.defaultSkinUrl = buildDefaultSkinUrl(config.BASE_URL);
  }

  async uploadSkin(
    userUuid: string,
    username: string,
    file: Uint8Array,
    skinModel?: SkinModel,
  ): Promise<UserContentUploadResponseDto> {
    return this.upload({
      userUuid,
      username,
      file,
      type: "skin",
      maxPerUser: this.config.MAX_SKINS_PER_USER,
      extension: "png",
      directory: "textures",
      skinModel,
    });
  }

  async uploadCape(
    userUuid: string,
    username: string,
    file: Uint8Array,
  ): Promise<UserContentUploadResponseDto> {
    return this.upload({
      userUuid,
      username,
      file,
      type: "cape",
      maxPerUser: this.config.MAX_CAPES_PER_USER,
      extension: "png",
      directory: "capes",
    });
  }

  async uploadModel(
    userUuid: string,
    username: string,
    file: Uint8Array,
    format?: string,
  ): Promise<UserContentUploadResponseDto> {
    const modelFormat = this.resolveUploadFormat(format);
    return this.upload({
      userUuid,
      username,
      file,
      type: "model",
      maxPerUser: this.config.MAX_MODELS_PER_USER,
      extension: "txt",
      directory: modelFormatDirectory(modelFormat),
      modelFormat,
    });
  }

  private resolveUploadFormat(format?: string): ModelFormat {
    try {
      return resolveModelFormat(format);
    } catch (error) {
      if (!isModelFormatInvalidError(error)) throw error;
      throw new BadRequestException(error.message);
    }
  }

  private async upload(params: {
    userUuid: string;
    username: string;
    file: Uint8Array;
    type: ContentType;
    maxPerUser: number;
    extension: string;
    directory: string;
    skinModel?: SkinModel | undefined;
    modelFormat?: ModelFormat | undefined;
  }): Promise<UserContentUploadResponseDto> {
    const { userUuid, username, file, type, maxPerUser, extension, directory } = params;
    if (type === "model") {
      this.validateModelFile(file, MODEL_FORMAT_LIMITS[params.modelFormat ?? "cpm"]);
    } else {
      this.validatePngFile(file, type);
    }

    const stored = type === "model" ? file : this.sanitizePngFile(file, type);
    const prefix = sanitizeFilePrefix(username, userUuid);
    const location = buildContentLocation(
      this.config.BASE_URL,
      directory,
      prefix,
      stored,
      extension,
    );

    return withPathLock(location.url, async () => {
      let item: Awaited<ReturnType<IUserContentStore["saveWithinLimit"]>>;
      try {
        item = await this.store.saveWithinLimit(
          userUuid,
          location.url,
          type,
          maxPerUser,
          params.skinModel,
          params.modelFormat,
        );
      } catch (error) {
        if (!isUserContentLimitExceededError(error)) throw error;
        this.logger.warn({ userUuid, type, maxPerUser }, "Upload limit reached");
        throw new BadRequestException(
          `Достигнут лимит загрузки ${this.contentTypeName(type)}: ${maxPerUser}`,
        );
      }

      try {
        await Bun.write(location.path, new Uint8Array(stored));
      } catch (error) {
        await this.rollbackUpload(item.id, type, location.url);
        throw error;
      }

      if (type === "cape") {
        try {
          await this.syncProfileTexture(userUuid, { capeUrl: location.url });
        } catch (error) {
          await this.rollbackUpload(item.id, type, location.url);
          throw error;
        }
      }

      this.logger.debug({ userUuid, type, id: item.id }, "Uploaded");
      if (type === "model") {
        return { id: item.id, url: location.url, format: item.format ?? "cpm" };
      }
      return { id: item.id, url: location.url };
    });
  }

  private async rollbackUpload(id: number, type: ContentType, url: string): Promise<void> {
    try {
      const removed = await this.store.deleteByIdAndCountRemaining(id, type);
      if (!removed) return;
      const profileRefs = this.profileStore
        ? await this.profileStore.countProfilesByTextureUrl(url)
        : 0;
      await releaseContentFile({
        logger: this.logger,
        baseUrl: this.config.BASE_URL,
        url,
        directories: CONTENT_DIRECTORIES,
        referenceCount: removed.remainingCount + profileRefs,
      });
    } catch (error) {
      this.logger.error({ err: error, id, type, url }, "Не удалось откатить загрузку");
    }
  }

  async setActiveSkin(ownerUuid: string, skinId: number): Promise<void> {
    const item = await this.store.findById(skinId, "skin");
    if (!item) throw new NotFoundException("Скин не найден");

    if (item.userUuid !== ownerUuid) {
      this.logger.warn({ ownerUuid, skinId, actualOwner: item.userUuid }, "Ownership mismatch");
      throw new ForbiddenException("Нет прав на смену активного скина");
    }

    if (this.isDefaultSkin("skin", item.filePath)) {
      throw new BadRequestException("Нельзя выбрать дефолтный скин как активный");
    }

    await withPathLock(`active-skin:${ownerUuid}`, async () => {
      const previousActiveId = await this.findActiveSkinId(ownerUuid);

      const activated = await this.store.updateActiveSkin(ownerUuid, skinId);
      if (!activated) throw new NotFoundException("Скин не найден");
      try {
        await this.syncProfileTexture(ownerUuid, {
          skinUrl: item.filePath,
          skinModel: item.skinModel ?? null,
        });
      } catch (error) {
        await this.restoreActiveSkin(ownerUuid, skinId, previousActiveId);
        throw error;
      }
    });

    this.logger.debug({ ownerUuid, skinId }, "Active skin changed");
  }

  private async findActiveSkinId(ownerUuid: string): Promise<number | undefined> {
    return (await this.store.findByUserUuid(ownerUuid, "skin")).find((skin) => skin.active)?.id;
  }

  private async restoreActiveSkin(
    ownerUuid: string,
    expectedActiveId: number,
    previousActiveId: number | undefined,
  ): Promise<void> {
    try {
      if ((await this.findActiveSkinId(ownerUuid)) !== expectedActiveId) return;

      if (previousActiveId === undefined) {
        await this.store.deactivateAllSkins(ownerUuid);
        return;
      }
      const restored = await this.store.updateActiveSkin(ownerUuid, previousActiveId);
      if (!restored) {
        this.logger.error(
          { ownerUuid, previousActiveId },
          "Предыдущий активный скин не найден при откате",
        );
      }
    } catch (error) {
      this.logger.error(
        { err: error, ownerUuid, previousActiveId },
        "Не удалось откатить активный скин после сбоя синхронизации профиля",
      );
    }
  }

  private async syncProfileAfterDelete(
    userUuid: string,
    type: ContentType,
    deletedWasActive: boolean,
  ): Promise<void> {
    if (type === "skin") {
      if (!deletedWasActive) return;

      const remaining = await this.store.findByUserUuid(userUuid, "skin");
      const latest = lastById(remaining);
      if (latest) {
        const activated = await this.store.updateActiveSkin(userUuid, latest.id);
        if (!activated) {
          this.logger.warn(
            { userUuid, skinId: latest.id },
            "Скин удалён конкурентно — синк пропущен",
          );
          return;
        }
        await this.syncProfileTexture(userUuid, {
          skinUrl: latest.filePath,
          skinModel: latest.skinModel ?? null,
        });
        return;
      }
      await this.syncProfileTexture(userUuid, { skinUrl: null, skinModel: null });
    }

    if (type === "cape") {
      const remaining = await this.store.findByUserUuid(userUuid, "cape");
      const latest = lastById(remaining);
      if (latest) {
        await this.syncProfileTexture(userUuid, { capeUrl: latest.filePath });
        return;
      }
      await this.syncProfileTexture(userUuid, { capeUrl: null });
    }
  }

  private async syncProfileTexture(
    userUuid: string,
    textures: { skinUrl?: string | null; skinModel?: string | null; capeUrl?: string | null },
  ): Promise<void> {
    if (!this.profileStore) return;

    const profile = await this.profileStore.findProfileByUuid(userUuid);
    if (!profile) return;

    await this.profileStore.updateProfileTexture(userUuid, textures);
    this.logger.debug({ userUuid }, "Profile texture synced");
  }

  private contentTypeName(type: ContentType): string {
    if (type === "skin") return "скинов";
    if (type === "cape") return "плащей";
    return "моделей";
  }

  private contentNotFoundMessage(type: ContentType): string {
    if (type === "skin") return "Скин не найден";
    if (type === "cape") return "Плащ не найден";
    return "Модель не найдена";
  }

  private isDefaultSkin(type: ContentType, filePath: string): boolean {
    if (type !== "skin") return false;
    return filePath === this.defaultSkinUrl || filePath === DEFAULT_SKIN_PATH;
  }

  private validatePngFile(file: Uint8Array, type: TextureKind): void {
    const contentName = this.contentTypeName(type);
    if (file.length === 0) {
      throw new BadRequestException(`Файл ${contentName} пустой`);
    }

    const issue = textureFileIssue(file, type);
    if (!issue) return;
    throw this.textureIssueException(issue, type);
  }

  private textureIssueException(issue: TextureFileIssue, type: TextureKind): BadRequestException {
    const contentName = this.contentTypeName(type);
    if (issue.kind === "size") {
      return new BadRequestException(
        `Файл ${contentName} слишком большой: ${issue.bytes} байт (максимум ${issue.maxBytes})`,
      );
    }
    if (issue.kind === "dimensions") {
      return new BadRequestException(`Недопустимый размер файла ${contentName}: ${issue.message}`);
    }
    return new BadRequestException(`Невалидный файл ${contentName}: ${issue.message}`);
  }

  private sanitizePngFile(file: Uint8Array, type: TextureKind): Uint8Array {
    const stored = this.resavePng(file, type);
    const issue = storedTextureSizeIssue(stored);
    if (!issue) return stored;
    this.logger.warn(
      { type, bytes: stored.length, maxBytes: MAX_TEXTURE_BYTES },
      "Пересобранный PNG превысил лимит размера",
    );
    throw this.textureIssueException(issue, type);
  }

  private resavePng(file: Uint8Array, type: TextureKind): Uint8Array {
    try {
      return sanitizePng(file);
    } catch (error) {
      if (!(error instanceof PngStructureError)) throw error;
      this.logger.warn({ type, reason: error.message }, "PNG resave failed");
      throw new BadRequestException(
        `Невалидный файл ${this.contentTypeName(type)}: ${error.message}`,
      );
    }
  }

  private validateModelFile(file: Uint8Array, maxBytes: number): void {
    if (file.length === 0) {
      throw new BadRequestException("Файл модели пустой");
    }
    if (file.length > maxBytes) {
      throw new BadRequestException(
        `Файл модели слишком большой: ${file.length} байт (максимум ${maxBytes})`,
      );
    }

    try {
      new TextDecoder("utf-8", { fatal: true }).decode(file);
    } catch {
      throw new BadRequestException("Файл модели должен быть текстом в кодировке UTF-8");
    }

    if (hasBinaryBytes(file)) {
      throw new BadRequestException("Файл модели содержит недопустимые символы");
    }
  }

  async listSkins(
    userUuid: string,
  ): Promise<
    Array<{
      id: number | null;
      url: string;
      model?: string | null;
      active: boolean;
      createdAt?: string | null;
    }>
  > {
    const items = await this.store.findByUserUuid(userUuid, "skin");
    if (items.length === 0)
      return [{ id: null, url: this.defaultSkinUrl, model: null, active: true, createdAt: null }];

    return items.map((item) => ({
      id: item.id,
      url: item.filePath,
      model: item.skinModel ?? null,
      active: item.active === true,
      createdAt: item.createdAt ?? null,
    }));
  }

  async listCapes(
    userUuid: string,
  ): Promise<Array<{ id: number; url: string; createdAt?: string | null }>> {
    const items = await this.store.findByUserUuid(userUuid, "cape");
    return items.map((item) => ({
      id: item.id,
      url: item.filePath,
      createdAt: item.createdAt ?? null,
    }));
  }

  async listModels(
    userUuid: string,
    format?: ModelFormat,
  ): Promise<Array<{ id: number; url: string; format: ModelFormat; createdAt?: string | null }>> {
    const items = await this.store.findByUserUuid(userUuid, "model");
    return items
      .filter((item) => format === undefined || item.format === format)
      .map((item) => ({
        id: item.id,
        url: item.filePath,
        format: item.format ?? "cpm",
        createdAt: item.createdAt ?? null,
      }));
  }

  async delete(ownerUuid: string, id: number, type: ContentType): Promise<void> {
    const item = await this.store.findById(id, type);
    if (!item) {
      throw new NotFoundException(this.contentNotFoundMessage(type));
    }

    if (item.userUuid !== ownerUuid) {
      this.logger.warn({ ownerUuid, id, type, actualOwner: item.userUuid }, "Ownership mismatch");
      throw new ForbiddenException("Нет прав на удаление");
    }

    if (this.isDefaultSkin(type, item.filePath)) {
      this.logger.warn({ ownerUuid, id }, "Попытка удаления дефолтного скина");
      throw new BadRequestException("Нельзя удалить дефолтный скин");
    }

    return withPathLock(item.filePath, async () => {
      if (type !== "skin") {
        await this.deleteContentAndReleaseFile(ownerUuid, id, type);
        return;
      }
      await withPathLock(`active-skin:${ownerUuid}`, () =>
        this.deleteContentAndReleaseFile(ownerUuid, id, type),
      );
    });
  }

  private async deleteContentAndReleaseFile(
    ownerUuid: string,
    id: number,
    type: ContentType,
  ): Promise<void> {
    const profileSnapshot = await this.captureProfileSnapshot(ownerUuid);
    const removed = await this.store.deleteByIdAndCountRemaining(id, type);
    if (!removed) return;

    try {
      await this.syncProfileAfterDelete(ownerUuid, type, removed.item.active === true);

      const profileRefs = this.profileStore
        ? await this.profileStore.countProfilesByTextureUrl(removed.item.filePath)
        : 0;

      await releaseContentFile({
        logger: this.logger,
        baseUrl: this.config.BASE_URL,
        url: removed.item.filePath,
        directories: CONTENT_DIRECTORIES,
        referenceCount: removed.remainingCount + profileRefs,
      });
    } catch (error) {
      await this.rollbackDeletion(ownerUuid, type, removed.item, profileSnapshot);
      throw error;
    }

    this.logger.debug({ ownerUuid, type, id }, "Deleted");
  }

  private async captureProfileSnapshot(
    ownerUuid: string,
  ): Promise<ProfileTextureSnapshot | undefined> {
    if (!this.profileStore) return undefined;
    const profile = await this.profileStore.findProfileByUuid(ownerUuid);
    if (!profile) return undefined;
    return {
      skinUrl: profile.skinUrl ?? null,
      skinModel: profile.skinModel ?? null,
      capeUrl: profile.capeUrl ?? null,
    };
  }

  private async rollbackDeletion(
    ownerUuid: string,
    type: ContentType,
    item: UserContentItem,
    profileSnapshot: ProfileTextureSnapshot | undefined,
  ): Promise<void> {
    try {
      await this.store.restoreDeleted(item, type);
    } catch (error) {
      this.logger.error(
        { err: error, id: item.id, type },
        "Не удалось восстановить запись контента после сбоя удаления",
      );
    }

    if (!profileSnapshot || !this.profileStore) return;
    try {
      await this.profileStore.updateProfileTexture(ownerUuid, profileSnapshot);
    } catch (error) {
      this.logger.error(
        { err: error, ownerUuid, type },
        "Не удалось восстановить профиль после сбоя удаления контента",
      );
    }
  }
}
