import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const README_IMAGE_REFERENCE =
  /<img[^>]+src="(?<htmlSrc>[^"]+)"|!\[[^\]]*]\((?<markdownSrc>[^)\s]+)(?:\s+"[^"]*")?\)/gi;
const ABSOLUTE_IMAGE_URL = /^https:\/\//;

function extractReadmeImageReferences(readme: string): string[] {
  return Array.from(
    readme.matchAll(README_IMAGE_REFERENCE),
    (match) => match.groups?.htmlSrc ?? match.groups?.markdownSrc,
  ).filter((path): path is string => path !== undefined);
}

function findNonAbsoluteImageReferences(imageReferences: string[]): string[] {
  return imageReferences.filter((path) => !ABSOLUTE_IMAGE_URL.test(path));
}

describe('production Git hook installation', () => {
  it('succeeds without Husky installed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'token-burden-hooks-'));
    const scriptPath = join(directory, 'install-git-hooks.mjs');
    try {
      await copyFile('scripts/install-git-hooks.mjs', scriptPath);
      const output = execFileSync(process.execPath, [scriptPath], {
        cwd: directory,
        env: { ...process.env, NODE_ENV: 'production' },
        timeout: 5000,
      });
      expect(output).toHaveLength(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('readme images', () => {
  it('uses absolute image URLs so npm can render them', async () => {
    const readme = await readFile('README.md', 'utf8');
    const imageReferences = extractReadmeImageReferences(readme);

    expect(imageReferences).not.toHaveLength(0);
    expect(findNonAbsoluteImageReferences(imageReferences)).toStrictEqual([]);
  });
});
