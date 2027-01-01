import { http } from './api'

export interface CatalogField {
  key: string
  label: string
  type: string
  aliases?: string[]
  section_aliases?: string[]
  sensitive?: boolean
  required_for_completion?: boolean
}

export interface FieldCatalog {
  catalog_version: string
  sections: { id: string; name: string; repeatable: boolean; fields: CatalogField[] }[]
}

export async function loadCatalog(): Promise<FieldCatalog> {
  const { data } = await http.get<FieldCatalog>('/field-catalog/sections')
  return data
}

// 仅供管理端查找。自动填表的精确匹配和区段判定由后端负责。
export function searchText(field: CatalogField): string {
  return [field.key, field.label, ...(field.aliases ?? []), ...(field.section_aliases ?? [])]
    .join('\n').normalize('NFKC').toLowerCase()
}
