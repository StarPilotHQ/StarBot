import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./config.js', () => ({ loadConfig: () => ({ mainRepo: 'owner/repo', stableBranch: 'stable', testingBranch: 'testing', githubToken: 'test-github-token', gitlabToken: 'test-gitlab-token' }) }));
vi.mock('./logger.js', () => ({
  createLogger: () => ({ warn: () => {}, error: () => {}, info: () => {}, debug: () => {} }),
}));

import { fetchCommitChoices, fetchBranchTip, githubFetch } from './github.js';

afterEach(() => vi.unstubAllGlobals());

describe('fetchCommitChoices', () => {
  // Regression: Discord rejects a select menu with duplicate option values (50035).
  it('dedupes commits shared across branches', async () => {
    const commit = (sha: string, date: string) => ({
      sha, commit: { message: 'build', committer: { date } },
    });
    const shared = commit('5'.repeat(40), '2026-06-20T05:00:00Z');
    const star = commit('a'.repeat(40), '2026-06-20T04:00:00Z');
    const dom = commit('d'.repeat(40), '2026-06-20T06:00:00Z');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const branch = new URL(url).searchParams.get('sha');
      return { ok: true, json: async () => (branch === 'testing' ? [shared, dom] : [shared, star]) };
    }));

    const values = (await fetchCommitChoices()).map(c => c.sha);

    expect(values.length).toBe(new Set(values).size);
    expect(values.filter(v => v === shared.sha)).toHaveLength(1);
  });
});

describe('GitHub-first fallback', () => {
  it('does not call GitLab when GitHub succeeds', async () => {
    const response = Response.json([]);
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    expect(await githubFetch('https://api.github.com/repos/owner/repo/commits?sha=main')).toBe(response);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('falls back after HTTP or network failure (%s)', async (networkFailure) => {
    const fetch = vi.fn();
    if (networkFailure) fetch.mockRejectedValueOnce(new Error('offline'));
    else fetch.mockResolvedValueOnce(new Response('', { status: 503 }));
    fetch.mockResolvedValueOnce(Response.json([{
      id: 'abcdef123', message: 'build', committed_date: '2026-06-20', authored_date: '2026-06-19',
    }]));
    vi.stubGlobal('fetch', fetch);
    const result = await fetchBranchTip('owner/repo', 'feature/test');
    expect(result).toMatchObject({ sha: 'abcdef123', subject: 'build', date: '2026-06-20' });
    expect(fetch.mock.calls[1]).toEqual([
      'https://gitlab.com/api/v4/projects/owner%2Frepo/repository/commits?ref_name=feature%2Ftest&per_page=1',
      { headers: { Accept: 'application/json', 'PRIVATE-TOKEN': 'test-gitlab-token' } },
    ]);
  });

  it('normalizes wiki refs and paginates GitLab trees', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ id: 'commit-sha' }))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(Response.json([{ path: 'docs/a.md', id: 'a', type: 'blob' }], { headers: { 'x-next-page': '2' } }))
      .mockResolvedValueOnce(Response.json([{ path: 'docs/b.md', id: 'b', type: 'blob' }]));
    vi.stubGlobal('fetch', fetch);
    expect(await (await githubFetch('https://api.github.com/repos/owner/repo/git/refs/heads/main')).json())
      .toEqual({ object: { sha: 'commit-sha' } });
    expect(await (await githubFetch('https://api.github.com/repos/owner/repo/git/trees/commit-sha?recursive=1')).json())
      .toEqual({ tree: [{ path: 'docs/a.md', sha: 'a', type: 'blob' }, { path: 'docs/b.md', sha: 'b', type: 'blob' }], truncated: false });
    expect(fetch.mock.calls[4][0]).toContain('page=2');
  });

  it('fetches wiki blobs from GitLab without forwarding GitHub credentials', async () => {
    const blob = { content: 'IyBXaWtp', encoding: 'base64' };
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response('', { status: 403 }))
      .mockResolvedValueOnce(Response.json(blob));
    vi.stubGlobal('fetch', fetch);
    expect(await (await githubFetch('https://api.github.com/repos/owner/repo/git/blobs/blob-sha')).json()).toEqual(blob);
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer test-github-token');
    expect(fetch.mock.calls[1]).toEqual([
      'https://gitlab.com/api/v4/projects/owner%2Frepo/repository/blobs/blob-sha',
      { headers: { Accept: 'application/json', 'PRIVATE-TOKEN': 'test-gitlab-token' } },
    ]);
  });

  it('returns null when both providers fail', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 503 })));
    expect(await fetchBranchTip('owner/repo', 'main')).toBeNull();
  });
});
