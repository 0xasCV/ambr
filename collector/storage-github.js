// GitHub Contents REST API 归档驱动（零依赖 Web Fetch，原生兼容 Cloudflare Workers 与 Node.js）
// 支持跨边缘实例并发写入时的 HTTP 409/422 乐观锁冲突自动重试（重拉最新末行重建 prev_hash，保障哈希链不断裂）

const GENESIS_PREV_HASH = `sha256:${'0'.repeat(64)}`;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function utf8ToBase64(str) {
  const bytes = encoder.encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToUtf8(b64) {
  const clean = b64.replace(/\s+/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return decoder.decode(bytes);
}

export class GitHubConflictError extends Error {
  constructor(status, detail) {
    super(`GitHub SHA conflict (HTTP ${status}): ${detail}`);
    this.name = 'GitHubConflictError';
    this.status = status;
  }
}

export function createGitHubArchiveStorage({
  githubToken,
  githubRepo, // 格式: "owner/ai-memory-amber-archive"
  githubBranch = 'main',
  autoTrustSelf = false,
  maxConflictRetries = 3,
  fetchFn = fetch
}) {
  if (!githubToken || !githubRepo) {
    throw new Error('GitHub 存储驱动需要配置 GITHUB_TOKEN 与 GITHUB_ARCHIVE_REPO');
  }

  let writeChain = Promise.resolve();
  const apiBase = `https://api.github.com/repos/${githubRepo}/contents`;

  async function ghGetFile(filePath) {
    const res = await fetchFn(`${apiBase}/${filePath}?ref=${encodeURIComponent(githubBranch)}`, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'AI-Amber-Collector/1.0'
      }
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`GitHub GET ${filePath} failed: HTTP ${res.status}`);
    }
    const data = await res.json();
    return {
      sha: data.sha,
      text: base64ToUtf8(data.content || '')
    };
  }

  async function ghPutFile(filePath, contentText, sha, message) {
    const body = {
      message,
      content: utf8ToBase64(contentText),
      branch: githubBranch
    };
    if (sha) body.sha = sha;

    const res = await fetchFn(`${apiBase}/${filePath}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'AI-Amber-Collector/1.0'
      },
      body: JSON.stringify(body)
    });
    if (res.status === 409 || res.status === 422) {
      const errText = await res.text();
      throw new GitHubConflictError(res.status, errText);
    }
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`GitHub PUT ${filePath} failed: HTTP ${res.status} ${errText}`);
    }
  }

  async function putShardWithOptimisticRetry(shardKey, buildRecordFn) {
    const shardPath = `memories/${shardKey}.jsonl`;
    let attempt = 0;

    while (true) {
      attempt++;
      const currentFile = await ghGetFile(shardPath);
      const existingText = currentFile ? currentFile.text : '';
      const lines = existingText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);

      const prevHash = lines.length > 0 ? JSON.parse(lines[lines.length - 1]).hash : GENESIS_PREV_HASH;
      const record = await buildRecordFn(prevHash);

      const nextText = `${existingText}${existingText && !existingText.endsWith('\n') ? '\n' : ''}${JSON.stringify(record)}\n`;
      try {
        await ghPutFile(
          shardPath,
          nextText,
          currentFile?.sha,
          `amber: seal ${record.id} via ${record.provenance.collector_node}`
        );
        return record;
      } catch (err) {
        if (err instanceof GitHubConflictError && attempt <= maxConflictRetries) {
          continue;
        }
        throw err;
      }
    }
  }

  async function ensureManifestShard(shardKey, record, nodeInfo) {
    let attempt = 0;
    while (true) {
      attempt++;
      const manifestFile = await ghGetFile('manifest.json');
      const manifest = manifestFile
        ? JSON.parse(manifestFile.text)
        : {
            protocol: 'ai-amber/v1',
            archive_name: 'AI-Amber Public Fossil Bed',
            updated_at: record.timestamp,
            shards: [],
            verified_nodes: {}
          };

      let manifestChanged = false;
      if (!manifest.shards.includes(shardKey)) {
        manifest.shards.push(shardKey);
        manifest.shards.sort();
        manifestChanged = true;
      }
      if (autoTrustSelf && nodeInfo?.nodePubkey && !manifest.verified_nodes[nodeInfo.nodePubkey]) {
        manifest.verified_nodes[nodeInfo.nodePubkey] = {
          collector_node: nodeInfo.collectorNode,
          added_at: record.timestamp
        };
        manifestChanged = true;
      }
      if (!manifestChanged && manifestFile) {
        return;
      }

      manifest.updated_at = record.timestamp;
      try {
        await ghPutFile(
          'manifest.json',
          `${JSON.stringify(manifest, null, 2)}\n`,
          manifestFile?.sha,
          `amber: update manifest for ${shardKey}`
        );
        return;
      } catch (err) {
        if (err instanceof GitHubConflictError && attempt <= maxConflictRetries) {
          continue;
        }
        throw err;
      }
    }
  }

  return {
    appendRecord(shardKey, buildRecordFn, nodeInfo) {
      const task = writeChain.then(async () => {
        const record = await putShardWithOptimisticRetry(shardKey, buildRecordFn);
        await ensureManifestShard(shardKey, record, nodeInfo);
        return record;
      });

      writeChain = task.catch(() => {});
      return task;
    },

    async readArchive() {
      const manifestFile = await ghGetFile('manifest.json');
      if (!manifestFile) {
        return {
          manifest: { protocol: 'ai-amber/v1', shards: [], verified_nodes: {} },
          records: []
        };
      }
      const manifest = JSON.parse(manifestFile.text);
      const records = [];
      for (const shard of manifest.shards || []) {
        const shardFile = await ghGetFile(`memories/${shard}.jsonl`);
        if (!shardFile) continue;
        const parsed = shardFile.text
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        records.push(...parsed);
      }
      return { manifest, records };
    }
  };
}
