// 统一数据结构 —— 依据 docs/adapter-guide.md §1。
// P2.1 相对文档的增量（均为可选展示用字段，不改变既有契约）：
// - ParsedField.current_value：任务书要求，识别"已有值"用于保护展示
// - ParsedField.section：fieldset legend / 重复块标题（§2.2、§2.6 的 section 候选）
// - ParsedField.labelSource：§2 要求"解析器输出必须携带每条信息的来源"
// - ControlInfo.requiredConfidence：§2.5 红星必填为低置信
// - ControlInfo.constraints：§0 注释中的"约束"（maxlength/min/max/step 等，尽力提取）
// P4.1 增量：
// - ControlType 新增自定义控件类型 panel_select / region_cascade / date_panel（§3.1 平台适配行，
//   由 generic 解析器按 data-role / readonly 启发识别，fill/executor 分派到 src/drivers/panel）
// - ParseSummary.missingOnPage：适配器 readCardMissing 附加的「页面显示未填」标签集合
// P4.3 增量：
// - ControlType 新增 search_select（搜索下拉，docs/adapter-guide.md §3.1 平台适配行；
//   识别：input 上溯 .el-autocomplete 或 data-role="autocomplete" 夹具约定，
//   fill/executor 分派到 src/drivers/panel 的 fillAutocomplete）
// P4.5 增量：
// - ControlInfo.probe（ProbeResult）：能力探针结果（src/parser/probe.ts，仅交互式解析后对
//   panel_select / region_cascade 且 options 为空的字段只读探查；docs/pipeline-spec.md §4.2）
// T11 增量（无结构改动：复用既有 constraints 槽）：
// - ControlInfo.constraints.month_only（boolean）：月份日期变体（T29 判据：.el-date-editor 带
//   --month 修饰；无修饰类 + .apply-form-date-now 包裹兼容，docs/pipeline-spec.md §5.2
//   「month 变体」行）——control.type 仍为 date_panel；fill 走月份直填（只收 YYYY-MM），
//   回读按年月相等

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
