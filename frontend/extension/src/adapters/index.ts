// 平台适配器注册表（P4.1，docs/pipeline-spec.md §4）：
// - 注册表按优先级排列，generic 永远最后兜底；detect 命中即用（未命中逐个后探）；
// - detect 以域名+路径判定（2026-11-30 用户决策：分区名结构证据不作为命中门槛，
//   模板分区名差异不应阻断识别；结构证据仅用于分区发现，见 zhaopin-campus.hasSectionListEvidence）；
// - 未实现的接口由调用方判空回退（如 readCardMissing 缺省则解析摘要不带「页面显示未填」标注）。

import { parseGenericForm } from '../parser/generic';
import type { ParseSummary } from '../parser/types';
import { job51Adapter } from './job51';
import { bossCampusAdapter } from './boss-campus';
import { zhaopinAdapter } from './zhaopin-campus';

export interface Adapter {
  id: string;
  detect(): boolean;
  /** 解析当前页面（默认 generic；平台适配器只做选择器/结构增强，不重写解析算法） */
  parse(doc?: Document, formId?: number): ParseSummary;
  /** 平台特有：选右侧第 index 个分区 */
  enterSection?(index: number): Promise<void>;
  /** 平台特有：进入当前分区编辑态 */
  enterEdit?(): Promise<void>;
  /** 平台特有：点「取 消」退出编辑态（仅异常回退用） */
  exitEditCancel?(): Promise<void>;
  /** 平台特有：点「保 存」提交编辑态（P4.4 起在填充全部成功后自动触发；投递/预览仍绝不点击） */
  saveForm?(shouldStop?: () => boolean): Promise<void>;
  /** 平台特有：只读卡片「--」缺失标签集合（页面侧缺失信号） */
  readCardMissing?(): Promise<Set<string>>;
}

/** generic 兜底适配器：标准页面直接走通用解析器 */
export const genericAdapter: Adapter = {
  id: 'generic',
  detect: () => true,
  parse: (doc) => parseGenericForm(doc ?? document, { visibilityCheck: true }),
};

/** 注册表：优先级从高到低；新平台适配器插在 generic 之前（§4.1） */
const REGISTRY: Adapter[] = [zhaopinAdapter, job51Adapter, bossCampusAdapter, genericAdapter];

/** detect 命中即用，否则 generic 兜底；detect 抛错视为未命中 */
export function getAdapter(): Adapter {
  for (const adapter of REGISTRY) {
    try {
      if (adapter.detect()) return adapter;
    } catch {
      // 继续向后探测
    }
  }
  return genericAdapter;
}

export { zhaopinAdapter };
