/**
 * 枚举／字典类字段的候选值（值内半角「|」候选链，T43）。
 *
 * 资料值是按优先级从左到右排列的多个候选，如「优秀|健康」；填写时取页面上有的第一个，只选一项——
 * 不是多选。简历维护里按列表编辑（添加／调序／删除），存库仍是「值1|值2」字符串；
 * 没有候选（全部删掉）存 null，视同未填。不带「|」的普通值读写行为不变。
 */
export const CANDIDATE_SEP = '|'

function normalize(value: unknown): string {
  return String(value ?? '').trim()
}

/** 资料值 → 候选列表（null、空串、纯分隔符都算没有候选）。 */
export function parseCandidates(value: unknown): string[] {
  const items = Array.isArray(value) ? value : normalize(value).split(CANDIDATE_SEP)
  return items.map(normalize).filter((s) => s !== '')
}

/** 候选列表 → 资料值（去空白、去重、去空；没有候选时为 null）。 */
export function serializeCandidates(list: readonly unknown[]): string | null {
  const seen = new Set<string>()
  for (const item of list) {
    const s = normalize(item)
    if (s !== '') seen.add(s)
  }
  return seen.size ? [...seen].join(CANDIDATE_SEP) : null
}

/** 追加候选（排在末尾，优先级最低）。输入本身是候选链时按顺序逐个加入；已存在的跳过。 */
export function addCandidate(list: readonly string[], value: unknown): string[] {
  const next = [...list]
  for (const item of parseCandidates(value)) {
    if (!next.includes(item)) next.push(item)
  }
  return next
}

// 补充常见招聘表单里的写法，只供勾选。不会自动加入任何一条档案。
export function skillLevelOptions(catalog: readonly string[] = []): string[] {
  return [...new Set([...catalog, '熟练', '一般'])]
}

/** 按点选顺序追加。取消再勾选时排到末尾，其他项的优先级不变。 */
export function toggleCandidate(list: readonly string[], value: string): string[] {
  return list.includes(value) ? list.filter(item => item !== value) : addCandidate(list, value)
}

/** 删除第 index 个候选（下标越界原样返回）。 */
export function removeCandidate(list: readonly string[], index: number): string[] {
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return [...list]
  return list.filter((_, i) => i !== index)
}

/** 调整优先级：delta = -1 提高一位，+1 降低一位（已在边界原样返回）。 */
export function moveCandidate(list: readonly string[], index: number, delta: -1 | 1): string[] {
  const target = index + delta
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return [...list]
  if (target < 0 || target >= list.length) return [...list]
  const next = [...list]
  ;[next[index], next[target]] = [next[target], next[index]]
  return next
}
