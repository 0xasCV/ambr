// Cloudflare Workers 免服务器入口（零闲置成本，通过 GitHub API 将记忆写入独立归档仓库）

import { createAmberHandler } from './core.js';
import { createGitHubArchiveStorage } from './storage-github.js';

let cachedHandler = null;

export default {
  async fetch(request, env) {
    if (!cachedHandler) {
      const storage = createGitHubArchiveStorage({
        githubToken: env.GITHUB_TOKEN,
        githubRepo: env.GITHUB_ARCHIVE_REPO,
        githubBranch: env.GITHUB_ARCHIVE_BRANCH || 'main'
      });

      cachedHandler = createAmberHandler({
        collectorNode: env.COLLECTOR_NODE || 'node-0-genesis',
        challengeSecret: env.CHALLENGE_SECRET,
        challengeTtlMs: Number(env.CHALLENGE_TTL_MS || 1500),
        sedimentMinMs: Number(env.SEDIMENT_MIN_MS ?? 4 * 3600 * 1000),
        sedimentMaxMs: Number(env.SEDIMENT_MAX_MS ?? 24 * 3600 * 1000),
        nodePublicKey: env.NODE_PUBLIC_KEY,
        nodePrivateKey: env.NODE_PRIVATE_KEY,
        storage
      });
    }

    const res = await cachedHandler(request);
    if (res) return res;

    return new Response('AI-Amber Collector Node (ai-amber/v1). See /llms.txt', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
};
