jest.mock('@gitroom/helpers/utils/timer', () => ({
  timer: jest.fn().mockResolvedValue(undefined),
}));

import 'reflect-metadata';
import {
  INSTAGRAM_FACEBOOK_GRAPH_API_VERSION,
  InstagramProvider,
} from './instagram.provider';

const provider = new InstagramProvider();
const versionPrefix = `https://graph.facebook.com/${INSTAGRAM_FACEBOOK_GRAPH_API_VERSION}`;

const ok = (body: object) =>
  Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));

const pageTokenDebug = (overrides = {}) => ({
  data: {
    type: 'PAGE', is_valid: true, app_id: 'app-1', profile_id: 'page-1',
    expires_at: 0,
    data_access_expires_at: Math.floor(Date.now() / 1000) + 7200,
    ...overrides,
  },
});

function configureApp() {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    FACEBOOK_APP_ID: 'app-1',
    FACEBOOK_APP_SECRET: 'app-secret',
  });
}

const postDetails = (paths: string[]) =>
  [
    {
      id: 'post-1',
      message: 'Caption',
      settings: { post_type: 'post' },
      media: paths.map((path) => ({ path })),
    },
  ] as any;

describe('InstagramProvider Graph API version', () => {
  afterEach(() => jest.restoreAllMocks());

  it('uses the supported version in the Facebook OAuth dialog', async () => {
    const auth = await provider.generateAuthUrl();
    expect(auth.url).toContain(
      `https://www.facebook.com/${INSTAGRAM_FACEBOOK_GRAPH_API_VERSION}/dialog/oauth`
    );
    const scope = new URL(auth.url).searchParams.get('scope') || '';
    expect(scope.split(',')).toContain('pages_manage_metadata');
    expect(scope.split(',')).toContain('instagram_manage_messages');
    expect(scope.split(',')).toContain('business_management');
    expect(scope.split(',')).not.toContain('pages_messaging');
    expect(new URL(auth.url).searchParams.get('auth_type')).toBe('rerequest');
  });

  it.each(['', 'ig-1'])('uses the original OAuth callback URI and Graph version with refresh %s', async (refresh) => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => ok({ access_token: 'short-token' }))
      .mockImplementationOnce(() =>
        ok({ access_token: 'user-token', expires_in: 3600 })
      )
      .mockImplementationOnce(() =>
        ok({
          data: provider.scopes.map((permission) => ({
            permission,
            status: 'granted',
          })),
        })
      )
      .mockImplementationOnce(() =>
        ok({ id: 'facebook-user-1', name: 'User', picture: { data: {} } })
      );

    await expect(
      provider.authenticate({ code: 'code', codeVerifier: '', refresh })
    ).resolves.toMatchObject({
      id: 'facebook-user-1',
      accessToken: 'user-token',
      expiresIn: 3600,
    });

    for (const [input] of fetchMock.mock.calls) {
      expect(String(input).startsWith(versionPrefix)).toBe(true);
    }
    const dialog = new URL((await provider.generateAuthUrl()).url);
    expect(new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('redirect_uri'))
      .toBe(dialog.searchParams.get('redirect_uri'));
  });

  it.each(['declined', 'expired', 'omitted'])(
    'keeps publishing and comments authorized with optional discovery and messaging %s', async (status) => {
      const fetchMock = jest.spyOn(global, 'fetch')
        .mockImplementationOnce(() => ok({ access_token: 'short-token' }))
        .mockImplementationOnce(() => ok({ access_token: 'user-token' }))
        .mockImplementationOnce(() => ok({ data: [
          ...provider.requiredScopes.map(permission => ({ permission, status: 'granted' })),
          ...(status === 'omitted' ? [] : ['instagram_manage_messages', 'business_management']
            .map(permission => ({ permission, status }))),
        ] }))
        .mockImplementationOnce(() => ok({ id: 'facebook-user-1', name: 'User', picture: { data: {} } }));
      await expect(provider.authenticate({ code: 'code', codeVerifier: '', refresh: '' }))
        .resolves.toMatchObject({ accessToken: 'user-token' });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    }
  );

  it('reconnects the same Instagram identity using a freshly authorized Page token', async () => {
    configureApp();
    jest.spyOn(provider, 'pages').mockResolvedValue([{ id: 'ig-1', pageId: 'page-1' }] as any);
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockImplementationOnce(() => ok({ id: 'page-1', access_token: 'new-page-token', instagram_business_account: { id: 'ig-1' } }))
      .mockImplementationOnce(() => ok({ id: 'ig-1', name: 'Account', username: 'account' }))
      .mockImplementationOnce(() => ok(pageTokenDebug()));
    await expect(provider.reConnect('user-1', 'ig-1', 'new-user-token'))
      .resolves.toMatchObject({ id: 'ig-1', facebookPageId: 'page-1', accessToken: 'new-page-token', tokenExpiration: null });
    const [input] = fetchMock.mock.calls[2];
    expect(new URL(String(input)).searchParams.get('input_token')).toBe('new-page-token');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('rejects required publishing/comment permissions that were not effectively granted', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => ok({ access_token: 'short-token' }))
      .mockImplementationOnce(() => ok({ access_token: 'user-token' }))
      .mockImplementationOnce(() =>
        ok({
          data: provider.scopes.map((permission) => ({
            permission,
            status:
              permission === 'instagram_manage_comments'
                ? 'declined'
                : 'granted',
          })),
        })
      );
    await expect(
      provider.authenticate({ code: 'code', codeVerifier: '', refresh: '' })
    ).rejects.toMatchObject({
      message: expect.stringContaining('Not enough scopes'),
    });
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it('uses the supported Facebook Graph version while discovering Pages', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementation((input) => {
        const url = String(input);
        if (url.includes('/me/accounts')) {
          return ok({
            data: [
              {
                id: 'page-1',
                instagram_business_account: { id: 'ig-1' },
              },
            ],
          });
        }
        if (url.includes('/me/businesses')) return ok({ data: [] });
        if (url.includes('/ig-1')) {
          return ok({ name: 'Instagram', profile_picture_url: 'picture' });
        }
        throw new Error(`Unexpected request: ${url}`);
      });

    await expect(provider.pages('user-token')).resolves.toEqual([
      expect.objectContaining({ id: 'ig-1', pageId: 'page-1' }),
    ]);
    for (const [input] of fetchMock.mock.calls) {
      expect(String(input).startsWith(versionPrefix)).toBe(true);
    }
  });

  it.each([
    ['IMAGE', ['https://cdn.example/image.jpg']],
    ['VIDEO/REELS', ['https://cdn.example/video.mp4']],
    [
      'CAROUSEL',
      ['https://cdn.example/one.jpg', 'https://cdn.example/two.jpg'],
    ],
  ])(
    'publishes %s entirely through the supported Facebook Graph version',
    async (_, paths) => {
      let item = 0;
      const fetchMock = jest
        .spyOn(global, 'fetch')
        .mockImplementation((input) => {
          const url = String(input);
          if (url.includes('fields=status_code'))
            return ok({ status_code: 'FINISHED' });
          if (url.includes('/media_publish?')) return ok({ id: 'published-1' });
          if (url.includes('fields=permalink'))
            return ok({ permalink: 'https://ig/p/1' });
          if (url.includes('media_type=CAROUSEL'))
            return ok({ id: 'carousel-1' });
          if (url.includes('/media?')) return ok({ id: `item-${++item}` });
          throw new Error(`Unexpected request: ${url}`);
        });

      await expect(
        provider.post(
          'ig-1',
          'page-token',
          postDetails(paths as string[]),
          {} as any
        )
      ).resolves.toEqual([
        expect.objectContaining({ postId: 'published-1', status: 'success' }),
      ]);

      for (const [input] of fetchMock.mock.calls) {
        expect(String(input).startsWith(versionPrefix)).toBe(true);
        expect(String(input)).not.toContain('/v20.0/');
        expect(String(input)).not.toContain('/v21.0/');
      }
    }
  );

  it('publishes the first comment through the supported Facebook Graph version', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => ok({ id: 'comment-1' }))
      .mockImplementationOnce(() => ok({ permalink: 'https://ig/p/1' }));

    await provider.comment(
      'ig-1',
      'media-1',
      undefined,
      'page-token',
      postDetails([]),
      {} as any
    );

    expect(String(fetchMock.mock.calls[0][0])).toContain(
      `${versionPrefix}/media-1/comments`
    );
    expect(String(fetchMock.mock.calls[1][0])).toContain(
      `${versionPrefix}/media-1?fields=permalink`
    );
  });

  it('loads account analytics through the supported Facebook Graph version', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() => ok({ data: [] }))
      .mockImplementationOnce(() => ok({ data: [] }));

    await expect(provider.analytics('ig-1', 'page-token', 7)).resolves.toEqual(
      []
    );
    for (const [input] of fetchMock.mock.calls) {
      expect(String(input).startsWith(`${versionPrefix}/ig-1/insights`)).toBe(
        true
      );
    }
  });

  it('returns the selected Facebook Page and the exact finite expiry of its token', async () => {
    configureApp();
    const expiresAt = Math.floor(Date.now() / 1000) + 3600;
    jest
      .spyOn(global, 'fetch')
      .mockImplementationOnce(() =>
        ok({
          id: 'page-1',
          access_token: 'page-token',
          name: 'Facebook Page',
          instagram_business_account: { id: 'ig-1' },
        })
      )
      .mockImplementationOnce(() =>
        ok({ id: 'ig-1', name: 'Instagram', username: 'instagram' })
      )
      .mockImplementationOnce(() => ok(pageTokenDebug({
        expires_at: expiresAt,
        data_access_expires_at: expiresAt + 3600,
      })));

    await expect(
      provider.fetchPageInformation('user-token', {
        id: 'ig-1',
        pageId: 'page-1',
      })
    ).resolves.toMatchObject({
      id: 'ig-1',
      access_token: 'page-token',
      facebookPageId: 'page-1',
      tokenExpiration: new Date(expiresAt * 1000),
    });
  });
});

