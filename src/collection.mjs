import { HttpError } from './http.mjs';

export function collectionSettings(env) {
  const minutes = Number(env.MENTION_INTERVAL_MINUTES || 0);
  const limit = Number(env.DRAFTS_PER_RUN || env.CODEX_DRAFTS_PER_RUN || 5);
  if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw new Error('MENTION_INTERVAL_MINUTES는 0~1440 사이의 정수여야 합니다.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 15) throw new Error('DRAFTS_PER_RUN은 1~15 사이의 정수여야 합니다.');
  return { minutes, limit };
}

export function createCollection({ minutes, limit, store, pollX, preparePrompt, busyItems, getDraftBatch, publishDraft, runDrafts = (_source, operation) => operation(),
  getMinutes = () => minutes, pending = (now, capacity) => store.pending(now, capacity) }) {
  let running = false;
  let last = null;

  function report(error, fallback) {
    return error instanceof HttpError ? error.message : fallback;
  }

  async function collect({ manual = false } = {}) {
    if (!manual && !getMinutes()) throw new HttpError(409, '예약 수집을 설정해 주세요.');
    if (running) throw new HttpError(409, '이미 멘션을 수집하고 있습니다.');
    const draftBatch = getDraftBatch();
    running = true;
    const result = { x: 0, baseline: false, more: false, drafts: 0, instagramPublished: 0, errors: [] };
    let pollFailed = false;
    const batch = [];
    const saved = [];
    const deferredUntil = () => Date.now() + 30 * 60 * 1000;
    try {
      store.cleanup();
      try {
        for (let page = 0; page < 3; page++) {
          const checked = await pollX({ manual });
          if (!checked) break;
          result.x += checked.count;
          result.baseline ||= checked.baseline;
          result.more = checked.more;
          if (!checked.more) break;
        }
      } catch (error) {
        pollFailed = true;
        result.errors.push(report(error, 'X 멘션을 가져오지 못했습니다.'));
      }

      for (const item of draftBatch ? pending(Date.now(), limit + busyItems.size) : []) {
        if (batch.length >= limit) break;
        if (busyItems.has(item.id)) continue;
        busyItems.add(item.id);
        try {
          const prompt = await preparePrompt(item, manual);
          if (prompt) batch.push({ id: item.id, platform: item.platform, account: item.account, prompt });
          else busyItems.delete(item.id);
        } catch (error) {
          busyItems.delete(item.id);
          store.deferDraft(item.id, deferredUntil());
          const message = report(error, '멘션 원문을 불러오지 못했습니다.');
          if (!result.errors.includes(message)) result.errors.push(message);
        }
      }

      const byAccount = Object.groupBy(batch, ({ platform, account }) => `${platform}:${account}`);
      for (const items of Object.values(byAccount)) {
        try {
          const drafts = await runDrafts(items[0], () => draftBatch(items.map(({ prompt }) => prompt)));
          for (const [index, item] of items.entries()) {
            if (store.saveDraft(item.id, item.prompt, drafts[index])) saved.push(item.id);
          }
        } catch (error) {
          for (const item of items) store.deferDraft(item.id, deferredUntil());
          const message = report(error, '초안을 저장하지 못했습니다.');
          if (!result.errors.includes(message)) result.errors.push(message);
        }
      }
      result.drafts = saved.length;
      for (const id of publishDraft && !manual ? saved : []) {
        try {
          const platform = await publishDraft(id, { incompletePoll: pollFailed || result.more });
          if (platform === 'x') result.xPublished = (result.xPublished ?? 0) + 1;
          else if (platform) result.instagramPublished++;
        } catch (error) {
          const message = report(error, '답글을 자동 게시하지 못했습니다.');
          if (!result.errors.includes(message)) result.errors.push(message);
        }
      }
    } catch (error) {
      result.errors.push(report(error, '예약 작업을 완료하지 못했습니다.'));
    } finally {
      for (const item of batch) busyItems.delete(item.id);
      running = false;
      last = { ...result, finishedAt: new Date().toISOString() };
    }
    return last;
  }

  return { collect, status: () => ({ minutes: getMinutes(), limit, running, last }) };
}
