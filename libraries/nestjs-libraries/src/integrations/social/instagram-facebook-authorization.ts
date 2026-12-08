import { suppressTracing } from '@sentry/nestjs';
import {
  getInstagramIntegrationCapabilities,
  InstagramCapabilityIntegration,
  InstagramPrivateReplyAuthorization,
  INSTAGRAM_FACEBOOK_MESSAGING_SCOPES,
} from './instagram-capabilities';
import { INSTAGRAM_FACEBOOK_GRAPH_API_VERSION } from './instagram.provider';
import { isTemporaryInstagramGraphFailure } from './instagram-webhook-status';

/** Read-only, no persistence/cache: verify the actual operational Page token.
 * Never return/log the debugger payload, request URL, token or fetch error.
 */
async function privateReplyAuthorization(
  integration: InstagramCapabilityIntegration
): Promise<InstagramPrivateReplyAuthorization> {
  const appId = process.env.FACEBOOK_APP_ID;
  const secret = process.env.FACEBOOK_APP_SECRET;
  if (!appId || !secret) return 'VERIFICATION_UNAVAILABLE';
  try {
    const signal = AbortSignal.timeout(5_000);
    const url = new URL(
      `https://graph.facebook.com/${INSTAGRAM_FACEBOOK_GRAPH_API_VERSION}/debug_token`
    );
    url.searchParams.set('input_token', integration.token);
    // Meta requires input_token in the query. Keep this URL out of HTTP traces.
    const response = await suppressTracing(() =>
      fetch(url.toString(), {
        headers: { Authorization: `Bearer ${appId}|${secret}` },
        signal,
        redirect: 'error',
      })
    );
    if (!response.ok) return 'VERIFICATION_UNAVAILABLE';
    const payload = await response.json();
    const data = payload?.data;
    if (payload?.error || !data) return 'VERIFICATION_UNAVAILABLE';
    if (isTemporaryInstagramGraphFailure(undefined, data.error?.is_transient)) {
      return 'VERIFICATION_UNAVAILABLE';
    }
    const now = Date.now() / 1000;
    const expiries = [data.expires_at, data.data_access_expires_at];
    if (
      data.is_valid === false ||
      (data.app_id != null && String(data.app_id) !== appId) ||
      (data.type != null && data.type !== 'PAGE') ||
      (data.profile_id != null &&
        String(data.profile_id) !== integration.facebookPageId) ||
      expiries.some(
        (expiry) => typeof expiry === 'number' && expiry !== 0 && expiry <= now
      )
    )
      return 'RECONNECT_REQUIRED';
    if (
      data.error ||
      data.is_valid !== true ||
      data.app_id == null ||
      expiries.some(
        (expiry) =>
          expiry !== undefined &&
          (typeof expiry !== 'number' || !Number.isFinite(expiry))
      )
    )
      return 'VERIFICATION_UNAVAILABLE';

    const required = [
      'instagram_basic',
      'instagram_manage_comments',
      ...INSTAGRAM_FACEBOOK_MESSAGING_SCOPES,
    ];
    if (
      !Array.isArray(data.scopes) ||
      data.scopes.some((scope: unknown) => typeof scope !== 'string')
    ) {
      return 'VERIFICATION_UNAVAILABLE';
    }
    if (!required.every((scope) => data.scopes.includes(scope))) {
      return 'RECONNECT_REQUIRED';
    }
    if (data.granular_scopes !== undefined) {
      if (!Array.isArray(data.granular_scopes))
        return 'VERIFICATION_UNAVAILABLE';
      for (const scope of required) {
        const grants = data.granular_scopes.filter(
          (g: any) => g?.scope === scope
        );
        const targets = [
          integration.facebookPageId,
          integration.internalId,
        ].filter(Boolean);
        if (
          !grants.length ||
          grants.some(
            (grant: any) =>
              grant.target_ids === undefined ||
              (Array.isArray(grant.target_ids) &&
                grant.target_ids.some(
                  (id: unknown) =>
                    (typeof id === 'string' || Number.isSafeInteger(id)) &&
                    targets.includes(String(id))
                ))
          )
        )
          continue;
        const targetsAreKnown = grants.every(
          (grant: any) =>
            Array.isArray(grant.target_ids) &&
            grant.target_ids.every(
              (id: unknown) =>
                typeof id === 'string' || Number.isSafeInteger(id)
            )
        );
        return targetsAreKnown
          ? 'RECONNECT_REQUIRED'
          : 'VERIFICATION_UNAVAILABLE';
      }
    }

    if (data.type == null || data.profile_id == null) {
      const identity = await fetch(
        `https://graph.facebook.com/${INSTAGRAM_FACEBOOK_GRAPH_API_VERSION}/me?fields=id,instagram_business_account`,
        {
          headers: { Authorization: `Bearer ${integration.token}` },
          signal,
          redirect: 'error',
        }
      );
      if (!identity.ok) return 'VERIFICATION_UNAVAILABLE';
      const linked = await identity.json();
      if (
        linked?.error ||
        !integration.internalId ||
        typeof linked?.id !== 'string' ||
        typeof linked.instagram_business_account?.id !== 'string'
      )
        return 'VERIFICATION_UNAVAILABLE';
      if (
        linked.id !== integration.facebookPageId ||
        linked.instagram_business_account.id !== integration.internalId
      )
        return 'RECONNECT_REQUIRED';
    }
    return 'GRANTED';
  } catch {
    return 'VERIFICATION_UNAVAILABLE';
  }
}

export async function getInstagramCapabilitiesWithAuthorization(
  integration: InstagramCapabilityIntegration
) {
  const capabilities = getInstagramIntegrationCapabilities(integration);
  if (
    integration.providerIdentifier !== 'instagram' ||
    !capabilities.commentsWebhook
  ) {
    return capabilities;
  }
  return getInstagramIntegrationCapabilities(
    integration,
    await privateReplyAuthorization(integration)
  );
}
