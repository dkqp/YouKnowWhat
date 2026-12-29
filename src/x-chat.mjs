import { createChat } from '@xdevplatform/chat-xdk-server';
import { apiJson, externalId, HttpError, ServiceLimitError } from './http.mjs';

const prefix = /^youknowwhat\s+테스트\s*:\s*/i;

export function xChatTest({ token, pin, botId, testerId }, fetcher, connect = createChat) {
  const configured = Boolean(token?.startsWith('xcbot_') && externalId(botId) && externalId(testerId) && botId !== testerId);
  const members = new Set([botId, testerId]);
  const conversationIds = new Set([`${botId}-${testerId}`, `${testerId}-${botId}`]);
  let session;

  const request = (path, body) => apiJson(`https://api.x.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
  }, 'X Chat', fetcher);
  const read = (path) => request(path);
  const publicKeys = async (id) => (await read(`/2/users/${id}/public_keys`)).data ?? [];

  async function unlock() {
    const { data: me } = await read('/2/users/me');
    if (me?.id !== botId) throw new HttpError(403, 'X Chat 토큰의 봇 계정이 설정과 일치하지 않습니다.');
    const keys = (await publicKeys(botId))
      .filter(({ public_key_version: version, juicebox_config: backup }) => externalId(version) && backup)
      .sort((first, second) => first.public_key_version.localeCompare(second.public_key_version, undefined, { numeric: true }));
    const key = keys.at(-1);
    if (!key) throw new HttpError(409, 'X Chat 봇의 기존 키 백업을 찾지 못했습니다.');
    const config = key.juicebox_config;
    const tokens = new Map((config.token_map ?? []).map(({ key: realm, value }) => [String(realm).toLowerCase(), value?.token]));
    try {
      const chat = await connect({
        juiceboxConfig: JSON.stringify(config),
        getAuthToken: async (realm) => tokens.get(String(realm).toLowerCase()) ?? '',
        resolvePublicKeys: async (ids) => Object.fromEntries(await Promise.all(ids.filter((id) => members.has(id))
          .map(async (id) => [id, await publicKeys(id)]))),
        resolveConversationKeys: async (id, versions) => {
          if (!conversationIds.has(id)) return [];
          const query = new URLSearchParams({ key_versions: versions.join(',') });
          return (await read(`/2/chat/conversations/${id}/keys?${query}`)).data ?? [];
        },
      });
      await chat.unlock(pin);
      chat.setIdentity({ userId: botId, signingKeyVersion: key.public_key_version });
      return chat;
    } catch {
      throw new HttpError(409, 'X Chat 키를 열지 못했습니다. 봇의 PIN과 백업 상태를 확인한 뒤 앱을 다시 시작해 주세요.');
    }
  }

  async function messages(chat, targetId) {
    let cursor;
    const visited = new Set();
    do {
      const params = new URLSearchParams({ max_results: '20', 'chat_message_event.fields': 'encoded_event,sender_id,conversation_id,id,created_at' });
      if (cursor) params.set('pagination_token', cursor);
      const page = await read(`/2/chat/conversations/${testerId}/events?${params}`);
      const candidates = (page.data ?? []).filter((event) => event.sender_id === testerId && externalId(event.id) &&
        typeof event.encoded_event === 'string' && (!targetId || event.id === targetId));
      if (targetId && !candidates.length) {
        cursor = page.meta?.next_token;
        if (!cursor || visited.has(cursor)) return [];
        visited.add(cursor);
        continue;
      }
      if (!candidates.length) return [];
      // The SDK's signed message ID can be a UUID. Store the matching REST event ID.
      const eventIds = new Map(candidates.map((candidate) => [candidate.encoded_event, candidate]));
      const keyEvents = page.meta?.conversation_key_events ?? [];
      const result = await chat.decryptEventsAsync({ events: [...keyEvents, ...eventIds.keys()] });
      if (!result.events.some(({ originalB64 }) => eventIds.has(originalB64)) && Object.keys(result.errors).length) {
        throw new HttpError(502, '테스트 대화의 X Chat 메시지를 검증하거나 읽지 못했습니다.');
      }
      return result.events.flatMap(({ event, originalB64 }) => {
        const candidate = eventIds.get(originalB64);
        if (!candidate || event.type !== 'message' || event.senderId !== testerId) return [];
        const { id, created_at } = candidate;
        const text = event.content?.text?.trim() ?? '';
        if (!prefix.test(text)) return [];
        const prompt = text.replace(prefix, '').trim().slice(0, 800);
        return prompt ? [{ id, prompt, eventAt: Date.parse(created_at) || null, originalB64, conversationId: event.conversationId, keyEvents }] : [];
      });
    } while (targetId && cursor);
    return [];
  }

  function openChat() {
    if (!configured || !pin) throw new HttpError(503, 'X Chat 봇 토큰, 봇 PIN, 테스트 발신자 ID를 설정해 주세요.');
    // Keep one unlock attempt in this process so repeated requests cannot exhaust a PIN's guesses.
    return session ??= unlock().catch((error) => {
      if (error instanceof ServiceLimitError) session = null;
      throw error;
    });
  }

  return {
    configured, pinConfigured: Boolean(pin),
    async readMessages() {
      const verified = await messages(await openChat());
      return verified.map(({ id, prompt, eventAt }) => ({ id: `xchat:${botId}:${id}`, platform: 'xchat', account: botId,
        target: id, prompt, eventAt, actor: testerId }));
    },
    async prepareReply(item, text) {
      if (item.account !== botId || !externalId(item.target)) throw new HttpError(403, '테스트 DM의 봇 계정이 설정과 일치하지 않습니다.');
      const chat = await openChat();
      const [original] = await messages(chat, item.target);
      if (!original || !conversationIds.has(original.conversationId?.replace(':', '-'))) {
        throw new HttpError(409, '지정한 테스트 대화에서 원본 DM을 확인하지 못했습니다.');
      }
      let payload;
      try {
        payload = chat.encryptReply({ conversationId: original.conversationId, text,
          replyToEvent: original.originalB64, replyToCkces: original.keyEvents });
      } catch {
        throw new HttpError(502, '테스트 DM 답장을 암호화하지 못했습니다.');
      }
      const { restConversationId, requestBody } = payload;
      if (!conversationIds.has(restConversationId) || !requestBody?.encoded_message_create_event || !requestBody.encoded_message_event_signature) {
        throw new HttpError(502, '테스트 DM의 암호화된 답장 정보를 확인하지 못했습니다.');
      }
      return async () => {
        const { data } = await request(`/2/chat/conversations/${restConversationId}/messages`, requestBody);
        if (typeof data?.id !== 'string' || !data.id) throw new HttpError(502, 'X Chat에서 발송 ID를 확인하지 못했습니다.');
        return data.id;
      };
    },
  };
}
