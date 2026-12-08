jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: jest.fn(() => ({ setCredentials: jest.fn() })) },
    youtube: jest.fn(),
  },
}));
jest.mock('axios', () => jest.fn());

import 'reflect-metadata';
import axios from 'axios';
import { google } from 'googleapis';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { YoutubeProvider } from './youtube.provider';

describe('YouTube upload audience', () => {
  const insert = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    (google.youtube as jest.Mock).mockReturnValue({ videos: { insert } });
    insert.mockResolvedValue({ data: { id: 'video-1' } });
    (axios as unknown as jest.Mock).mockResolvedValue({ data: 'video-stream' });
  });

  it.each([
    ['omitted', {}, undefined],
    ['undefined', { selfDeclaredMadeForKids: undefined }, undefined],
    ['null', { selfDeclaredMadeForKids: null }, undefined],
    ['empty', { selfDeclaredMadeForKids: '' }, undefined],
    ['explicit yes', { selfDeclaredMadeForKids: 'yes' }, true],
    ['explicit no', { selfDeclaredMadeForKids: 'no' }, false],
  ])(
    'preserves %s without inventing an audience choice',
    async (_, audience, expected) => {
      const result = await new YoutubeProvider().post('channel-1', 'token', [
        {
          id: 'post-1',
          message: 'Description',
          media: [{ path: 'https://cdn.example/video.mp4' }],
          settings: { title: 'Video title', type: 'private', ...audience },
        },
      ] as any);

      expect(google.youtube).toHaveBeenCalledWith(
        expect.objectContaining({ version: 'v3' })
      );
      expect(insert).toHaveBeenCalledTimes(1);
      const request = insert.mock.calls[0][0];
      expect(request.part).toEqual(['id', 'snippet', 'status']);
      expect(request.requestBody.snippet).toEqual({
        title: 'Video title',
        description: 'Description',
      });
      expect(request.requestBody.status).toEqual({
        privacyStatus: 'private',
        ...(expected === undefined
          ? {}
          : { selfDeclaredMadeForKids: expected }),
      });
      expect(request.requestBody.status).not.toHaveProperty('madeForKids');
      expect(request.media.body).toBe('video-stream');
      expect(result[0]).toMatchObject({ postId: 'video-1', status: 'success' });
    }
  );
});

describe('YouTube paid product placement', () => {
  const upload = async (declaration: 'yes' | 'no' | undefined) =>
    new YoutubeProvider().post('channel-1', 'test-token', [
      {
        id: 'post-1',
        message: 'Description',
        media: [{ path: 'https://cdn.example/video.mp4', type: 'video' }],
        // The worker reads persisted JSON; older rows omit the declaration.
        settings: JSON.parse(
          JSON.stringify({
            title: 'Video title',
            type: 'unlisted',
            selfDeclaredMadeForKids: 'no',
            tags: [{ label: 'Tag', value: 'tag' }],
            hasPaidProductPlacement: declaration,
          })
        ),
      },
    ]);

  it.each([
    ['yes', true],
    ['no', false],
    [undefined, undefined],
  ] as const)(
    'serializes %s with the installed SDK and the existing media upload',
    async (declaration, expected) => {
      let received:
        | { parts: string[]; body: string; uploadType: string | null }
        | undefined;
      const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const url = new URL(request.url!, 'http://127.0.0.1');
        received = {
          parts: url.searchParams.getAll('part'),
          body: Buffer.concat(chunks).toString(),
          uploadType: url.searchParams.get('uploadType'),
        };
        response.writeHead(200, {
          'content-type': 'application/json',
          connection: 'close',
        });
        response.end(JSON.stringify({ id: 'video-id' }));
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      );
      try {
        const rootUrl = `http://127.0.0.1:${
          (server.address() as AddressInfo).port
        }/`;
        const { youtube }: { youtube: typeof google.youtube } =
          jest.requireActual('googleapis/build/src/apis/youtube');
        const videos = youtube('v3').videos;
        (google.youtube as jest.Mock).mockReturnValue({
          videos: {
            insert: (
              params: Parameters<typeof videos.insert>[0],
              options: object
            ) => videos.insert(params, { ...options, rootUrl, timeout: 3000 }),
          },
        });
        (axios as unknown as jest.Mock).mockResolvedValue({
          data: Readable.from(['synthetic video bytes']),
        });

        await expect(upload(declaration)).resolves.toMatchObject([
          { postId: 'video-id', status: 'success' },
        ]);
        expect(received?.uploadType).toBe('multipart');
        expect(received?.parts).toEqual([
          'id',
          'snippet',
          'status',
          ...(expected === undefined ? [] : ['paidProductPlacementDetails']),
        ]);
        const serialized = received?.body
          .split('\r\n')
          .find((line) => line.startsWith('{'));
        expect(JSON.parse(serialized!)).toEqual({
          snippet: {
            title: 'Video title',
            description: 'Description',
            tags: ['Tag'],
          },
          status: { privacyStatus: 'unlisted', selfDeclaredMadeForKids: false },
          ...(expected === undefined
            ? {}
            : {
                paidProductPlacementDetails: {
                  hasPaidProductPlacement: expected,
                },
              }),
        });
        expect(received?.body).toContain('synthetic video bytes');
      } finally {
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve()))
        );
      }
    },
    12_000
  );
});

describe('YouTube video statistics', () => {
  it.each(['0', '9007199254740993'])(
    'returns the exact public view total %s for all date ranges',
    async (viewCount) => {
      const list = jest.fn().mockResolvedValue({
        data: {
          items: [
            { statistics: { viewCount, likeCount: '2', commentCount: null } },
          ],
        },
      });
      (google.youtube as jest.Mock).mockReturnValue({ videos: { list } });
      const provider = new YoutubeProvider();
      const week = await provider.postAnalytics(
        'channel-1',
        'token',
        'video-1',
        7
      );
      const month = await provider.postAnalytics(
        'channel-1',
        'token',
        'video-1',
        30
      );
      expect(week).toEqual([
        {
          label: 'Views',
          period: 'lifetime',
          data: [{ total: viewCount, date: expect.any(String) }],
        },
        {
          label: 'Likes',
          period: 'lifetime',
          data: [{ total: '2', date: expect.any(String) }],
        },
      ]);
      expect(month).toEqual(week);
      expect(list).toHaveBeenNthCalledWith(1, {
        part: ['statistics', 'snippet'],
        id: ['video-1'],
      });
      expect(list.mock.calls[1]).toEqual(list.mock.calls[0]);
    }
  );
});
