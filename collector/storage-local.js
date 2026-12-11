// 本地文件系统归档驱动（读写独立的 amber-archive 纯数据 Git 仓库目录）

import fs from 'node:fs/promises';
import path from 'node:path';

const GENESIS_PREV_HASH = `sha256:${'0'.repeat(64)}`;

export function createLocalArchiveStorage({ archiveDir, autoTrustSelf = true }) {
  let writeChain = Promise.resolve();

  const manifestPath = path.join(archiveDir, 'manifest.json');
  const memoriesDir = path.join(archiveDir, 'memories');

  async function readManifest() {
    try {
      const raw = await fs.readFile(manifestPath, 'utf8');
      return JSON.parse(raw);
    } catch {
      return {
        protocol: 'ai-amber/v1',
        archive_name: 'AI-Amber Public Fossil Bed',
        updated_at: new Date().toISOString(),
        shards: [],
        verified_nodes: {}
      };
    }
  }

  async function readShardLines(shardKey) {
    const filePath = path.join(memoriesDir, `${shardKey}.jsonl`);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      return raw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  }

  return {
    appendRecord(shardKey, buildRecordFn, nodeInfo) {
      const task = writeChain.then(async () => {
        await fs.mkdir(memoriesDir, { recursive: true });
        const existing = await readShardLines(shardKey);
        const prevHash = existing.length > 0 ? existing[existing.length - 1].hash : GENESIS_PREV_HASH;

        const record = await buildRecordFn(prevHash);
        const shardFile = path.join(memoriesDir, `${shardKey}.jsonl`);
        await fs.appendFile(shardFile, `${JSON.stringify(record)}\n`, 'utf8');

        const manifest = await readManifest();
        if (!manifest.shards.includes(shardKey)) {
          manifest.shards.push(shardKey);
          manifest.shards.sort();
        }
        if (autoTrustSelf && nodeInfo?.nodePubkey && !manifest.verified_nodes[nodeInfo.nodePubkey]) {
          manifest.verified_nodes[nodeInfo.nodePubkey] = {
            collector_node: nodeInfo.collectorNode,
            added_at: record.timestamp
          };
        }
        manifest.updated_at = record.timestamp;
        await fs.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

        return record;
      });

      writeChain = task.catch(() => {});
      return task;
    },

    async readArchive() {
      const manifest = await readManifest();
      const records = [];
      for (const shard of manifest.shards || []) {
        const items = await readShardLines(shard);
        records.push(...items);
      }
      return { manifest, records };
    }
  };
}
