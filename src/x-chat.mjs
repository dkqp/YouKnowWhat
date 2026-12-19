import { createChat } from '@xdevplatform/chat-xdk-server';
import { apiJson, externalId, HttpError } from './http.mjs';

const prefix = /^youknowwhat\s+테스트\s*:\s*/i;

export function xChatTest({ token, pin, botId, testerId }, fetcher, connect = createChat) {
  const configured = Boolean(token?.startsWith('xcbot_') && externalId(botId) && externalId(testerId) && botId !== testerId);
  const members = new Set([botId, testerId]);
  const conversationIds = new Set([`${botId}-${testerId}`, `${testerId}-${botId}`]);
  let session;

  const read = (path) => apiJson(`https://api.x.com${path}`, { headers: { Authorization: `Bearer ${token}` } }, 'X Chat', fetcher);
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

  return {
    configured, pinConfigured: Boolean(pin),
    async readMessages() {
      if (!configured || !pin) throw new HttpError(503, 'X Chat 봇 토큰, 봇 PIN, 테스트 발신자 ID를 설정해 주세요.');
      // Keep one unlock attempt in this process so repeated reads cannot exhaust a PIN's guesses.
      const chat = await (session ??= unlock());
      const params = new URLSearchParams({ max_results: '20', 'chat_message_event.fields': 'encoded_event,sender_id,conversation_id,id' });
      const page = await read(`/2/chat/conversations/${testerId}/events?${params}`);
      const candidates = (page.data ?? []).filter((event) => event.sender_id === testerId && externalId(event.id) && typeof event.encoded_event === 'string');
      if (!candidates.length) return [];
      // The SDK's signed message ID can be a UUID. Store the matching REST event ID.
      const eventIds = new Map(candidates.map(({ encoded_event, id }) => [encoded_event, id]));
      const result = await chat.decryptEventsAsync({ events: [...(page.meta?.conversation_key_events ?? []), ...eventIds.keys()] });
      if (!result.events.some(({ originalB64 }) => eventIds.has(originalB64)) && Object.keys(result.errors).length) {
        throw new HttpError(502, '테스트 대화의 X Chat 메시지를 검증하거나 읽지 못했습니다.');
      }
      return result.events.flatMap(({ event, originalB64 }) => {
        const id = eventIds.get(originalB64);
        if (!id || event.type !== 'message' || event.senderId !== testerId) return [];
        const text = event.content?.text?.trim() ?? '';
        if (!prefix.test(text)) return [];
        const prompt = text.replace(prefix, '').trim().slice(0, 800);
        return prompt ? [{ id: `xchat:${botId}:${id}`, platform: 'xchat', account: botId, target: id, prompt }] : [];
      });
    },
  };
}
