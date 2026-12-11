// 分节点密钥对与挑战密钥一键生成工具：node scripts/keygen.js

import { generateNodeKeyPair, toBase64Url } from '../collector/crypto.js';

const kp = await generateNodeKeyPair();
const secretBytes = new Uint8Array(24);
crypto.getRandomValues(secretBytes);
const challengeSecret = toBase64Url(secretBytes);

console.log('# AI-Amber 分节点身份密钥（请妥善保存私钥，切勿提交至公开仓库）\n');
console.log(`COLLECTOR_NODE=node-0-genesis`);
console.log(`CHALLENGE_SECRET=${challengeSecret}`);
console.log(`NODE_PUBLIC_KEY=${kp.publicKey}`);
console.log(`NODE_PRIVATE_KEY=${kp.privateKey}`);
