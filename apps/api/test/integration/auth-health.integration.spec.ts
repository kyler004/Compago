import type { AuthSessionDto } from '@compago/api-contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bootIntegrationApp,
  jsonFetch,
  resetTestDatabase,
  type IntegrationContext,
} from './setup';

describe('Health, Auth Rotation & Project RBAC (Live Infra)', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await bootIntegrationApp(3099);
  });

  beforeEach(async () => {
    await resetTestDatabase(ctx.prisma, ctx.redis);
  });

  afterAll(async () => {
    await ctx.app.close();
  });

  it('reports /health/live and /health/ready across PostgreSQL, Redis, and S3', async () => {
    const live = await jsonFetch<{ status: string }>(`${ctx.baseUrl}/health/live`);
    expect(live.status).toBe(200);
    expect(live.data.status).toBe('ok');

    const ready = await jsonFetch<{ status: string; checks: Record<string, string> }>(
      `${ctx.baseUrl}/health/ready`,
    );
    expect(ready.status).toBe(200);
    expect(ready.data.status).toBe('ready');
    expect(ready.data.checks).toEqual({
      postgres: 'up',
      redis: 'up',
      storage: 'up',
    });

    const metricsRes = await fetch(`${ctx.baseUrl}/metrics`);
    expect(metricsRes.status).toBe(200);
    const metricsBody = await metricsRes.text();
    expect(metricsBody).toContain('compago_http_requests_total');
    expect(metricsBody).toContain('compago_bullmq_exports_waiting');
  });

  it('returns 400 on Zod validation failures and 409 on duplicate registration', async () => {
    const bad = await jsonFetch<{ statusCode: number; error: string }>(
      `${ctx.baseUrl}/api/v1/auth/register`,
      {
        method: 'POST',
        body: { email: 'not-an-email', password: '123', fullName: 'A' },
      },
    );
    expect(bad.status).toBe(400);

    const ok = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: {
        email: 'admin@compago.cm',
        password: 'StrongPassword123!',
        fullName: 'Coordinator Admin',
        preferredLocale: 'fr',
      },
    });
    expect(ok.status).toBe(201);
    expect(ok.data.accessToken).toBeTruthy();
    expect(ok.data.user.preferredLocale).toBe('fr');

    const dup = await jsonFetch(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: {
        email: 'admin@compago.cm',
        password: 'StrongPassword123!',
        fullName: 'Duplicate',
      },
    });
    expect(dup.status).toBe(409);
  });

  it('supports device login, SELECT FOR UPDATE refresh rotation, 15s grace window, and reuse revocation', async () => {
    await jsonFetch(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: {
        email: 'agent@compago.cm',
        password: 'AgentPassword123!',
        fullName: 'Field Agent',
      },
    });

    const login = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      body: {
        email: 'agent@compago.cm',
        password: 'AgentPassword123!',
        deviceFingerprint: 'tecno-spark-cameroon-01',
        platform: 'android',
        appVersion: '0.1.0',
      },
    });
    expect(login.status).toBe(201);

    // First refresh rotates token
    const refresh1 = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      body: { refreshToken: login.data.refreshToken },
    });
    expect(refresh1.status).toBe(201);
    expect(refresh1.data.refreshToken).not.toBe(login.data.refreshToken);

    // Reusing initial refresh token within 15s grace window succeeds (multi-tab / flaky 2G retry)
    const graceRefresh = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      body: { refreshToken: login.data.refreshToken },
    });
    expect(graceRefresh.status).toBe(201);

    // Simulate reuse outside 15s grace window -> revokes token family
    await ctx.prisma.$executeRaw`
      UPDATE refresh_tokens
      SET rotated_at = NOW() - INTERVAL '30 seconds'
      WHERE rotated_at IS NOT NULL
    `;

    const stolenReplay = await jsonFetch(`${ctx.baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      body: { refreshToken: login.data.refreshToken },
    });
    expect(stolenReplay.status).toBe(401);

    // Subsequent rotated tokens in the compromised family are now revoked
    const revokedDescendant = await jsonFetch(`${ctx.baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      body: { refreshToken: refresh1.data.refreshToken },
    });
    expect(revokedDescendant.status).toBe(401);
  });

  it('creates projects and enforces project-scoped RBAC roles', async () => {
    const adminReg = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: { email: 'lead@compago.cm', password: 'LeadPassword123!', fullName: 'Lead' },
    });
    const agentReg = await jsonFetch<AuthSessionDto>(`${ctx.baseUrl}/api/v1/auth/register`, {
      method: 'POST',
      body: { email: 'field@compago.cm', password: 'FieldPassword123!', fullName: 'Field' },
    });

    const projectRes = await jsonFetch<{ project: { id: string; slug: string } }>(
      `${ctx.baseUrl}/api/v1/projects`,
      {
        method: 'POST',
        token: adminReg.data.accessToken,
        body: { name: 'Littoral Water Audit', slug: 'littoral-water' },
      },
    );
    expect(projectRes.status).toBe(201);
    const projectId = projectRes.data.project.id;

    // Assign field_agent role
    const memberRes = await jsonFetch<{ role: string }>(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/members`,
      {
        method: 'POST',
        token: adminReg.data.accessToken,
        body: { email: 'field@compago.cm', role: 'field_agent' },
      },
    );
    expect(memberRes.status).toBe(201);
    expect(memberRes.data.role).toBe('field_agent');

    // Field agent can list projects...
    const agentProjects = await jsonFetch<{ items: Array<{ id: string; role: string }> }>(
      `${ctx.baseUrl}/api/v1/projects`,
      { token: agentReg.data.accessToken },
    );
    expect(agentProjects.status).toBe(200);
    expect(agentProjects.data.items[0]?.role).toBe('field_agent');

    // ...but receives 403 when attempting form creation (requires admin or form_designer)
    const forbiddenForm = await jsonFetch(
      `${ctx.baseUrl}/api/v1/projects/${projectId}/forms`,
      {
        method: 'POST',
        token: agentReg.data.accessToken,
        body: { slug: 'unauthorized', title: { en: 'Blocked' }, schema: {} },
      },
    );
    expect(forbiddenForm.status).toBe(403);

    // /auth/me returns user profile and project memberships
    const me = await jsonFetch<{
      user: { email: string };
      memberships: Array<{ projectId: string; role: string }>;
    }>(`${ctx.baseUrl}/api/v1/auth/me`, { token: agentReg.data.accessToken });
    expect(me.status).toBe(200);
    expect(me.data.user.email).toBe('field@compago.cm');
    expect(me.data.memberships[0]).toMatchObject({ projectId, role: 'field_agent' });

    // /auth/logout revokes refresh token family
    const logout = await jsonFetch<{ ok: boolean }>(`${ctx.baseUrl}/api/v1/auth/logout`, {
      method: 'POST',
      token: agentReg.data.accessToken,
      body: { refreshToken: agentReg.data.refreshToken },
    });
    expect(logout.status).toBe(200);
    expect(logout.data.ok).toBe(true);

    const refreshAfterLogout = await jsonFetch(`${ctx.baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      body: { refreshToken: agentReg.data.refreshToken },
    });
    expect(refreshAfterLogout.status).toBe(401);
  });
});
