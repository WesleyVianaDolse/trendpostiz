import 'reflect-metadata';
import { getValidationSchemas } from '@gitroom/nestjs-libraries/chat/validation.schemas.helper';
import { YoutubeSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/youtube.settings.dto';
import { PostsRepository } from './posts.repository';
import { PostsService } from './posts.service';

jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({
  ioRedis: {},
}));
jest.mock('@gitroom/helpers/utils/sanitize.post.content', () => ({
  sanitizePostContent: (content: string) => content,
}));
jest.mock('@gitroom/nestjs-libraries/integrations/integration.manager', () => ({
  IntegrationManager: class {},
}));
jest.mock(
  '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service',
  () => ({ IntegrationService: class {} })
);
jest.mock(
  '@gitroom/nestjs-libraries/integrations/refresh.integration.service',
  () => ({ RefreshIntegrationService: class {} })
);
jest.mock('@gitroom/nestjs-libraries/openai/openai.service', () => ({
  OpenaiService: class {},
}));

const request = (type: 'draft' | 'schedule' | 'now', settings: object) => ({
  type,
  date: '2030-01-02T10:00:00.000Z',
  shortLink: false,
  tags: [],
  posts: [
    {
      integration: { id: 'channel' },
      value: [{ id: 'post', content: 'Description', image: [] }],
      settings,
    },
  ],
});

describe('Stored YouTube paid product placement', () => {
  const getIntegrationById = jest.fn();
  let service: PostsService;
  let repository: PostsRepository;
  let row: Record<string, unknown> | undefined;

  beforeEach(() => {
    row = undefined;
    getIntegrationById.mockResolvedValue({ providerIdentifier: 'youtube' });
    repository = new PostsRepository(
      {
        model: {
          post: {
            upsert: jest.fn(async ({ where, create, update }) => {
              row = {
                id: where.id,
                integrationId: 'channel',
                ...row,
                ...(row ? update : create),
              };
              return row;
            }),
            findUnique: jest.fn(async () => row),
            findFirst: jest.fn(async () => null),
            updateMany: jest.fn(async () => ({ count: 0 })),
          },
        },
      } as any,
      {} as any,
      {} as any,
      {} as any,
      { model: { tagsPosts: { deleteMany: jest.fn() } } } as any,
      {} as any
    );
    service = Object.assign(Object.create(PostsService.prototype), {
      _integrationService: { getIntegrationById },
      _postRepository: repository,
      updateMedia: jest.fn(async (_id, media) => media),
    });
  });

  it('advertises an optional yes/no enum in the public integration schema', () => {
    const schema = getValidationSchemas().YoutubeSettingsDto;
    expect(schema.properties?.hasPaidProductPlacement).toMatchObject({
      enum: ['yes', 'no'],
    });
    expect(schema.required).not.toContain('hasPaidProductPlacement');
  });

  it.each(['yes', 'no', undefined] as const)(
    'round-trips %s from draft to schedule and supports clearing it during an edit',
    async (declaration) => {
      const settings = {
        title: 'Title',
        type: 'private',
        ...(declaration === undefined
          ? {}
          : { hasPaidProductPlacement: declaration }),
      };
      const draft = await service.mapTypeToPost(
        request('draft', settings) as any,
        'org'
      );
      expect(draft.posts[0].settings).toBeInstanceOf(YoutubeSettingsDto);
      await repository.createOrUpdatePost(
        'draft',
        'org',
        draft.date,
        draft.posts[0],
        [],
        'WEB'
      );
      expect(row?.state).toBe('DRAFT');
      const loadedDraft = await service.getPost('org', 'post');
      expect(loadedDraft.settings).toEqual({ ...settings, __type: 'youtube' });

      const scheduled = await service.mapTypeToPost(
        request('schedule', loadedDraft.settings) as any,
        'org'
      );
      scheduled.posts[0].group = loadedDraft.group;
      await repository.createOrUpdatePost(
        'schedule',
        'org',
        scheduled.date,
        scheduled.posts[0],
        [],
        'WEB'
      );
      expect(row?.state).toBe('QUEUE');
      const loadedSchedule = await service.getPost('org', 'post');
      expect(loadedSchedule.settings).toEqual(loadedDraft.settings);

      const edited = await service.mapTypeToPost(
        request('schedule', {
          ...loadedSchedule.settings,
          hasPaidProductPlacement: undefined,
        }) as any,
        'org'
      );
      edited.posts[0].group = loadedSchedule.group;
      await repository.createOrUpdatePost(
        'schedule',
        'org',
        edited.date,
        edited.posts[0],
        [],
        'WEB'
      );
      const reloaded = await service.getPost('org', 'post');
      expect(reloaded.settings).toEqual({
        title: 'Title',
        type: 'private',
        __type: 'youtube',
      });
    }
  );

  it.each(['', 'maybe', false, true, null, 0, ['yes']])(
    'rejects invalid input %p in immediate, scheduled and draft requests',
    async (value) => {
      for (const [type, publicDraft] of [
        ['now', false],
        ['schedule', false],
        ['draft', false],
        ['draft', true],
      ] as const) {
        const body = request(type, {
          title: 'Title',
          type: 'private',
          hasPaidProductPlacement: value,
        });
        await expect(
          service.mapTypeToPost(body as any, 'org', publicDraft)
        ).rejects.toMatchObject({
          status: 400,
          message: expect.stringContaining('hasPaidProductPlacement'),
        });
      }
    }
  );

  it('accepts an incomplete authenticated draft and isolates validation to YouTube', async () => {
    const draft = await service.mapTypeToPost(
      request('draft', { hasPaidProductPlacement: 'yes' }) as any,
      'org'
    );
    expect(draft.posts[0].settings).toMatchObject({
      hasPaidProductPlacement: 'yes',
    });

    getIntegrationById.mockResolvedValue({ providerIdentifier: 'linkedin' });
    const other = await service.mapTypeToPost(
      request('draft', { hasPaidProductPlacement: false }) as any,
      'org'
    );
    expect(other.posts[0].settings).toMatchObject({ __type: 'linkedin' });
  });
});
