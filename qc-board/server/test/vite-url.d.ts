// useImageImport から pdf.ts(vite の ?url 取り込み)を読む試験のための宣言。server の tsc は vite の型を読まない
declare module '*?url' {
  const url: string
  export default url
}
