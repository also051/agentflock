// ============================================================
// 本地嵌入服务客户端
//
// 调用 llama.cpp 的 /v1/embeddings（Qwen3-Embedding）。
// 任何失败都返回 null，调用方降级到 FTS5，不影响记忆主流程。
// ============================================================

const BASE_URL = (process.env.AGENT_EMBEDDING_URL ?? 'http://127.0.0.1:8081').replace(/\/+$/, '');
const MODEL = process.env.AGENT_EMBEDDING_MODEL ?? 'qwen3-embedding-4b';
const TIMEOUT_MS = Math.max(500, Number(process.env.AGENT_EMBEDDING_TIMEOUT_MS ?? 3000));
const DISABLED = process.env.AGENT_MEMORY_SEMANTIC === 'off';
/** Qwen3-Embedding 是 instruction-aware：查询加前缀，文档不加 */
const QUERY_PREFIX =
  process.env.AGENT_EMBEDDING_QUERY_PREFIX ??
  'Instruct: Given a memory search query, retrieve relevant passages\nQuery: ';

let warned = false;

export function semanticEnabled(): boolean {
  return !DISABLED;
}

export function embeddingModel(): string {
  return MODEL;
}

/** 批量生成向量；失败返回 null（调用方降级到关键词） */
export async function embedTexts(
  texts: string[],
  options: { query?: boolean } = {},
): Promise<Float32Array[] | null> {
  if (!semanticEnabled() || texts.length === 0) return null;
  const input = options.query ? texts.map((text) => `${QUERY_PREFIX}${text}`) : texts;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE_URL}/v1/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input, model: MODEL }),
      signal: controller.signal,
    });
    if (!res.ok) {
      if (!warned) {
        warned = true;
        console.warn(`[embeddings] 服务返回 ${res.status}，已降级为关键词检索`);
      }
      return null;
    }
    const json = (await res.json()) as { data?: Array<{ embedding: number[] }> };
    if (!Array.isArray(json.data)) return null;
    return json.data.map((item) => Float32Array.from(item.embedding));
  } catch (err) {
    if (!warned) {
      warned = true;
      console.warn(
        '[embeddings] 不可用，已降级为关键词检索：',
        err instanceof Error ? err.message : String(err),
      );
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 点积（Qwen3-Embedding 已做 L2 归一化，等价余弦相似度） */
export function cosine(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  for (let index = 0; index < length; index += 1) dot += a[index] * b[index];
  return dot;
}

/** Float32Array → 可存入 SQLite BLOB 的 Buffer（复制，避免共享内存） */
export function toBuffer(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer.slice(vector.byteOffset, vector.byteOffset + vector.byteLength));
}

/** SQLite BLOB → Float32Array（复制，避免引用 Buffer 内存） */
export function fromBuffer(buffer: Uint8Array): Float32Array {
  return new Float32Array(
    buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  );
}
