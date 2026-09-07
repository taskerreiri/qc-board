/**
 * 画像ファイルの種類をバイト列(マジックナンバー)から判定する。
 *
 * なぜ必要か: アップロード名の拡張子も Content-Type ヘッダも、送る側が自由に決められる。
 * とくに SVG は「画像」でありながら中にスクリプトを書けるため、拡張子や申告を信じて
 * image/svg+xml として配信すると同一オリジンでスクリプトが動く(蓄積型 XSS)。
 * そこで、受け入れも配信も「実際の中身」だけで判断する。
 *
 * 許可するのはキャンバスが描画できるラスタ画像 4 種のみ。
 * PDF はクライアント側で PNG に変換してから送られてくる(client/src/canvas/pdf.ts)ので、
 * サーバーが PDF を受け取ることはない。
 */

export type ImageMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'

const startsWith = (buf: Buffer, bytes: number[], offset = 0): boolean => {
  if (buf.length < offset + bytes.length) return false
  for (let i = 0; i < bytes.length; i++) if (buf[offset + i] !== bytes[i]) return false
  return true
}

/**
 * 中身から画像形式を判定する。判定できなければ null(= 受け入れない)。
 */
export function detectImageMime(buf: Buffer): ImageMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  // JPEG: FF D8 FF
  if (startsWith(buf, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  // GIF: "GIF87a" / "GIF89a"
  if (startsWith(buf, [0x47, 0x49, 0x46, 0x38]) && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) {
    return 'image/gif'
  }
  // WebP: "RIFF" .... "WEBP"
  if (startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp'
  return null
}

export const ALLOWED_IMAGE_TYPES = 'PNG / JPEG / GIF / WebP'
