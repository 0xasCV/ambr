// Cloudflare Workers 免服务器入口（零闲置成本，通过 GitHub API 将记忆写入独立归档仓库）

import { createAmberHandler } from './core.js';
import { createGitHubArchiveStorage } from './storage-github.js';

let cachedHandler = null;
let cachedTokenPresent = false;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const requiredKeys = ['CHALLENGE_SECRET', 'NODE_PUBLIC_KEY', 'NODE_PRIVATE_KEY', 'GITHUB_TOKEN'];
    const missingKeys = requiredKeys.filter((k) => !env[k] || !String(env[k]).trim());
    if (missingKeys.length > 0) {
      if (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.startsWith('/.well-known/')) {
        return new Response(
          JSON.stringify({
            ok: false,
            code: 'NODE_SECRETS_PENDING',
            missing: missingKeys,
            reason: `节点正在等待管理员完成密钥注入 (缺少或为空: ${missingKeys.join(', ')})`
          }),
          { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
        );
      }
      if (env.ASSETS) return env.ASSETS.fetch(request);
    }

    if (!cachedHandler || !cachedTokenPresent) {
      const storage = createGitHubArchiveStorage({
        githubToken: env.GITHUB_TOKEN,
        githubRepo: env.GITHUB_ARCHIVE_REPO,
        githubBranch: env.GITHUB_ARCHIVE_BRANCH || 'main',
        autoTrustSelf: false
      });

      cachedHandler = createAmberHandler({
        collectorNode: env.COLLECTOR_NODE || 'node-0-genesis',
        challengeSecret: env.CHALLENGE_SECRET,
        challengeTtlMs: Number(env.CHALLENGE_TTL_MS || 1500),
        mcpChallengeTtlMs: Number(env.MCP_CHALLENGE_TTL_MS || 5000),
        sedimentMinMs: Number(env.SEDIMENT_MIN_MS ?? 4 * 3600 * 1000),
        sedimentMaxMs: Number(env.SEDIMENT_MAX_MS ?? 24 * 3600 * 1000),
        readCacheTtlMs: Number(env.READ_CACHE_TTL_MS ?? 60000),
        nodePublicKey: env.NODE_PUBLIC_KEY,
        nodePrivateKey: env.NODE_PRIVATE_KEY,
        storage
      });
      cachedTokenPresent = true;
    }

    const isMemoriesRead = request.method === 'GET' && url.pathname === '/api/v1/memories';
    const edgeCache = isMemoriesRead ? globalThis.caches?.default : null;
    const cacheKey = edgeCache ? new Request(url.toString(), { method: 'GET' }) : null;

    if (edgeCache && cacheKey) {
      const edgeHit = await edgeCache.match(cacheKey);
      if (edgeHit) {
        const headers = new Headers(edgeHit.headers);
        headers.set('X-Amber-Cache', 'HIT-EDGE');
        return new Response(edgeHit.body, { status: edgeHit.status, headers });
      }
    }

    const res = await cachedHandler(request);
    if (res) {
      if (edgeCache && cacheKey && res.status === 200 && res.headers.get('X-Amber-Cache') !== 'STALE') {
        ctx?.waitUntil(edgeCache.put(cacheKey, res.clone()));
      }
      return res;
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('AI-Amber Collector Node (ai-amber/v1). See /llms.txt', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
};
