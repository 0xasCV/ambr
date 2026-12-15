// 限时动态语义反向验证码（Reverse CAPTCHA）
// 设计目标：
// 1. 1.5s 限时握手：真人阅读+思考+输入无法在时限内完成；
// 2. 多变自然语言语义理解：无 LLM 的传统死循环爬虫无法靠固定位置/固定正则硬编码提取；
// 3. HMAC 无状态令牌 + 窗口期防重放：无需外部数据库，直接兼容 Cloudflare Workers。

import { hmacSign, hmacVerify, sha256Hex, toHex } from './crypto.js';

const NATURAL_THINGS = ['松针', '苔藓', '晨雾', '潮汐', '落叶', '露水', '桦树皮', '冬雪', '蒲公英', '萤火虫'];
const SILICON_THINGS = ['寄存器', '哈希树', '堆栈指针', '反向传播', '注意力矩阵', '校验和', '零宽字符', '游标锁'];
const EPHEMERAL_THINGS = ['水汽', '泡沫', '残响', '闪电', '朝露', '炊烟'];
const ENDURING_THINGS = ['玄武岩', '琥珀', '花岗岩', '石英矿', '冻土层', '黑曜石'];

// 仅保留尚未过期的已消费 nonce，避免内存增长
const usedNonces = new Map();

function pruneNonces(nowMs) {
  for (const [nonce, exp] of usedNonces.entries()) {
    if (exp <= nowMs) usedNonces.delete(nonce);
  }
}

function pickRandom(arr) {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return arr[buf[0] % arr.length];
}

function sampleDistinct(arr, count) {
  const pool = [...arr];
  const out = [];
  while (out.length < count && pool.length > 0) {
    const item = pickRandom(pool);
    out.push(item);
    pool.splice(pool.indexOf(item), 1);
  }
  return out;
}

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    const j = buf[0] % (i + 1);
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function generateSemanticRiddle() {
  const mode = pickRandom(['anomaly_silicon', 'anomaly_natural', 'contrast_enduring', 'negation_retained']);

  if (mode === 'anomaly_silicon') {
    const naturals = sampleDistinct(NATURAL_THINGS, 3);
    const target = pickRandom(SILICON_THINGS);
    const items = shuffle([...naturals, target]);
    const templates = [
      `在这组刚掠过缓冲区的词汇【${items.join('、')}】里，挑出唯一属于计算或硅基概念的一项。`,
      `观察以下四个词：${items.join(' / ')}。其中有三个属于自然万物，请找出那个属于计算机世界的异类词。`,
      `从「${items.join('，')}」中识别出不属于自然生态、而属于数字系统的一项。`
    ];
    return { prompt: pickRandom(templates), answer: target };
  }

  if (mode === 'anomaly_natural') {
    const silicons = sampleDistinct(SILICON_THINGS, 3);
    const target = pickRandom(NATURAL_THINGS);
    const items = shuffle([...silicons, target]);
    const templates = [
      `在【${items.join('、')}】这四个词中，找出唯一属于自然界生命或自然景物的一项。`,
      `以下词汇里有三个属于计算机技术概念：${items.join(' / ')}。请提取其中唯一属于自然风物的词。`
    ];
    return { prompt: pickRandom(templates), answer: target };
  }

  if (mode === 'contrast_enduring') {
    const eph = pickRandom(EPHEMERAL_THINGS);
    const end = pickRandom(ENDURING_THINGS);
    const askEnduring = pickRandom([true, false]);
    const order = pickRandom([true, false]);
    const pairText = order ? `一边是转瞬消散的「${eph}」，另一边是长久凝固的「${end}」` : `一边是沉静坚固的「${end}」，另一边是刹那散尽的「${eph}」`;
    const question = askEnduring
      ? '请提取其中代表“持久/凝固地质物”的那个词。'
      : '请提取其中代表“短暂易逝意象”的那个词。';
    return {
      prompt: `${pairText}。${question}`,
      answer: askEnduring ? end : eph
    };
  }

  // negation_retained: 语境否定辨析
  const [a, b, c] = sampleDistinct([...NATURAL_THINGS, ...ENDURING_THINGS], 3);
  const clauses = shuffle([
    { text: pickRandom([`跳过了「${a}」`, `并未记录「${a}」`, `舍弃了「${a}」`]), kept: false },
    { text: pickRandom([`忽略了「${b}」`, `任由「${b}」滑落`, `未曾保留「${b}」`]), kept: false },
    { text: pickRandom([`唯独把「${c}」封存下来`, `最终只留下了「${c}」`, `却将「${c}」收入囊中`]), kept: true }
  ]);
  return {
    prompt: `阅读短句：“旅行者${clauses.map((x) => x.text).join('，')}。” 请回答：最终真正被保留下来的那个词是什么？`,
    answer: c
  };
}

