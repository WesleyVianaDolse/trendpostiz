const version = 'v25.0';
const relevantScopes = [
  'instagram_basic',
  'instagram_manage_comments',
  'instagram_manage_messages',
  'instagram_content_publish',
  'instagram_manage_insights',
  'pages_show_list',
  'pages_manage_metadata',
  'pages_read_engagement',
  'business_management',
  'pages_messaging',
];

async function inspect(integration, env, fetchGraph = fetch) {
  const appId = env.FACEBOOK_APP_ID;
  const appToken =
    appId && env.FACEBOOK_APP_SECRET
      ? `${appId}|${env.FACEBOOK_APP_SECRET}`
      : null;
  const pageId = integration.facebookPageId;
  const igId = integration.internalId;
  async function read(path, token, params = {}) {
    try {
      const url = new URL(`https://graph.facebook.com/${version}${path}`);
      url.search = new URLSearchParams(params).toString();
      const response = await fetchGraph(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      });
      const body = await response.json().catch(() => null);
      return {
        http: response.status,
        body: response.ok && !body?.error ? body : null,
        error: body?.error,
      };
    } catch {
      return { http: null, body: null };
    }
  }
  const signature = ({ http, error }) => ({
    http,
    code: Number.isInteger(error?.code) ? error.code : null,
    subcode: Number.isInteger(error?.error_subcode)
      ? error.error_subcode
      : null,
    isTransient: error?.is_transient === true,
  });

  async function findSubscription(path, token, matches) {
    const cursors = new Set();
    let after;
    for (let index = 0; index < 25; index++) {
      const result = await read(path, token, {
        limit: '100',
        ...(after ? { after } : {}),
      });
      if (!Array.isArray(result.body?.data))
        return { ...signature(result), confirmed: null };
      if (result.body.data.some(matches))
        return { ...signature(result), confirmed: true };
      if (!result.body.paging?.next)
        return { ...signature(result), confirmed: false };
      after = result.body.paging?.cursors?.after;
      if (typeof after !== 'string' || !after || cursors.has(after))
        return { ...signature(result), confirmed: null };
      cursors.add(after);
    }
    return { confirmed: null };
  }

  let storedError;
  try {
    storedError = JSON.parse(integration.webhookSubscriptionError || '{}');
  } catch {}
  const allowedReasons = [
    'RECONNECT_REQUIRED',
    'VERIFICATION_UNAVAILABLE',
    'SUBSCRIPTION_FAILED',
    'INSUFFICIENT_PERMISSIONS',
    'WEBHOOK_CONFIGURATION_INCOMPLETE',
  ];
  const report = {
    profile: integration.profile,
    database: {
      refreshNeeded: integration.refreshNeeded,
      expiresAt: integration.tokenExpiration,
      inBetweenSteps: integration.inBetweenSteps,
      disabled: integration.disabled,
      hasPageId: Boolean(pageId),
      hasPageToken: Boolean(integration.token),
      commentsSubscribed: integration.webhookCommentsSubscribed,
      lastSubscriptionAttempt: integration.webhookSubscriptionLastAttemptAt,
      subscriptionReason: allowedReasons.includes(storedError?.reason)
        ? storedError.reason
        : null,
      subscriptionMeta: signature({
        http: Number.isInteger(storedError?.status) ? storedError.status : null,
        error: {
          code: storedError?.code,
          error_subcode: storedError?.errorSubcode,
        },
      }),
    },
    appVerifierConfigured: Boolean(appToken),
    webhookVerifyTokenConfigured: Boolean(env.INSTAGRAM_WEBHOOK_VERIFY_TOKEN),
  };
  if (appToken) {
    let expectedCallback;
    let callbackMatchesExpected = null;
    try {
      expectedCallback = new URL(
        '/api/public/webhooks/instagram',
        env.MAIN_URL || env.FRONTEND_URL
      ).href;
    } catch {}
    report.appComments = await findSubscription(
      `/${encodeURIComponent(appId)}/subscriptions`,
      appToken,
      (item) => {
        const active =
          item?.object === 'instagram' &&
          item.active === true &&
          typeof item.callback_url === 'string' &&
          item.callback_url.startsWith('https://') &&
          Array.isArray(item.fields) &&
          item.fields.some(
            (field) => field === 'comments' || field?.name === 'comments'
          );
        if (active && expectedCallback)
          callbackMatchesExpected = item.callback_url === expectedCallback;
        return active;
      }
    );
    report.appComments.callbackMatchesExpected = callbackMatchesExpected;
  }
  if (!integration.token) return report;

  if (appToken) {
    const result = await read('/debug_token', appToken, {
      input_token: integration.token,
    });
    const data = result.body?.data;
    const grantedScopes = Array.isArray(data?.scopes)
      ? new Set(data.scopes)
      : null;
    report.debugToken = {
      ...signature({ ...result, error: result.error || data?.error }),
      valid: typeof data?.is_valid === 'boolean' ? data.is_valid : null,
      type: ['PAGE', 'USER', 'APP', 'SYSTEM_USER'].includes(data?.type)
        ? data.type
        : null,
      appMatches: data?.app_id == null ? null : String(data.app_id) === appId,
      pageMatches:
        data?.profile_id == null ? null : String(data.profile_id) === pageId,
      expiresAt: Number.isFinite(data?.expires_at) ? data.expires_at : null,
      dataAccessExpiresAt: Number.isFinite(data?.data_access_expires_at)
        ? data.data_access_expires_at
        : null,
      scopes:
        grantedScopes &&
        Object.fromEntries(
          relevantScopes.map((scope) => [scope, grantedScopes.has(scope)])
        ),
      granularScopes: Array.isArray(data?.granular_scopes)
        ? data.granular_scopes
            .filter((grant) => relevantScopes.includes(grant?.scope))
            .map((grant) => ({
              scope: grant.scope,
              unrestricted: grant.target_ids === undefined,
              matchesPageOrInstagram: Array.isArray(grant.target_ids)
                ? grant.target_ids.some(
                    (id) =>
                      (typeof id === 'string' || Number.isSafeInteger(id)) &&
                      (String(id) === pageId || String(id) === igId)
                  )
                : null,
            }))
        : null,
    };
  }
  const identity = await read('/me', integration.token, {
    fields: 'id,instagram_business_account',
  });
  report.pageIdentity = {
    ...signature(identity),
    pageMatches:
      identity.body?.id == null ? null : String(identity.body.id) === pageId,
    instagramMatches:
      identity.body?.instagram_business_account?.id == null
        ? null
        : String(identity.body.instagram_business_account.id) === igId,
  };
  if (pageId && appId) {
    let appListed = false;
    const subscription = await findSubscription(
      `/${encodeURIComponent(pageId)}/subscribed_apps`,
      integration.token,
      (item) => {
        if (String(item?.id) !== appId) return false;
        appListed = true;
        return Array.isArray(item.subscribed_fields) &&
          item.subscribed_fields.some(
            (field) => typeof field === 'string' && !!field.trim()
          );
      }
    );
    report.pageSubscription = {
      ...subscription,
      appListed: appListed || (subscription.confirmed === null ? null : false),
    };
  }
  return report;
}

async function main() {
  const [organizationId, id] = process.argv.slice(2);
  if (!organizationId || !id) {
    console.error('Informe o ID da organização e o ID interno da integração.');
    process.exitCode = 2;
    return;
  }
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  try {
    const row = await prisma.integration.findFirst({
      where: {
        id,
        organizationId,
        providerIdentifier: 'instagram',
        deletedAt: null,
      },
      select: {
        profile: true,
        internalId: true,
        facebookPageId: true,
        token: true,
        refreshNeeded: true,
        tokenExpiration: true,
        inBetweenSteps: true,
        disabled: true,
        webhookCommentsSubscribed: true,
        webhookSubscriptionLastAttemptAt: true,
        webhookSubscriptionError: true,
      },
    });
    if (!row) {
      console.error(
        'Integração Instagram Facebook Business não encontrada nessa organização.'
      );
      process.exitCode = 2;
      return;
    }
    console.log(JSON.stringify(await inspect(row, process.env), null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module || process.argv[1] === '-') {
  main().catch(() => {
    console.error('Não foi possível concluir a consulta de diagnóstico.');
    process.exitCode = 1;
  });
}

module.exports = { inspect };
