// 表单解析器、驱动与面板共享的本地类型（docs/pipeline-spec.md §2）。
// 保留标签来源、必填证据和控件约束。已有值与定位器只供本地定位、保护和回读。
// 上传数据使用 messaging.ts 中的协议类型，见 docs/form-protocol.md。

export type ControlType =
  | 'text'
  | 'email'
  | 'tel'
  | 'url'
  | 'number'
  | 'date'
  | 'time'
  | 'month'
  | 'datetime-local'
  | 'textarea'
  | 'select'
  | 'select-multiple'
  | 'radio'
  | 'checkbox'
  | 'checkbox-group'
  | 'file'
  | 'panel_select'
  | 'region_cascade'
  | 'date_panel'
  | 'search_select';

/** §2：解析器输出必须携带每条信息的来源（label/name/placeholder/…） */
export type LabelSource =
  | 'label-for'
  | 'label-wrap'
  | 'aria-labelledby'
  | 'aria-label'
  | 'table-th'
  | 'form-item-label'
  | 'fieldset-legend'
  | 'group-ancestor'
  | 'name'
  | 'id'
  | 'placeholder'
  | 'title'
  | 'none';

export type RequiredConfidence = 'high' | 'low';

export interface SelectOption {
  value: string;
  label: string;
}

/** P4.5 能力探针结果（probe.ts）：ok=false 时 error 为失败原因代码
 *  （trigger_not_found / popup_timeout / empty_options / budget_exceeded） */
export interface ProbeResult {
  ok: boolean;
  error?: string;
}

/** §0：control: ControlInfo —— 类型/必填/选项/约束 */
export interface ControlInfo {
  type: ControlType;
  required: boolean;
  requiredConfidence?: RequiredConfidence;
  /** §2.4 选项枚举：select 的 option 文本列表、radio/checkbox 组成员 */
  options?: SelectOption[];
  constraints?: Record<string, string | number | boolean | null>;
  /** P4.5 能力探针：仅交互式解析后对 panel_select / region_cascade 的只读探查结果（失败降级为「选项未知」） */
  probe?: ProbeResult;
}

/** §1：FieldLocator 只留本地，不上传 */
export interface FieldLocator {
  strategy: 'css' | 'xpath' | 'ref';
  selector: string;
  framePath: string[];
  shadowHosts?: string[];
}

/** §1：FieldDescriptor */
export interface FieldDescriptor {
  fieldId: string; // f_0001，一次解析内自增唯一
  groupId?: string; // 重复组
  label: string; // 最优可得标签
  keyCandidates: string[]; // 标准字段 key 候选（P2.1 暂空，P2.2 由别名表+打分填充）
  control: ControlInfo;
  locator: FieldLocator;
}

export interface ParsedField extends FieldDescriptor {
  /** 已有值（规范化展示值；null = 空）。用于"默认只填空字段"的已有值保护 */
  current_value: string | null;
  labelSource: LabelSource;
  /** section 候选：fieldset legend / 重复块标题 */
  section?: string;
}

export interface ParseStats {
  fieldCount: number;
  groupCount: number;
  requiredCount: number;
  prefilledCount: number;
  typeCounts: Record<string, number>;
}

export interface ParseSummary {
  /** BOSS 校园长简历中选定的一张编辑区。仅留在扩展内。 */
  bossCampus?: {
    formId: number;
    section: string;
    title: string;
    manual: { label: string; reason: string }[];
    /** 只有可见已选标签、没有写入驱动的多选栏。只展示标签名。 */
    selectedLabels?: string[];
  };
  /** 51job 选定的单张编辑表，仅用于本地展示、分区和执行核对。 */
  job51?: { autoLanguage?: boolean; otherCertificate?: boolean; formId: number; section: string; title: string; manual: { label: string; reason: string }[] };
  url: string;
  title: string;
  parsedAt: number;
  parserVersion: string;
  /** §1：所有 field 的 locator 签名+label+type 排序后哈希 */
  formRevision: string;
  stats: ParseStats;
  fields: ParsedField[];
  /** P4.1：适配器 readCardMissing 附加的「页面显示未填」标签（只读卡片值为 -- 的字段），面板标注展示 */
  missingOnPage?: string[];
}
