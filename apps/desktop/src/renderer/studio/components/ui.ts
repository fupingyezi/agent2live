/** 合并可选类名，供 Studio 组合组件共享。 */
export function cx(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ')
}
