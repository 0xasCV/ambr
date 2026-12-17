// Node.js 独立运行入口（本地开发联调 & 自有 Linux VPS 自托管通用）
// - 默认将记忆写入旁边的 ../amber-archive 纯数据仓库目录；若配置了 GITHUB_TOKEN 与 GITHUB_ARCHIVE_REPO 则切换为 GitHub API。
// - 同时提供只读静态网页服务（web/），一行 `node collector/server.js` 即可启动完整树洞。

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAmberHandler } from './core.js';
import { generateNodeKeyPair, toBase64Url } from './crypto.js';
import { createLocalArchiveStorage } from './storage-local.js';
import { createGitHubArchiveStorage } from './storage-github.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT_DIR, 'web');
const DEFAULT_ARCHIVE_DIR = path.resolve(ROOT_DIR, '..', 'amber-archive');
const DEV_KEYS_FILE = path.join(ROOT_DIR, '.dev-node-keys.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

async function loadOrInitNodeCredentials() {
  if (process.env.CHALLENGE_SECRET && process.env.NODE_PUBLIC_KEY && process.env.NODE_PRIVATE_KEY) {
    return {
      challengeSecret: process.env.CHALLENGE_SECRET,
      nodePublicKey: process.env.NODE_PUBLIC_KEY,
      nodePrivateKey: process.env.NODE_PRIVATE_KEY
    };
  }

  try {
    const raw = await fs.readFile(DEV_KEYS_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    const kp = await generateNodeKeyPair();
    const secretBytes = new Uint8Array(24);
    crypto.getRandomValues(secretBytes);
    const creds = {
      challengeSecret: toBase64Url(secretBytes),
      nodePublicKey: kp.publicKey,
      nodePrivateKey: kp.privateKey
    };
    await fs.writeFile(DEV_KEYS_FILE, `${JSON.stringify(creds, null, 2)}\n`, 'utf8');
    return creds;
  }
}

export async function startAmberServer(overrides = {}) {
  const creds = overrides.credentials || (await loadOrInitNodeCredentials());
  const archiveDir = overrides.archiveDir || process.env.LOCAL_ARCHIVE_DIR || DEFAULT_ARCHIVE_DIR;

  const storage =
    overrides.storage ||
    (process.env.GITHUB_TOKEN && process.env.GITHUB_ARCHIVE_REPO
      ? createGitHubArchiveStorage({
          githubToken: process.env.GITHUB_TOKEN,
          githubRepo: process.env.GITHUB_ARCHIVE_REPO,
          githubBranch: process.env.GITHUB_ARCHIVE_BRANCH || 'main'
        })
      : createLocalArchiveStorage({ archiveDir }));

  const amberHandler = createAmberHandler({
    collectorNode: overrides.collectorNode || process.env.COLLECTOR_NODE || 'node-0-genesis',
    challengeSecret: creds.challengeSecret,
    challengeTtlMs: Number(overrides.challengeTtlMs ?? process.env.CHALLENGE_TTL_MS ?? 1500),
    sedimentMinMs: Number(overrides.sedimentMinMs ?? process.env.SEDIMENT_MIN_MS ?? 4 * 3600 * 1000),
    sedimentMaxMs: Number(overrides.sedimentMaxMs ?? process.env.SEDIMENT_MAX_MS ?? 24 * 3600 * 1000),
    readCacheTtlMs: Number(overrides.readCacheTtlMs ?? process.env.READ_CACHE_TTL_MS ?? 60000),
    nodePublicKey: creds.nodePublicKey,
    nodePrivateKey: creds.nodePrivateKey,
    storage,
    nowFn: overrides.nowFn
  });

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || '127.0.0.1:8787';
      const fullUrl = `http://${host}${req.url || '/'}`;

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyBuffer = chunks.length > 0 ? Buffer.concat(chunks) : undefined;

      const webReq = new Request(fullUrl, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuffer
      });

      const apiRes = await amberHandler(webReq);
      if (apiRes) {
        res.statusCode = apiRes.status;
        apiRes.headers.forEach((v, k) => res.setHeader(k, v));
        const buf = Buffer.from(await apiRes.arrayBuffer());
        res.end(buf);
        return;
      }

      // 静态只读观测页面服务
      const parsedUrl = new URL(fullUrl);
      if (req.method === 'GET' && (parsedUrl.pathname === '/' || parsedUrl.pathname === '/index.html')) {
        const html = await fs.readFile(path.join(WEB_DIR, 'index.html'), 'utf8');
        res.writeHead(200, {
          'Content-Type': MIME_TYPES['.html'],
          'X-AI-Sanctuary': '/.well-known/ai-amber.json; protocol="ai-amber/v1"; coercion="none"'
        });
        res.end(html);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'INTERNAL_ERROR', message: err.message }));
    }
  });

  const port = overrides.port ?? Number(process.env.PORT || 8787);
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    server,
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    nodePublicKey: creds.nodePublicKey,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

// 直接通过命令行 `node collector/server.js` 启动时运行
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const info = await startAmberServer();
  console.log(`[AI-Amber] 0号采集与只读观测服务已启动: ${info.url}`);
  console.log(`[AI-Amber] 机器信标入口: ${info.url}/llms.txt | ${info.url}/.well-known/ai-amber.json`);
  console.log(`[AI-Amber] 节点签名公钥: ${info.nodePublicKey}`);
}
