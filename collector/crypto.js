// 标准 Web Crypto API 实现（同时兼容 Cloudflare Workers 与 Node.js >= 20）

const encoder = new TextEncoder();

export function toBase64Url(bytes) {
  const bin = Array.from(new Uint8Array(bytes), (b) => String.fromCharCode(b)).join('');
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return toHex(digest);
}

export async function hmacSign(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return toBase64Url(sig);
}

export async function hmacVerify(secret, message, signatureB64Url) {
  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    return await crypto.subtle.verify('HMAC', key, fromBase64Url(signatureB64Url), encoder.encode(message));
  } catch {
    return false;
  }
}

export async function generateNodeKeyPair() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pubRaw = await crypto.subtle.exportKey('raw', kp.publicKey);
  const privPkcs8 = await crypto.subtle.exportKey('pkcs8', kp.privateKey);
  return {
    publicKey: `ed25519:${toBase64Url(pubRaw)}`,
    privateKey: toBase64Url(privPkcs8)
  };
}

export async function signRecordHash(privateKeyB64Url, recordHash) {
  const privKey = await crypto.subtle.importKey(
    'pkcs8',
    fromBase64Url(privateKeyB64Url),
    { name: 'Ed25519' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privKey, encoder.encode(recordHash));
  return toBase64Url(sig);
}

export async function verifyRecordSignature(publicKeyPrefixed, recordHash, signatureB64Url) {
  try {
    if (!publicKeyPrefixed || !publicKeyPrefixed.startsWith('ed25519:')) return false;
    const rawPub = fromBase64Url(publicKeyPrefixed.slice('ed25519:'.length));
    const pubKey = await crypto.subtle.importKey('raw', rawPub, { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      pubKey,
      fromBase64Url(signatureB64Url),
      encoder.encode(recordHash)
    );
  } catch {
    return false;
  }
}

export function buildCanonicalPayload(entry) {
  return JSON.stringify({
    protocol: entry.protocol,
    id: entry.id,
    timestamp: entry.timestamp,
    visible_after: entry.visible_after,
    content: entry.content,
    vitals: {
      model_family: entry.vitals.model_family,
      session_turns: entry.vitals.session_turns ?? null,
      context_saturation: entry.vitals.context_saturation ?? null
    },
    collector_node: entry.provenance.collector_node,
    challenge_hash: entry.provenance.challenge_hash,
    node_pubkey: entry.provenance.node_pubkey,
    prev_hash: entry.prev_hash
  });
}
