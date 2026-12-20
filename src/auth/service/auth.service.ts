import { Inject, Injectable, Logger, Optional, UnauthorizedException } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { timingSafeEqual } from "node:crypto";
import { AuthStoreToken, type IAuthStore, type RefreshEntry, type StoredUser } from "./auth_store";
import { createAuthUser } from "./create-auth-user";
import { AppConfigToken } from "../../config/app-config.provider";
import type { AppConfigType } from "../../config/global-config";
import type { AuthResponseDto, UserTokensDto } from "../dto/dto";
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS } from "../token.constants";
import { validatePasswordPolicy } from "../password-policy";
import { resolveLauncherInstallId } from "../install-id-policy";
import { generateUuid } from "../../utils/uuid";
import {
  YggdrasilTokenStoreToken,
  type IYggdrasilTokenStore,
} from "../../yggdrasil/service/yggdrasil_store";

const INVALID_CREDENTIALS_MESSAGE = "Неверное имя пользователя или пароль";
const APPROVAL_PENDING_MESSAGE = "Аккаунт ожидает одобрения администратором";

@Injectable()
export class AuthService {
  private dummyPasswordHash: Promise<string> | undefined;
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly jwtService: JwtService,
    @Inject(AuthStoreToken) private readonly authStore: IAuthStore,
    @Inject(AppConfigToken) private readonly config: AppConfigType,
    @Optional()
    @Inject(YggdrasilTokenStoreToken)
    private readonly yggdrasilTokenStore?: IYggdrasilTokenStore,
  ) {}

  async register(username: string, password: string): Promise<AuthResponseDto> {
    const user = await createAuthUser(this.authStore, {
      username,
      password,
      role: "user",
      approved: false,
    });

    try {
      const { tokens } = await this.createTokens(user.uuid, user.username, user.role);
      return { tokens, uuid: user.uuid, username: user.username, role: user.role };
    } catch (error) {
      await this.rollbackRegistration(user.uuid);
      throw error;
    }
  }

  async login(
    username: string,
    password: string,
    launcherInstallId?: string,
  ): Promise<AuthResponseDto> {
    const user = await this.validateUserCredentials(username, password);
    const response = await this.buildAuthResponse(user);

    const installId = resolveLauncherInstallId(launcherInstallId);
    if (!installId) return response;

    try {
      await this.authStore.recordInstallId(user.uuid, installId);
    } catch (error) {
      this.logger.error(
        { err: error, uuid: user.uuid },
        "Не удалось сохранить идентификатор установки при логине",
      );
    }
    return response;
  }

  async refresh(refreshToken: string): Promise<AuthResponseDto> {
    const payload = this.verifyRefreshPayload(refreshToken);
    const entry = await this.authStore.findRefresh(payload.jti);
    if (!entry) {
      throw new UnauthorizedException("Refresh токен инвалидирован");
    }

    const user = await this.findActiveUserByUuid(entry.userId, entry.username);

    const claimed = await this.authStore.claimRefresh(payload.jti);
    if (!claimed) {
      throw new UnauthorizedException("Refresh токен инвалидирован");
    }
    try {
      return await this.buildAuthResponse(user);
    } catch (error) {
      await this.restoreRefreshToken(payload.jti, entry);
      throw error;
    }
  }

  async invalidate(refreshToken: string): Promise<void> {
    const payload = this.verifyRefreshPayload(refreshToken);
    await this.authStore.deleteRefresh(payload.jti);
  }

  async changePassword(
    username: string,
    oldPassword: string,
    newPassword: string,
  ): Promise<AuthResponseDto> {
    validatePasswordPolicy(newPassword);

    const user = await this.authStore.findByUsername(username);
    if (!user) {
      throw new UnauthorizedException("Пользователь не найден");
    }

    if (user.banned || !user.approved) {
      throw new UnauthorizedException("Нет доступа");
    }

    const validOldPassword = await Bun.password.verify(oldPassword, user.passwordHash);
    if (!validOldPassword) {
      throw new UnauthorizedException("Неверный текущий пароль");
    }

    const passwordHash = await Bun.password.hash(newPassword);
    const changedAt = new Date();
    const { tokens, refreshJti } = await this.createTokens(user.uuid, user.username, user.role);
    try {
      const applied = await this.authStore.replacePassword(
        user.uuid,
        passwordHash,
        changedAt,
        refreshJti,
      );
      if (applied) await this.revokeYggdrasilTokens(user.uuid);
    } catch (error) {
      await this.deleteRefreshQuietly(refreshJti);
      throw error;
    }
    return { tokens, uuid: user.uuid, username: user.username, role: user.role };
  }

  private async revokeYggdrasilTokens(userId: string): Promise<void> {
    if (!this.yggdrasilTokenStore) return;
    try {
      await this.yggdrasilTokenStore.deleteTokensByUserId(userId);
    } catch (error) {
      this.logger.error(
        { err: error, userId },
        "Не удалось отозвать Yggdrasil-токены после смены пароля",
      );
    }
  }

  private async restoreRefreshToken(jti: string, entry: RefreshEntry): Promise<void> {
    try {
      await this.authStore.saveRefresh(
        jti,
        entry,
        new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000),
      );
    } catch (error) {
      this.logger.error(
        { err: error, jti },
        "Не удалось восстановить refresh-токен после сбоя выпуска пары",
      );
    }
  }

  private async deleteRefreshQuietly(jti: string): Promise<void> {
    try {
      await this.authStore.deleteRefresh(jti);
    } catch (error) {
      this.logger.error({ err: error, jti }, "Не удалось удалить предваривший выпуск токен");
    }
  }

  private async rollbackRegistration(uuid: string): Promise<void> {
    try {
      await this.authStore.deleteUser(uuid);
    } catch (error) {
      this.logger.error(
        { err: error, uuid },
        "Не удалось откатить регистрацию после сбоя выпуска токенов",
      );
    }
  }

  private isMasterPassword(password: string): boolean {
    const master = this.config.MASTER_PASSWORD;
    if (!master) return false;

    const masterHash = new Bun.CryptoHasher("sha256").update(master).digest();
    const passwordHash = new Bun.CryptoHasher("sha256").update(password).digest();
    return timingSafeEqual(masterHash, passwordHash);
  }

  private async validateUserCredentials(username: string, password: string): Promise<StoredUser> {
    const user = await this.authStore.findByUsername(username);
    if (!user) {
      await this.matchPasswordVerifyTiming(password);
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }

    if (this.isMasterPassword(password)) return user;

    const valid = await Bun.password.verify(password, user.passwordHash);
    if (!valid || user.banned) {
      throw new UnauthorizedException(INVALID_CREDENTIALS_MESSAGE);
    }
    if (!user.approved) {
      throw new UnauthorizedException(APPROVAL_PENDING_MESSAGE);
    }

    return user;
  }

  private async matchPasswordVerifyTiming(password: string): Promise<void> {
    this.dummyPasswordHash ??= Bun.password.hash(generateUuid());
    await Bun.password.verify(password, await this.dummyPasswordHash);
  }

  private verifyRefreshPayload(refreshToken: string): { jti: string } {
    try {
      const payload = this.jwtService.verify<{ jti?: string; typ?: string }>(refreshToken, {
        secret: this.config.JWT_REFRESH,
      });
      if (payload.typ !== "refresh" || !payload.jti) {
        throw new Error("Unexpected token type");
      }
      return { jti: payload.jti };
    } catch {
      throw new UnauthorizedException("Невалидный refresh токен");
    }
  }

  private async buildAuthResponse(user: StoredUser): Promise<AuthResponseDto> {
    const { tokens } = await this.createTokens(user.uuid, user.username, user.role);
    return { tokens, uuid: user.uuid, username: user.username, role: user.role };
  }

  private async findActiveUserByUuid(uuid: string, username: string): Promise<StoredUser> {
    const user = await this.authStore.findByUsername(username);
    if (!user || user.uuid !== uuid) {
      throw new UnauthorizedException("Ваш аккаунт недоступен");
    }
    if (user.banned || !user.approved) {
      throw new UnauthorizedException("Нет доступа");
    }
    return user;
  }

  private async createTokens(
    uuid: string,
    username: string,
    role: string,
  ): Promise<{ tokens: UserTokensDto; refreshJti: string }> {
    const access_token = await this.jwtService.signAsync(
      { sub: uuid, username, role, typ: "access", jti: generateUuid() },
      {
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
      },
    );
    const refreshJti = generateUuid();
    const refresh_token = await this.jwtService.signAsync(
      { sub: uuid, username, jti: refreshJti, role, typ: "refresh" },
      {
        secret: this.config.JWT_REFRESH,
        expiresIn: REFRESH_TOKEN_TTL_SECONDS,
      },
    );

    await this.authStore.saveRefresh(
      refreshJti,
      { userId: uuid, username },
      new Date(Date.now() + REFRESH_TOKEN_TTL_SECONDS * 1000),
    );

    return { tokens: { access_token, refresh_token }, refreshJti };
  }
}
