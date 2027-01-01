// P3.1 档案 JSON 导入/导出的浏览器侧工具：下载导出文件、解析导入文件、报告类型定义。
import { profileIoApi } from './api'

// 导出格式（与后端 GET /profiles/{id}/export 一致）：键一律为完整 field_key
export interface ProfileExportData {
  format: string
  format_version: number
  catalog_version: string
  name: string
  basics: Record<string, unknown>
  intention: Record<string, unknown>
  records: Array<{ section: string; sort_order: number; content: Record<string, unknown> }>
}

// 导入差异报告（dry_run=true 的返回，POST /profiles/import）
export interface ImportDiffReport {
  unknown_keys: string[]
  type_issues: string[]
  will_create_records: number
  will_update_records: number
  catalog_version_mismatch?: boolean
}

// 正式导入结果（dry_run=false 的返回）
export interface ImportApplyResult {
  profile_id: string
  name: string
  mode: 'create_new' | 'merge'
  created_records: number
  updated_records: number
  skipped_unknown_keys?: string[]
  skipped_type_issues?: string[]
}

// 缺失清单（GET /profiles/{id}/missing）
export interface MissingItem {
  key: string
  label: string
}
export interface MissingReport {
  sections: Array<{ id: string; name: string; missing: MissingItem[] }>
}

// 下载档案导出 JSON：fetch（blob）→ a[download] 触发保存
export async function downloadProfile(id: string, name?: string): Promise<void> {
  const res = await profileIoApi.export(id)
  const blob = new Blob([res.data as BlobPart], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${(name || id).replace(/[\\/:*?"<>|]/g, '_')}.json`
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

// 读用户选择的 JSON 文件为对象（FileReader，不经过网络上传）
export function parseFile(file: File): Promise<object> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      try {
        resolve(JSON.parse(String(reader.result)) as object)
      } catch {
        reject(new Error('文件内容不是合法 JSON'))
      }
    }
    reader.onerror = () => reject(new Error('文件读取失败'))
    reader.readAsText(file, 'utf-8')
  })
}
