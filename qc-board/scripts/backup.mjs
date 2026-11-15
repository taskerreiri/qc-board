// 使い方: npm run backup [-- 保存先 [世代数]]  (= node --env-file-if-exists=.env --import tsx scripts/backup.mjs [保存先] [世代数])
// 保存先は 引数 > QC_BACKUP_DIR > backups、世代数は 引数 > QC_BACKUP_KEEP > 14。.env を読むので、常駐と同じ QC_DATA_DIR・QC_BACKUP_DIR を使う。
// data/(環境変数 QC_DATA_DIR)を <保存先>/<日時>/ にコピーし(data/secret は除く。data/client-key は入る)、古い世代を削除する。サーバー稼働中でも実行可。
// 保存先はこの PC のローカルのフォルダにする(図面は端末の外へ出さない。共有フォルダ・同期フォルダにしない)。
import { backup } from '../server/src/maintenance.ts'
import { resolve } from 'node:path'

const dataDir = resolve(process.env.QC_DATA_DIR ?? 'data')
const dest = resolve(process.argv[2] ?? process.env.QC_BACKUP_DIR ?? 'backups')
const keep = Number(process.argv[3] ?? process.env.QC_BACKUP_KEEP ?? 14)
const out = await backup(dataDir, dest, keep)
console.log(`バックアップ: ${out}(${keep} 世代保持)`)