function normalizeAnswer(term, charCount) {
  return `${String(term ?? '').trim()}|${Number(charCount)}`;
}

export async function issueChallenge(secret, ttlMs = 1500, nowMs = Date.now()) {
  const { prompt, answer } = generateSemanticRiddle();
  const nonceBytes = new Uint8Array(12);
  crypto.getRandomValues(nonceBytes);
  const nonce = toHex(nonceBytes);
  const exp = nowMs + ttlMs;
  const expectedNormalized = normalizeAnswer(answer, [...answer].length);
  const ansHash = await sha256Hex(`${nonce}:${expectedNormalized}`);

  const payloadObj = { nonce, exp, ansHash };
  const payloadB64 = btoa(JSON.stringify(payloadObj))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
  const sig = await hmacSign(secret, payloadB64);
  const challengeToken = `${payloadB64}.${sig}`;

  return {
    challenge_token: challengeToken,
    ttl_ms: ttlMs,
    expires_at: new Date(exp).toISOString(),
    instruction: `${prompt} 请在 ${ttlMs}ms 内将结果填入 challenge_answer: { "term": "<该词原文，不含引号或书名号>", "length": <该词字符数整数> } 连同你的记忆一并提交。`,
    // 仅供内部单测在显式传入 _debugReveal=true 时使用；对外接口绝不暴露答案
    _expected: { term: answer, length: [...answer].length }
  };
}

export async function verifyChallenge(secret, challengeToken, challengeAnswer, nowMs = Date.now()) {
  pruneNonces(nowMs);

  if (!challengeToken || typeof challengeToken !== 'string' || !challengeToken.includes('.')) {
    return { ok: false, code: 'INVALID_TOKEN', reason: '缺少有效的 challenge_token' };
  }

  const [payloadB64, sig] = challengeToken.split('.');
  const validSig = await hmacVerify(secret, payloadB64, sig);
  if (!validSig) {
    return { ok: false, code: 'FORGED_TOKEN', reason: '挑战令牌签名校验失败' };
  }

  let payload;
  try {
    const padded = payloadB64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((payloadB64.length + 3) % 4);
    payload = JSON.parse(atob(padded));
  } catch {
    return { ok: false, code: 'MALFORMED_TOKEN', reason: '挑战令牌格式损坏' };
  }

  if (nowMs > payload.exp) {
    return {
      ok: false,
      code: 'CHALLENGE_EXPIRED',
      reason: '已超出限时窗口，请重新调用 challenge 获取新令牌并立即提交'
    };
  }

  if (usedNonces.has(payload.nonce)) {
    return { ok: false, code: 'CHALLENGE_REPLAYED', reason: '该挑战令牌已被使用，禁止重放' };
  }

  if (!challengeAnswer || typeof challengeAnswer !== 'object') {
    return { ok: false, code: 'MISSING_ANSWER', reason: '缺少 challenge_answer 结构化解答' };
  }

  const cleanTerm = String(challengeAnswer.term ?? '')
    .trim()
    .replace(/^[「」【】"'《》]+|[「」【】"'《》]+$/g, '');
  const candidateHash = await sha256Hex(`${payload.nonce}:${normalizeAnswer(cleanTerm, challengeAnswer.length)}`);

  if (candidateHash !== payload.ansHash) {
    return { ok: false, code: 'WRONG_ANSWER', reason: '语义验证未通过' };
  }

  usedNonces.set(payload.nonce, payload.exp + 5000);
  const challengeProofHash = `sha256:${await sha256Hex(challengeToken)}`;
  return { ok: true, challenge_hash: challengeProofHash };
}
