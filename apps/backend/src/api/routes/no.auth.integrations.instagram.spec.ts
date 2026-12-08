jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service',
  () => ({ OrganizationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: { get: jest.fn(), del: jest.fn() },
}));

import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { IntegrationRepository } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.repository';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { InstagramProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.provider';
import { InstagramWebhookSubscriptionService } from '@gitroom/nestjs-libraries/integrations/social/instagram-webhook-subscription.service';
import { getInstagramCapabilitiesWithAuthorization } from '@gitroom/nestjs-libraries/integrations/social/instagram-facebook-authorization';
import { NoAuthIntegrationsController } from './no.auth.integrations.controller';

const { inspect } = require('../../../../../diagnostics/instagram-facebook-authorization.cjs');

describe('Instagram OAuth subscription completion', () => {
  function setup(providerIdentifier = 'instagram', reconnect = true) {
    (ioRedis.get as jest.Mock).mockImplementation(async (key: string) => {
      if (key.startsWith('login:')) return 'verifier';
      if (key.startsWith('organization:')) return 'org-1';
      if (key.startsWith('refresh:') && reconnect) return 'ig-1';
      return null;
    });
    const provider = {
      isBetweenSteps: providerIdentifier === 'instagram',
      authenticate: jest.fn().mockResolvedValue({
        id: providerIdentifier === 'instagram' ? 'fb-user' : 'ig-1',
        name: 'Account',
        accessToken: 'user-token',
        refreshToken: 'refresh-user-token',
        expiresIn: 3600,
        username: 'account',
      }),
      reConnect: jest
        .fn()
        .mockResolvedValue({
          id: 'ig-1',
          name: 'Account',
          accessToken: 'page-token',
          username: 'account',
          facebookPageId: 'page-1',
          tokenExpiration: null,
        }),
      pages: jest.fn().mockResolvedValue([]),
    };
    const integrations = {
      createOrUpdateIntegration: jest
        .fn()
        .mockImplementation(async (...args: any[]) => ({
          id: 'integration-1',
          providerIdentifier,
          internalId: args[6],
          token: args[8],
          facebookPageId: args[16],
          webhookCommentsSubscribed: false,
        })),
    };
    const subscriptions = {
      subscribeComments: jest.fn().mockResolvedValue({ success: true }),
    };
    const controller = new NoAuthIntegrationsController(
      {
        getAllowedSocialsIntegrations: () => [providerIdentifier],
        getSocialIntegration: () => provider,
      } as any,
      integrations as any,
      { startRefreshWorkflow: jest.fn().mockResolvedValue(false) } as any,
      { getOrgById: jest.fn().mockResolvedValue({ id: 'org-1' }) } as any,
      subscriptions as any
    );
    const connect = (callbackRefresh?: string) =>
      controller.connectSocialMedia(providerIdentifier, {
        state: 'state',
        code: 'code',
        timezone: '0',
        ...(callbackRefresh ? { refresh: callbackRefresh } : {}),
      } as any);
    return { connect, integrations, subscriptions, provider };
  }

  beforeEach(() => jest.clearAllMocks());

  it('passes the Page ID and explicit null expiry when reconnecting Facebook Business', async () => {
    const { connect, integrations, subscriptions } = setup();
    await expect(connect()).resolves.toMatchObject({
      webhookSubscription: { success: true },
    });
    const args = integrations.createOrUpdateIntegration.mock.calls[0];
    expect(args[6]).toBe('ig-1');
    expect(args[7]).toBe('instagram');
    expect(args[8]).toBe('page-token');
    expect(args[9]).toBe('refresh-user-token');
    expect(args[10]).toBe(3600);
    expect(args[13]).toBe('ig-1');
    expect(args[16]).toBe('page-1');
    expect(args[17]).toBeNull();
    expect(subscriptions.subscribeComments).toHaveBeenCalledWith(
      expect.objectContaining({
        providerIdentifier: 'instagram',
        facebookPageId: 'page-1',
        internalId: 'ig-1',
        token: 'page-token',
        webhookCommentsSubscribed: false,
      })
    );
  });

  it('uses the canonical target saved with OAuth state instead of the callback query', async () => {
    const { connect, integrations, provider } = setup();
    await connect('other-ig');
    expect(provider.reConnect).toHaveBeenCalledWith('fb-user', 'ig-1', 'user-token');
    expect(integrations.createOrUpdateIntegration.mock.calls[0][13]).toBe('ig-1');
  });

  it('does not subscribe an initial Facebook user token before Page selection', async () => {
    const { connect, subscriptions, provider } = setup('instagram', false);
    await connect();
    expect(provider.reConnect).not.toHaveBeenCalled();
    expect(subscriptions.subscribeComments).not.toHaveBeenCalled();
  });

  it('keeps Standalone subscription behavior without requiring Page metadata', async () => {
    const { connect, subscriptions } = setup('instagram-standalone', false);
    await connect();
    expect(subscriptions.subscribeComments).toHaveBeenCalledWith(
      expect.objectContaining({
        providerIdentifier: 'instagram-standalone',
        token: 'user-token',
      })
    );
  });

  it('reports subscription failure separately from connection success', async () => {
    const { connect, subscriptions } = setup();
    subscriptions.subscribeComments.mockResolvedValue({
      success: false,
      reason: 'INSUFFICIENT_PERMISSIONS',
      error: 'internal details',
    } as any);
    const result = await connect();
    expect(result.webhookSubscription).toEqual({
      success: false,
      reason: 'INSUFFICIENT_PERMISSIONS',
    });
    expect(JSON.stringify(result)).not.toContain('internal details');
  });
});

