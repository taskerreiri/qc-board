/**
 * clientKey(受付の作成を送り直しても二重にしない鍵)の HMAC の鍵。data/client-key に 32 バイトの乱数(16 進)を置く。
 * 初めての起動で作り(mode 0600)、変えない。Cookie の署名鍵 data/secret とは別の物で、data/secret と違ってバックアップに入る。
 * 失う・作り直すと clientKey が変わり、送信待ちのカードが gembase に二重に作られうる(バックアップから data/ ごと戻す)。
 */
import { join } from 'node:path'
import { loadOrCreateSecret } from '../auth'

export const CLIENT_KEY_FILE = 'client-key'

export async function loadClientKey(dataDir: string): Promise<Buffer> {
  return Buffer.from(await loadOrCreateSecret(join(dataDir, CLIENT_KEY_FILE)), 'utf8')
}
