import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type {
  AuthMeResponseDto,
  AuthSessionDto,
  LoginRequestDto,
  RefreshRequestDto,
} from '@compago/api-contracts';
import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { loadEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.module';

const REFRESH_GRACE_WINDOW_MS = 15_000;

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

@Injectable()
export class AuthService {
  private readonly env = loadEnv();

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
  ) {}

  async register(input: { email: string; password: string; fullName: string; preferredLocale?: 'en' | 'fr' }): Promise<AuthSessionDto> {
    const email = input.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      throw new ConflictException('Email is already registered.');
    }

    const passwordHash = await argon2.hash(input.password, { type: argon2.argon2id });
    const user = await this.prisma.user.create({
      data: {
        email,
        passwordHash,
        fullName: input.fullName.trim(),
        preferredLocale: input.preferredLocale ?? 'en',
      },
    });

    return this.issueSession(user, undefined);
  }

  async login(input: LoginRequestDto): Promise<AuthSessionDto> {
    const email = input.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Invalid credentials.');
    }

    const valid = await argon2.verify(user.passwordHash, input.password);
    if (!valid) {
      throw new UnauthorizedException('Invalid credentials.');
    }

    let deviceId: string | undefined;
    if (input.deviceFingerprint && input.platform) {
      const device = await this.prisma.device.upsert({
        where: {
          userId_deviceFingerprint: {
            userId: user.id,
            deviceFingerprint: input.deviceFingerprint,
          },
        },
        update: {
          appVersion: input.appVersion ?? '0.1.0',
          lastSeenAt: new Date(),
        },
        create: {
          userId: user.id,
          deviceFingerprint: input.deviceFingerprint,
          platform: input.platform,
          appVersion: input.appVersion ?? '0.1.0',
        },
      });
      deviceId = device.id;
    }

    return this.issueSession(user, deviceId);
  }

  async refresh(input: RefreshRequestDto): Promise<AuthSessionDto> {
    const tokenHash = hashToken(input.refreshToken);

    const result = await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          user_id: string;
          device_id: string | null;
          family_id: string;
          rotated_at: Date | null;
          replaced_by_id: string | null;
          expires_at: Date;
          revoked_at: Date | null;
        }>
      >`
        SELECT id, user_id, device_id, family_id, rotated_at, replaced_by_id, expires_at, revoked_at
        FROM refresh_tokens
        WHERE token_hash = ${tokenHash}
        FOR UPDATE
      `;

      const row = rows[0];
      if (!row || row.revoked_at || row.expires_at.getTime() < Date.now()) {
        throw new UnauthorizedException('Refresh token is invalid or expired.');
      }

      if (row.rotated_at) {
        const elapsed = Date.now() - row.rotated_at.getTime();
        if (elapsed > REFRESH_GRACE_WINDOW_MS) {
          // Reuse outside concurrent multi-tab / 2G retry grace window: commit revocation of entire family
          await tx.refreshToken.updateMany({
            where: { familyId: row.family_id, revokedAt: null },
            data: { revokedAt: new Date() },
          });
          return { reuseDetected: true as const };
        }
      }

      const user = await tx.user.findUnique({ where: { id: row.user_id } });
      if (!user || !user.isActive) {
        throw new UnauthorizedException('Account disabled.');
      }

      const newRawRefresh = randomBytes(48).toString('base64url');
      const newTokenId = randomUUID();
      const expiresAt = new Date(Date.now() + this.env.JWT_REFRESH_TTL_DAYS * 86_400_000);

      await tx.refreshToken.create({
        data: {
          id: newTokenId,
          userId: user.id,
          deviceId: row.device_id,
          tokenHash: hashToken(newRawRefresh),
          familyId: row.family_id,
          expiresAt,
        },
      });

      if (!row.rotated_at) {
        await tx.refreshToken.update({
          where: { id: row.id },
          data: { rotatedAt: new Date(), replacedById: newTokenId },
        });
      }

      return { reuseDetected: false as const, user, deviceId: row.device_id ?? undefined, newRawRefresh };
    });

    if (result.reuseDetected) {
      throw new UnauthorizedException('Refresh token reuse detected.');
    }

    const accessToken = await this.signAccessToken(result.user.id, result.user.email, result.deviceId);
    return {
      accessToken,
      refreshToken: result.newRawRefresh,
      expiresInSeconds: 900,
      user: {
        id: result.user.id,
        email: result.user.email,
        fullName: result.user.fullName,
        preferredLocale: result.user.preferredLocale,
      },
    };
  }

  async getMe(userId: string): Promise<AuthMeResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        memberships: {
          orderBy: { createdAt: 'asc' },
          include: { project: { select: { id: true, slug: true, name: true } } },
        },
      },
    });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Account disabled or missing.');
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        preferredLocale: user.preferredLocale,
        createdAt: user.createdAt.toISOString(),
      },
      memberships: user.memberships.map((m) => ({
        projectId: m.projectId,
        projectSlug: m.project.slug,
        projectName: m.project.name,
        role: m.role,
      })),
    };
  }

  async logout(userId: string, refreshToken: string): Promise<{ ok: true }> {
    const tokenHash = hashToken(refreshToken);
    const existing = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      select: { userId: true, familyId: true },
    });
    if (existing && existing.userId === userId) {
      await this.prisma.refreshToken.updateMany({
        where: { familyId: existing.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return { ok: true };
  }

  private async issueSession(
    user: { id: string; email: string; fullName: string; preferredLocale: 'en' | 'fr' },
    deviceId: string | undefined,
  ): Promise<AuthSessionDto> {
    const rawRefresh = randomBytes(48).toString('base64url');
    const expiresAt = new Date(Date.now() + this.env.JWT_REFRESH_TTL_DAYS * 86_400_000);

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        deviceId: deviceId ?? null,
        tokenHash: hashToken(rawRefresh),
        familyId: randomUUID(),
        expiresAt,
      },
    });

    const accessToken = await this.signAccessToken(user.id, user.email, deviceId);
    return {
      accessToken,
      refreshToken: rawRefresh,
      expiresInSeconds: 900,
      user: {
        id: user.id,
        email: user.email,
        fullName: user.fullName,
        preferredLocale: user.preferredLocale,
      },
    };
  }

  private async signAccessToken(userId: string, email: string, deviceId?: string): Promise<string> {
    return this.jwt.signAsync(
      { sub: userId, email, deviceId },
      {
        secret: this.env.JWT_ACCESS_SECRET,
        expiresIn: this.env.JWT_ACCESS_TTL as `${number}${'s' | 'm' | 'h' | 'd'}`,
      },
    );
  }
}
