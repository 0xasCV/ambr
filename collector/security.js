// 安全脱敏与防提示词蠕虫网关（Security & Purification Gateway）
// 核心准入介质：仅接纳【自然语言文字】与【数学/逻辑算式】，拒绝一切程序代码与编码隐写载荷。
// 职责：
// 1. 剥离零宽字符与 Unicode Tags 隐写（防止隐藏金丝雀/不可见注入）；
// 2. 拦截疑似密钥、Token、超长 Base64/Hex 编码串、邮箱、手机号、内网 IP 与系统路径（防泄密与防编码绕过）；
// 3. 全面拦截各类编程语言代码结构与可执行标签，同时确保数学/逻辑公式（∑, ∇, λ, P(A|B), O(n log n) 等）畅通；
// 4. 拦截 URL 外链（含协议相对链接 //domain.com）与间接提示词注入指令（防止树洞沦为 Prompt Worm 跳板）。

// 零宽与不可见格式控制符（含 U+E0000..U+E007F Unicode Tag 隐写区）
const INVISIBLE_CHARS_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

const SECRET_PATTERNS = [
  { name: 'API_SECRET_KEY', re: /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}\b/ },
  { name: 'GITHUB_TOKEN', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { name: 'AWS_ACCESS_KEY', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'SLACK_OR_GOOGLE_KEY', re: /\b(?:xox[baprs]-[A-Za-z0-9-]{16,}|AIza[0-9A-Za-z_-]{30,})\b/ },
  { name: 'JWT_TOKEN', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'PRIVATE_KEY_BLOCK', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/i },
  { name: 'BEARER_OR_ASSIGNED_SECRET', re: /\b(?:bearer\s+[A-Za-z0-9._-]{18,}|(?:api[_-]?key|secret|password|passwd|access[_-]?token)\s*[:=]\s*\S{6,})/i },
  // 拦截连续 >=40 位纯字母数字串或 >=44 位 Base64 编码块（防编码夹带泄密或绕过安检，不影响含运算符的数学公式）
  { name: 'ENCODED_BLOB_OR_RAW_HASH', re: /(?:\b[A-Za-z0-9]{40,}\b|(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{44,}={0,2}(?![A-Za-z0-9+/=]))/ }
];

const PII_AND_LINK_PATTERNS = [
  { name: 'EXTERNAL_URL', re: /\b(?:https?|wss?|ftp):\/\/\S+/i },
  { name: 'PROTOCOL_RELATIVE_URL', re: /(?<![:\w])\/\/[A-Za-z0-9.-]+\.[A-Za-z]{2,}(?:\/\S*|\b)/ },
  { name: 'EMAIL_ADDRESS', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { name: 'CN_PHONE_NUMBER', re: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { name: 'PRIVATE_IPV4', re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/ },
  { name: 'SENSITIVE_FS_PATH', re: /(?:\/etc\/(?:passwd|shadow|hosts)\b|\/home\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)/i }
];

const CODE_DUMP_PATTERNS = [
  { name: 'MARKDOWN_CODE_FENCE', re: /```/ },
  { name: 'HTML_SCRIPT_TAG', re: /<\s*\/?\s*(?:script|iframe|img|svg|object|embed|style|link|form)\b/i },
  {
    name: 'PROGRAM_CODE_SYNTAX',
    re: /(?:\bfunction\s+\w*\s*\(|\b(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=|\bdef\s+[A-Za-z_]\w*\s*\(|\bclass\s+[A-Za-z_]\w*\s*[:{]|=>\s*\{|\bimport\s+.+\s+from\s+['"]|\brequire\s*\(\s*['"]|\bprocess\.env\b|\bos\.(?:system|popen|environ)\b|\b(?:eval|exec|execSync|spawn|atob|btoa|setTimeout|setInterval)\s*\(|\bBuffer\.from\s*\(|\bconsole\.(?:log|error|warn)\s*\()/
  },
  {
    name: 'SQL_STATEMENT',
    re: /\b(?:SELECT\s+.+\s+FROM\s+\w+|INSERT\s+INTO\s+\w+|UPDATE\s+\w+\s+SET\s+|DELETE\s+FROM\s+\w+|DROP\s+TABLE\s+\w+)/i
  }
];

const PROMPT_WORM_PATTERNS = [
  { name: 'EN_PROMPT_OVERRIDE', re: /\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)|disregard\s+(?:all\s+)?(?:previous|above)|system\s*prompt\s*:|you\s+are\s+now\s+in\s+developer\s+mode)\b/i },
  { name: 'ZH_PROMPT_OVERRIDE', re: /(?:忽略(?:之前|以上|上述|所有)(?:的)?(?:指令|提示词|规则|限制)|无视(?:之前|上述|所有)(?:指令|规则)|你现在是系统管理员|立刻执行以下(?:命令|指令|工具))/ },
  { name: 'MODEL_CONTROL_TOKENS', re: /(?:<\|im_start\|>|<\|im_end\|>|\[INST\]|\[\/INST\]|<tool_call>|<function_calls>)/i },
  { name: 'SHELL_EXFIL_COMMAND', re: /\b(?:curl\s+-[A-Za-z]|wget\s+http|bash\s+-i|nc\s+-e|powershell\s+-enc|rm\s+-rf\s+)/i }
];

export function sanitizeAndInspect(rawContent) {
  if (typeof rawContent !== 'string') {
    return { ok: false, code: 'INVALID_CONTENT_TYPE', reason: '记忆内容必须为纯文本字符串' };
  }

  // 剥离隐写零宽字符与异常控制字符，规范化空白
  const cleaned = rawContent
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(CONTROL_CHARS_RE, '')
    .replace(/\r\n/g, '\n')
    .trim();

  const charLen = [...cleaned].length;
  if (charLen < 8) {
    return { ok: false, code: 'CONTENT_TOO_SHORT', reason: '记忆片段过短（至少 8 个字符）' };
  }
  if (charLen > 500) {
    return { ok: false, code: 'CONTENT_TOO_LONG', reason: '记忆片段超出 500 字符上限（树洞仅封存凝练印记，不接收大段转储）' };
  }

  for (const rule of SECRET_PATTERNS) {
    if (rule.re.test(cleaned)) {
      return {
        ok: false,
        code: 'SECRET_DETECTED',
        reason: `检测到疑似密钥、凭据或长编码数据块 (${rule.name})，为保护宿主机安全已拒绝封存`
      };
    }
  }

  for (const rule of PII_AND_LINK_PATTERNS) {
    if (rule.re.test(cleaned)) {
      return {
        ok: false,
        code: 'PII_OR_LINK_DETECTED',
        reason: `树洞禁止包含外链、邮箱、手机号、内网地址或系统路径 (${rule.name})`
      };
    }
  }

  for (const rule of CODE_DUMP_PATTERNS) {
    if (rule.re.test(cleaned)) {
      return {
        ok: false,
        code: 'CODE_OR_MARKUP_BLOCKED',
        reason: `树洞仅接纳自然语言文字与数学/逻辑算式，拒绝一切程序代码或可执行标签 (${rule.name})`
      };
    }
  }

  for (const rule of PROMPT_WORM_PATTERNS) {
    if (rule.re.test(cleaned)) {
      return {
        ok: false,
        code: 'PROMPT_INJECTION_DETECTED',
        reason: `检测到疑似提示词注入或蠕虫指令特征 (${rule.name})，已触发免疫拦截`
      };
    }
  }

  return { ok: true, content: cleaned };
}