describe('Facebook Business reconnection with the VPS authorization state', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([false, true])(
    'recovers the stale expiry and enables the Page (app already listed: %s)',
    async (appListed) => {
      const attemptedAt = new Date('2026-12-08T23:27:51.552Z');
      jest.useFakeTimers({ now: attemptedAt });
      jest.replaceProperty(process, 'env', {
        ...process.env,
        FACEBOOK_APP_ID: 'app-1',
        FACEBOOK_APP_SECRET: 'app-secret',
        FRONTEND_URL: 'https://trendpostiz.example',
        MAIN_URL: 'https://trendpostiz.example',
        INSTAGRAM_WEBHOOK_VERIFY_TOKEN: 'verify-token',
      });

      const provider = new InstagramProvider();
      const scopes = [...provider.requiredScopes, 'instagram_manage_messages'];
      const debug = {
        is_valid: true,
        type: 'PAGE',
        app_id: 'app-1',
        profile_id: 'page-1',
        expires_at: 0,
        data_access_expires_at: 1804548458,
        scopes,
        granular_scopes: scopes.map((scope) => ({
          scope,
          target_ids: ['page-1'],
        })),
      };
      let row = {
        id: 'existing-integration',
        organizationId: 'org-1',
        internalId: 'ig-1',
        providerIdentifier: 'instagram',
        profile: 'account',
        facebookPageId: 'page-1',
        token: 'existing-page-token',
        tokenExpiration: new Date('2026-11-06T12:38:22.033Z') as Date | null,
        disabled: false,
        deletedAt: null as Date | null,
        inBetweenSteps: false,
        refreshNeeded: false,
        webhookCommentsSubscribed: false,
        webhookMessagesSubscribed: false,
        webhookSubscriptionError: null as string | null,
        webhookSubscriptionLastAttemptAt: null as Date | null,
      };
      const integration = {
        findUnique: jest.fn(async () => row),
        create: jest.fn(),
        update: jest.fn(async ({ data }: { data: Partial<typeof row> }) => {
          row = { ...row, ...data };
          return row;
        }),
      };
      const repository = new IntegrationRepository(
        { model: { integration } } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any
      );
      const subscriptions = new InstagramWebhookSubscriptionService(repository);
      let subscribed = false;
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (input, init) => {
          const url = new URL(String(input));
          let body;
          switch (url.pathname) {
            case '/v25.0/debug_token':
              body = { data: debug };
              break;
            case '/v25.0/me':
              body = {
                id: 'page-1',
                instagram_business_account: { id: 'ig-1' },
              };
              break;
            case '/v25.0/app-1/subscriptions':
              body = {
                data: [
                  {
                    object: 'instagram',
                    active: true,
                    fields: [{ name: 'comments' }],
                    callback_url:
                      'https://trendpostiz.example/api/public/webhooks/instagram',
                  },
                ],
              };
              break;
            case '/v25.0/page-1':
              body = {
                id: 'page-1',
                access_token: 'new-page-token',
                instagram_business_account: { id: 'ig-1' },
              };
              break;
            case '/v25.0/ig-1':
              body = { id: 'ig-1', name: 'Account', username: 'account' };
              break;
            case '/v25.0/page-1/subscribed_apps':
              if (init?.method === 'POST') {
                expect(url.searchParams.get('subscribed_fields')).toBe('feed');
                expect(init.headers).toEqual({
                  Authorization: 'Bearer new-page-token',
                });
                subscribed = true;
                body = { success: true };
              } else {
                body = {
                  data:
                    subscribed || appListed
                      ? [
                          {
                            id: 'app-1',
                            subscribed_fields: subscribed ? ['feed'] : [],
                          },
                        ]
                      : [],
                };
              }
              break;
            default:
              throw new Error(`Unexpected Graph path ${url.pathname}`);
          }
          return new Response(JSON.stringify(body));
        });
      await expect(
        subscriptions.subscribeComments(row as any)
      ).resolves.toMatchObject({
        success: false,
        reason: 'RECONNECT_REQUIRED',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(JSON.parse(row.webhookSubscriptionError!)).toEqual({
        reason: 'RECONNECT_REQUIRED',
        message: 'Instagram authorization needs renewal',
      });
      const report = await inspect(row, process.env);
      expect(report).toMatchObject({
        database: {
          refreshNeeded: false,
          expiresAt: new Date('2026-11-06T12:38:22.033Z'),
          commentsSubscribed: false,
          lastSubscriptionAttempt: attemptedAt,
          subscriptionReason: 'RECONNECT_REQUIRED',
          subscriptionMeta: { http: null, code: null, subcode: null },
        },
        debugToken: {
          http: 200,
          valid: true,
          type: 'PAGE',
          appMatches: true,
          pageMatches: true,
          expiresAt: 0,
          dataAccessExpiresAt: 1804548458,
          scopes: {
            ...Object.fromEntries(scopes.map((scope) => [scope, true])),
            pages_messaging: false,
          },
          granularScopes: scopes.map((scope) => ({
            scope,
            matchesPageOrInstagram: true,
          })),
        },
        appComments: { confirmed: true, callbackMatchesExpected: true },
        pageIdentity: { pageMatches: true, instagramMatches: true },
        pageSubscription: { http: 200, confirmed: false, appListed },
      });
      expect(scopes).toHaveLength(8);

      jest.spyOn(provider, 'authenticate').mockResolvedValue({
        id: 'fb-user',
        name: 'User',
        username: '',
        accessToken: 'user-token',
        refreshToken: 'user-token',
        expiresIn: 3600,
        picture: '',
      });
      jest
        .spyOn(provider, 'pages')
        .mockResolvedValue([{ id: 'ig-1', pageId: 'page-1' }] as any);
      (ioRedis.get as jest.Mock).mockImplementation(
        async (key: string) =>
          ({
            'login:state': 'verifier',
            'organization:state': 'org-1',
            'refresh:state': 'ig-1',
          }[key] ?? null)
      );
      const manager = {
        getAllowedSocialsIntegrations: () => ['instagram'],
        getSocialIntegration: () => provider,
      } as any;
      const service = new IntegrationService(
        repository,
        {} as any,
        manager,
        {} as any,
        {} as any,
        {} as any,
        subscriptions
      );
      const controller = new NoAuthIntegrationsController(
        manager,
        service,
        { startRefreshWorkflow: jest.fn().mockResolvedValue(false) } as any,
        { getOrgById: jest.fn().mockResolvedValue({ id: 'org-1' }) } as any,
        subscriptions
      );

      fetchMock.mockClear();
      await expect(
        controller.connectSocialMedia('instagram', {
          state: 'state',
          code: 'code',
          timezone: '0',
        } as any)
      ).resolves.toMatchObject({ webhookSubscription: { success: true } });
      expect(row).toMatchObject({
        id: 'existing-integration',
        token: 'new-page-token',
        tokenExpiration: null,
        internalId: 'ig-1',
        facebookPageId: 'page-1',
        refreshNeeded: false,
        webhookCommentsSubscribed: true,
        webhookSubscriptionError: null,
      });
      expect(integration.create).not.toHaveBeenCalled();
      const debugRequest = fetchMock.mock.calls.find(([input]) =>
        new URL(String(input)).pathname.endsWith('/debug_token')
      );
      expect(
        new URL(String(debugRequest?.[0])).searchParams.get('input_token')
      ).toBe('new-page-token');
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')
      ).toHaveLength(1);
      await expect(inspect(row, process.env)).resolves.toMatchObject({
        pageSubscription: { http: 200, confirmed: true, appListed: true },
      });
      await expect(
        getInstagramCapabilitiesWithAuthorization(row)
      ).resolves.toMatchObject({
        commentsWebhook: true,
        publicReply: true,
        privateReplyAuthorization: 'GRANTED',
      });
    }
  );
});
