import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Module,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RateLimitService } from '../redis/redis.module';
import { type AuthenticatedRequest, JwtAuthGuard, ProjectRoleGuard } from './auth.guards';
import { AuthService } from './auth.service';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  fullName: z.string().min(2).max(120),
  preferredLocale: z.enum(['en', 'fr']).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(128),
  deviceFingerprint: z.string().max(128).optional(),
  platform: z.enum(['android', 'ios']).optional(),
  appVersion: z.string().max(32).optional(),
});

const refreshSchema = z.object({
  refreshToken: z.string().min(20),
});

@ApiTags('auth')
@Controller('api/v1/auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly rateLimit: RateLimitService,
  ) {}

  private async enforceRateLimit(req: FastifyRequest, scope: string, maxRequests: number): Promise<void> {
    const allowed = await this.rateLimit.consume(`rl:auth:${scope}:${req.ip}`, maxRequests, 60);
    if (!allowed) {
      throw new HttpException('Too many authentication requests.', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  @Post('register')
  async register(@Req() req: FastifyRequest, @Body() body: unknown) {
    await this.enforceRateLimit(req, 'register', 10);
    return this.authService.register(registerSchema.parse(body));
  }

  @Post('login')
  async login(@Req() req: FastifyRequest, @Body() body: unknown) {
    await this.enforceRateLimit(req, 'login', 20);
    return this.authService.login(loginSchema.parse(body));
  }

  @Post('refresh')
  async refresh(@Req() req: FastifyRequest, @Body() body: unknown) {
    await this.enforceRateLimit(req, 'refresh', 30);
    return this.authService.refresh(refreshSchema.parse(body));
  }

  @Get('me')
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  async me(@Req() req: AuthenticatedRequest) {
    return this.authService.getMe(req.user!.userId);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  async logout(@Req() req: AuthenticatedRequest, @Body() body: unknown) {
    const parsed = refreshSchema.parse(body);
    return this.authService.logout(req.user!.userId, parsed.refreshToken);
  }
}

@Module({
  imports: [JwtModule.register({})],
  controllers: [AuthController],
  providers: [AuthService, JwtAuthGuard, ProjectRoleGuard],
  exports: [AuthService, JwtModule, JwtAuthGuard, ProjectRoleGuard],
})
export class AuthModule {}
