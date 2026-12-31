import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import type { ProjectRole } from '@compago/db';
import type { FastifyRequest } from 'fastify';
import { PrismaService } from '../prisma/prisma.module';
import { loadEnv } from '../config/env';

export interface AuthenticatedUser {
  userId: string;
  email: string;
  deviceId?: string;
}

export type AuthenticatedRequest = FastifyRequest & {
  user?: AuthenticatedUser;
};

export const PROJECT_ROLES_KEY = 'compago_project_roles';
export const ProjectRoles = (...roles: ProjectRole[]) => SetMetadata(PROJECT_ROLES_KEY, roles);

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly env = loadEnv();

  constructor(private readonly jwt: JwtService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('Missing bearer token.');
    }

    const token = authHeader.slice('Bearer '.length).trim();
    try {
      const payload = await this.jwt.verifyAsync<{ sub: string; email: string; deviceId?: string }>(
        token,
        { secret: this.env.JWT_ACCESS_SECRET },
      );
      req.user = {
        userId: payload.sub,
        email: payload.email,
        deviceId: payload.deviceId,
      };
      return true;
    } catch {
      throw new UnauthorizedException('Invalid or expired access token.');
    }
  }
}

@Injectable()
export class ProjectRoleGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredRoles = this.reflector.getAllAndOverride<ProjectRole[]>(PROJECT_ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredRoles || requiredRoles.length === 0) {
      return true;
    }

    const req = context.switchToHttp().getRequest<AuthenticatedRequest & { params?: { projectId?: string } }>();
    const userId = req.user?.userId;
    const projectId = req.params?.projectId;
    if (!userId || !projectId) {
      throw new ForbiddenException('Missing project scope.');
    }

    const membership = await this.prisma.projectMembership.findUnique({
      where: { projectId_userId: { projectId, userId } },
      select: { role: true },
    });

    if (!membership || !requiredRoles.includes(membership.role)) {
      throw new ForbiddenException('Insufficient project permissions.');
    }

    return true;
  }
}
