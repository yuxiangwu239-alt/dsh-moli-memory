/**
 * 茉莉记忆 · 统一日志
 * 红线5：任何降级必须记警告，禁止静默吞错。
 */
const TAG = '[dsh-moli-memory]'

export const logger = {
  info: (...args) => console.log(TAG, ...args),
  warn: (...args) => console.warn(TAG, ...args),
  error: (...args) => console.error(TAG, ...args),
}
