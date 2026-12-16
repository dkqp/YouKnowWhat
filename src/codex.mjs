import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { HttpError } from './http.mjs';
import { draftInstructions } from './replies.mjs';

const exec = promisify(execFile);
const schema = {
  type: 'object', additionalProperties: false, required: ['replies'],
  properties: {
    replies: {
      type: 'array', items: {
        type: 'object', additionalProperties: false, required: ['number', 'text'],
        properties: { number: { type: 'integer' }, text: { type: 'string' } },
      },
    },
  },
};

const instructions = `${draftInstructions}
표준 입력은 운영자가 검토할 소재 목록이다. 각 항목의 number를 그대로 돌려준다. 번호별로 별개 답을 작성하며 같은 소재끼리 합치지 않는다. 도구나 외부 자료를 사용하지 않는다. 확인되지 않은 사실을 단정하거나 출처를 적지 않는다. text에 들어갈 내용은 운영자 검토용 초안이다.`;

export function createCodexDrafter(env = process.env) {
  const bin = env.CODEX_BIN || 'codex';
  // Keep the user's local sign-in, without sending the app's credentials to the subprocess.
  const childEnv = {
    HOME: env.HOME || homedir(), PATH: env.PATH || '/usr/bin:/bin', LANG: env.LANG || 'en_US.UTF-8',
    ...(env.CODEX_HOME ? { CODEX_HOME: env.CODEX_HOME } : {}),
  };
  return async (prompts) => {
    const cwd = await mkdtemp(join(tmpdir(), 'you-know-what-drafts-'));
    const options = { cwd, env: childEnv, maxBuffer: 512 * 1024, killSignal: 'SIGKILL' };
    try {
      try {
        const { stdout, stderr } = await exec(bin, ['login', 'status'], { ...options, timeout: 10000 });
        if (!/^Logged in using ChatGPT\s*$/m.test(`${stdout}\n${stderr}`)) throw new Error('requires ChatGPT auth');
      } catch (error) {
        if (error.code === 'ENOENT') throw new HttpError(503, 'Codex CLI를 찾지 못했습니다. CODEX_BIN 설정을 확인해 주세요.');
        throw new HttpError(503, '이 맥의 Codex CLI에서 ChatGPT로 로그인한 상태인지 확인해 주세요.');
      }

      const schemaPath = join(cwd, 'schema.json');
      const outputPath = join(cwd, 'drafts.json');
      await writeFile(schemaPath, JSON.stringify(schema), { mode: 0o600 });
      const running = exec(bin, [
        '--ask-for-approval', 'never', 'exec', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
        '--sandbox', 'read-only', '--disable', 'shell_tool', '--disable', 'unified_exec', '--disable', 'apps',
        '--color', 'never', '-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"',
        '--output-schema', schemaPath, '--output-last-message', outputPath, instructions,
      ], { ...options, timeout: 90000 });
      running.child.stdin.on('error', () => {}); // A failed child can close the pipe before consuming input.
      running.child.stdin.end(JSON.stringify(prompts.map((prompt, number) => ({ number, prompt }))));
      try {
        await running;
      } catch {
        throw new HttpError(502, 'Codex 초안 생성에 실패했습니다. 로그인과 사용량을 확인해 주세요.');
      }

      try {
        const { replies } = JSON.parse(await readFile(outputPath, 'utf8'));
        if (!Array.isArray(replies) || replies.length !== prompts.length) throw new Error('wrong number of replies');
        const drafts = new Map();
        for (const { number, text } of replies) {
          if (!Number.isInteger(number) || number < 0 || number >= prompts.length || drafts.has(number) || typeof text !== 'string' || !text.trim()) {
            throw new Error('invalid reply');
          }
          drafts.set(number, { text: text.normalize('NFC').trim(), sources: [] });
        }
        return prompts.map((_, number) => drafts.get(number));
      } catch {
        throw new HttpError(502, 'Codex가 멘션별 초안을 반환하지 못했습니다.');
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };
}
