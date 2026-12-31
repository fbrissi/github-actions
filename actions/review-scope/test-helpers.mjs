import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const IDENTITY = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

export const text = (count, tag = 'line') => Array.from({ length: count }, (_, index) => `${tag} ${index}\n`).join('');
export const binary = (seed = 1) => Buffer.from([0x89, 0x50, 0, seed, 0, 1, 2, 3]);

// A throwaway repository. Its root holds the clone in `app/` and, next to it, the facts and the output.
export function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'review-scope-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'app');
  mkdirSync(directory);
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], {
    cwd: directory,
    encoding: 'utf8',
    env: { ...process.env, ...IDENTITY, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['pipe', 'pipe', 'pipe']
  }).trim();
  git('init', '-q', '-b', 'main');
  const repo = {
    root,
    directory,
    git,
    write(files) {
      for (const [path, content] of Object.entries(files)) {
        const target = join(directory, path);
        if (content === null) {
          rmSync(target, { recursive: true });
          continue;
        }
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, content);
      }
    },
    commit(files = {}, message = 'change') {
      repo.write(files);
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    // Writes a fact file outside the clone.
    fact(name, value) {
      const path = join(root, name);
      writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
      return path;
    },
    context: (base, head, extra = {}) => ({ directory, base, head, configPath: '.github/review-scope.json', previousReviewPath: '', sourceReviewsPath: '', limits: {}, ...extra })
  };
  return repo;
}