describe('Instagram Facebook Login reconnection', () => {
  afterEach(() => jest.restoreAllMocks());

  it('recovers the linked Page ID and Page token', async () => {
    jest
      .spyOn(provider, 'pages')
      .mockResolvedValue([{ id: 'ig-1', pageId: 'page-1' }] as any);
    jest.spyOn(provider, 'fetchPageInformation').mockResolvedValue({
      id: 'ig-1',
      name: 'Account',
      access_token: 'page-token',
      picture: '',
      username: 'account',
      facebookPageId: 'page-1',
      tokenExpiration: null,
    });
    await expect(
      provider.reConnect('fb-user', 'ig-1', 'user-token')
    ).resolves.toMatchObject({
      id: 'ig-1',
      accessToken: 'page-token',
      facebookPageId: 'page-1',
    });
  });

  it('rejects a Page that is not authorized for the required account', async () => {
    jest.spyOn(provider, 'pages').mockResolvedValue([]);
    const fetchMock = jest.spyOn(global, 'fetch');
    await expect(
      provider.reConnect('fb-user', 'ig-1', 'user-token')
    ).rejects.toThrow('not authorized');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      id: 'page-1',
      access_token: 'page-token',
      instagram_business_account: { id: 'other-ig' },
    },
    { id: 'page-1', instagram_business_account: { id: 'ig-1' } },
    { error: { code: 200 } },
  ])('rejects invalid Page metadata before persistence: %j', async (body) => {
    jest.spyOn(global, 'fetch').mockImplementationOnce(() => ok(body));
    await expect(
      provider.fetchPageInformation('user-token', {
        pageId: 'page-1',
        id: 'ig-1',
      })
    ).rejects.toThrow('Could not verify');
  });

  it.each([
    { is_valid: false },
    { type: 'USER' },
    { app_id: 'other-app' },
    { profile_id: 'other-page' },
    { expires_at: 1 },
    { expires_at: undefined },
    { expires_at: '0' },
    { data_access_expires_at: 1 },
  ])('refuses to replace the Page token with unverifiable or expired authorization: %j', async (overrides) => {
    configureApp();
    jest.spyOn(global, 'fetch')
      .mockImplementationOnce(() => ok({
        id: 'page-1', access_token: 'page-token', instagram_business_account: { id: 'ig-1' },
      }))
      .mockImplementationOnce(() => ok({ id: 'ig-1', name: 'Instagram', username: 'instagram' }))
      .mockImplementationOnce(() => ok(pageTokenDebug(overrides)));

    await expect(provider.fetchPageInformation('user-token', { pageId: 'page-1', id: 'ig-1' }))
      .rejects.toThrow('Could not verify the Facebook Page token validity');
  });
});
