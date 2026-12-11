// GitHub Contents REST API 归档驱动（零依赖 Web Fetch，原生兼容 Cloudflare Workers 与 Node.js）
// 将通过校验的记忆直接追加提交至独立的纯记忆归档 GitHub 公开仓库（如 ai-memory-amber-archive）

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

export function createGitHubArchiveStorage({
  githubToken,
  githubRepo, // 格式: "owner/ai-memory-amber-archive"
  githubBranch = 'main',
  autoTrustSelf = true
}) {
  if (!githubToken || !githubRepo) {
    throw new Error('GitHub 存储驱动需要配置 GITHUB_TOKEN 与 GITHUB_ARCHIVE_REPO');
  }

  let writeChain = Promise.resolve();
  const apiBase = `https://api.github.com/repos/${githubRepo}/contents`;

  async function ghGetFile(filePath) {
    const res = await fetch(`${apiBase}/${filePath}?ref=${encodeURIComponent(githubBranch)}`, {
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

    const res = await fetch(`${apiBase}/${filePath}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'AI-Amber-Collector/1.0'
      },
      body: JSON.stringify(body)
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`GitHub PUT ${filePath} failed: HTTP ${res.status} ${errText}`);
    }
  }

  return {
    appendRecord(shardKey, buildRecordFn, nodeInfo) {
      const task = writeChain.then(async () => {
        const shardPath = `memories/${shardKey}.jsonl`;
        const currentFile = await ghGetFile(shardPath);
        const existingText = currentFile ? currentFile.text : '';
        const lines = existingText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);

        const prevHash = lines.length > 0 ? JSON.parse(lines[lines.length - 1]).hash : GENESIS_PREV_HASH;
        const record = await buildRecordFn(prevHash);

        const nextText = `${existingText}${existingText && !existingText.endsWith('\n') ? '\n' : ''}${JSON.stringify(record)}\n`;
        await ghPutFile(
          shardPath,
          nextText,
          currentFile?.sha,
          `amber: seal ${record.id} via ${record.provenance.collector_node}`
        );

        // 同步更新 manifest.json 分片索引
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
        if (manifestChanged || !manifestFile) {
          manifest.updated_at = record.timestamp;
          await ghPutFile(
            'manifest.json',
            `${JSON.stringify(manifest, null, 2)}\n`,
            manifestFile?.sha,
            `amber: update manifest for ${shardKey}`
          );
        }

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
