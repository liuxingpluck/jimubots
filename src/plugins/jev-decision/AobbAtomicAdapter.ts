/**
 * Layer 2 — 纯原子 AOBB 浏览器适配器（`AobbAtomicAdapter.ts`）：
 * 1. 零 AI 逻辑：不组装任何 LLM 提示词、不依赖任何推理模型，仅负责与本机 AOBB 控制面（`http://127.0.0.1:30098`）
 *    及已运行实例的本机 CDP 端口通信；
 * 2. 严守 AOBB 安全策略：仅操作白名单允许的已运行实例（如 `profile-us-west`、`profile-us-east`、`profile-direct`），
 *    绝不拉起新浏览器（禁调 `/ensure`）、绝不关闭已开浏览器、绝不回退 Playwright/Puppeteer；
 * 3. 三大纯原子能力：
 *    - `listInstancesAndTabs`：返回省 Token 的多浏览器实例与已开标签页紧凑快照；
 *    - `observeActivePage`：蒸馏页面快照 + 提取带标签原子选项（`A`/`B`/`C`...）+ S0 人工门禁确定性检测；
 *    - `executeAtomicAction`：执行单步原子动作（`click` / `input` / `scroll` / `switch_tab` / `navigate` / `wait`），
 *      在 `mode === 'readonly'` 时硬拦截一切写操作、输入、支付、登录与高危动作。
 */
import * as perfHooks from 'node:perf_hooks';
import * as checks from '../../utils/Checks.ts';
import * as netProxy from '../../utils/NetProxy.ts';
import * as security from '../../utils/Security.ts';
import * as fastDecisionMod from '../collab/FastDecision.ts';
import type { ChoiceRiskLevel } from './JevChoiceEngine.ts';

/** 默认本机 AOBB 控制端口基地址（SEC-05 明确放行 30098）。 */
export const DEFAULT_AOBB_BASE_URL = 'http://127.0.0.1:30098';

/** 文档推荐的常规授权 AOBB 实例配置名示例清单（运行期仍须由调用方/配置显式授权）。 */
export const RECOMMENDED_ALLOWED_AOBB_PROFILES = [
  'profile-us-west',
  'profile-us-east',
  'profile-direct',
] as const;

/** 允许执行的原子浏览器动作类型。 */
export type AobbAtomicActionType =
  | 'click'
  | 'input'
  | 'scroll'
  | 'switch_tab'
  | 'navigate'
  | 'wait';

/** 执行层安全模式（readonly 强制禁写/禁敏感；interactive 允许可撤销写操作但仍受 S0 门禁保护）。 */
export type AobbExecutionMode = 'readonly' | 'interactive';

/** S0 确定性人工门禁触发原因编码。 */
export type AobbHumanGateReason =
  | 'captcha_verification'
  | 'google_reauth'
  | 'login_authentication'
  | 'payment_checkout'
  | 'high_risk_irreversible_action';

/** S0 确定性人工门禁命中结果。 */
export interface AobbHumanGateMatch {
  readonly gateReason: AobbHumanGateReason;    /** 命中原因编码 */
  readonly reason: string;                     /** 简明中文门禁说明 */
}

/** AOBB 单个打开标签页紧凑摘要。 */
export interface AobbTabSummary {
  readonly tabId: string;      /** 标签页唯一 ID */
  readonly title: string;      /** 已脱敏截断的页面标题 */
  readonly url: string;        /** 已脱敏截断的页面地址 */
  readonly active: boolean;    /** 是否为当前激活标签页 */
}

/** AOBB 单个已运行实例与标签页紧凑快照。 */
export interface AobbInstanceSummary {
  readonly profileId: string;                  /** AOBB 实例配置唯一 ID */
  readonly name: string;                       /** 实例展示名称 */
  readonly cdpPort: number;                    /** 本机 CDP 调试端口 */
  readonly running: boolean;                   /** 运行状态（Adapter 仅纳入 true） */
  readonly tabs: readonly AobbTabSummary[];    /** 该实例下打开的标签页列表 */
}

/** `listInstancesAndTabs` 输出结构。 */
export interface AobbInstancesSnapshot {
  readonly instances: readonly AobbInstanceSummary[];    /** 过滤授权并处于运行态的实例列表 */
  readonly compactText: string;                          /** 省 Token 的多浏览器与多标签页紧凑文本摘要 */
  readonly totalTabs: number;                            /** 累计可见标签页总数 */
}

/** 从底层 AOBB `/snapshot` 接口读取的原始交互元素结构。 */
export interface AobbRawElement {
  readonly ref: string;               /** AOBB 隔离世界元素引用（如 e1） */
  readonly tag?: string;              /** HTML 标签名 */
  readonly role?: string;             /** ARIA 角色 */
  readonly text?: string;             /** 可见文本 */
  readonly placeholder?: string;      /** 输入框占位文本 */
  readonly ariaLabel?: string;        /** 无障碍标签文本 */
  readonly href?: string;             /** 链接地址 */
  readonly inputType?: string;        /** 输入类型（如 text / password） */
  readonly disabled?: boolean;        /** 是否禁用 */
}

/** 底层 AOBB `/snapshot` 接口返回结构。 */
export interface AobbRawSnapshotResponse {
  readonly pageId: string;                            /** 页面/标签页 ID */
  readonly url: string;                               /** 当前页面 URL */
  readonly title: string;                             /** 当前页面标题 */
  readonly text?: string;                             /** 页面精简正文 */
  readonly elements: readonly AobbRawElement[];       /** 页面可交互元素列表 */
}

/** 供 Layer 1 选择的单个带标签原子动作选项。 */
export interface AobbAtomicOption {
  readonly key: string;                            /** 选项短键（A / B / C ...） */
  readonly action: AobbAtomicActionType;           /** 原子动作类型 */
  readonly label: string;                          /** 紧凑可读描述 */
  readonly riskLevel: ChoiceRiskLevel;             /** 风险分级（safe / mutating / sensitive） */
  readonly targetRef?: string;                     /** 目标元素 ref（如 e1） */
  readonly targetText?: string;                    /** 目标元素原始文本摘要（供只读二次防线复核） */
  readonly targetUrl?: string;                     /** 当 action=navigate 时的目标 URL */
  readonly targetTabId?: string;                   /** 当 action=switch_tab 时的目标标签页 ID */
  readonly scrollDeltaY?: number;                  /** 当 action=scroll 时的纵向滚动像素偏移 */
  readonly waitMs?: number;                        /** 当 action=wait 时的等待毫秒数 */
}

/** `observeActivePage` 输出结构。 */
export interface AobbPageObservation {
  readonly profileId: string;                                         /** 观测的 AOBB 实例 ID */
  readonly tabId: string;                                             /** 观测的标签页 ID */
  readonly url: string;                                               /** 已脱敏截断的页面地址 */
  readonly title: string;                                             /** 已脱敏截断的页面标题 */
  readonly domHash: string;                                           /** 当前蒸馏后页面结构 SHA-256 指纹 */
  readonly compactText: string;                                       /** 带防提示词注入边界声明的紧凑观测文本 */
  readonly humanGate?: AobbHumanGateMatch;                            /** 若命中 S0 强制人工门禁则非空 */
  readonly options: readonly AobbAtomicOption[];                      /** 提取的带标签原子动作选项列表 */
  readonly distilled: fastDecisionMod.DistilledCompactDomSnapshot;    /** 底层蒸馏后的完整快照 */
}

/** `listInstancesAndTabs` 单对象入参（遵循 `#783` 规范）。 */
export interface ListAobbInstancesInput {
  readonly allowedProfiles?: readonly string[];    /** 允许访问的 AOBB 配置名白名单 */
  readonly signal?: AbortSignal;                   /** 可选中止信号 */
}

/** `observeActivePage` 单对象入参（遵循 `#783` 规范）。 */
export interface ObserveAobbPageInput {
  readonly profileId: string;                      /** 目标 AOBB 实例 ID */
  readonly tabId?: string;                         /** 可选目标标签页 ID */
  readonly maxOptions?: number;                    /** 提取原子选项上限（默认 12，最大 26） */
  readonly allowedProfiles: readonly string[];     /** 允许访问的 AOBB 配置名白名单 */
  readonly includeUtilityOptions?: boolean;        /** 是否自动附带 scroll/wait 等安全辅助选项（默认 true） */
  readonly signal?: AbortSignal;                   /** 可选中止信号 */
}

/** `executeAtomicAction` 单对象入参（遵循 `#783` 规范）。 */
export interface ExecuteAobbActionInput {
  readonly profileId: string;                      /** 目标 AOBB 实例 ID */
  readonly tabId: string;                          /** 目标标签页 ID */
  readonly option: AobbAtomicOption;               /** 待执行的原子选项 */
  readonly mode: AobbExecutionMode;                /** 安全执行模式（readonly / interactive） */
  readonly allowedProfiles: readonly string[];     /** 允许访问的 AOBB 配置名白名单 */
  readonly inputValue?: string;                    /** 当 action=input 时的输入文本 */
  readonly signal?: AbortSignal;                   /** 可选中止信号 */
}

/** `executeAtomicAction` 执行阻断原因编码。 */
export type AobbActionBlockReason =
  | 'READONLY_MUTATION_BLOCKED'
  | 'SENSITIVE_GATE_BLOCKED'
  | 'UNSAFE_NAVIGATION_URL'
  | 'MISSING_INPUT_VALUE'
  | 'MISSING_TARGET_REF';

/** `executeAtomicAction` 结构化输出。 */
export interface AobbActionExecutionResult {
  readonly ok: boolean;                             /** 是否成功执行完成 */
  readonly executed: boolean;                       /** 是否实际向浏览器发送了操作 */
  readonly blocked: boolean;                        /** 是否被安全守卫硬拦截 */
  readonly blockReason?: AobbActionBlockReason;     /** 被阻断时的结构化原因编码 */
  readonly action: AobbAtomicActionType;            /** 请求执行的原子动作类型 */
  readonly profileId: string;                       /** 实例 ID */
  readonly tabId: string;                           /** 实际或目标标签页 ID */
  readonly detail: string;                          /** 简明中文执行结果或拦截说明 */
  readonly latencyMs: number;                       /** 耗时毫秒数 */
}

/** 底层可替换 AOBB 传输层契约（真实实现直调 :30098 + CDP，单测可完全离线注入）。 */
export interface AobbTransport {
  /** 查询全量实例列表。 */
  listInstances(
    input: { readonly signal?: AbortSignal },
  ): Promise<readonly AobbTransportInstanceRecord[]>;    /** 查询全部 AOBB 实例列表 */
  /** 查询指定实例的打开标签页列表。 */
  listPages(input: {
    readonly profileId: string;        /** 实例 ID */
    readonly signal?: AbortSignal;     /** 中止信号 */
  }): Promise<readonly AobbTabSummary[]>;              /** 查询指定实例的标签页列表 */
  /** 获取指定实例与标签页的紧凑 DOM 骨架快照。 */
  snapshotPage(input: {
    readonly profileId: string;        /** 实例 ID */
    readonly tabId?: string;           /** 可选标签页 ID */
    readonly maxElements: number;      /** 最大采集元素数 */
    readonly maxTextChars: number;     /** 最大正文字符数 */
    readonly signal?: AbortSignal;     /** 中止信号 */
  }): Promise<AobbRawSnapshotResponse>;                /** 采集指定页面的紧凑 DOM 骨架 */
  /** 执行单个浏览器原子交互动作（click / type / scroll）。 */
  act(input: {
    readonly profileId: string;                      /** 实例 ID */
    readonly tabId: string;                          /** 标签页 ID */
    readonly action: 'click' | 'type' | 'scroll';    /** AOBB act 动作名 */
    readonly ref?: string;                           /** 目标元素引用 */
    readonly text?: string;                          /** type 动作的输入文本 */
    readonly deltaY?: number;                        /** scroll 动作的纵向像素偏移 */
    readonly signal?: AbortSignal;                   /** 中止信号 */
  }): Promise<{ readonly ok: boolean; readonly detail?: string; readonly pageId?: string }>;    /** 执行交互动作 */
  /** 导航到指定安全 URL（强制 reuseOwnTab=true）。 */
  navigate(input: {
    readonly profileId: string;        /** 实例 ID */
    readonly tabId?: string;           /** 可选目标标签页 ID */
    readonly url: string;              /** 已过 SEC-05 校验的目标 URL */
    readonly signal?: AbortSignal;     /** 中止信号 */
  }): Promise<{ readonly ok: boolean; readonly pageId?: string; readonly url?: string; readonly title?: string }>;
  /** 激活切换指定标签页（可选借助 AOBB 接口或实例 CDP 端口）。 */
  activateTab?(input: {
    readonly profileId: string;        /** 实例 ID */
    readonly tabId: string;            /** 待激活标签页 ID */
    readonly cdpPort?: number;         /** 实例 CDP 端口 */
    readonly signal?: AbortSignal;     /** 中止信号 */
  }): Promise<{ readonly ok: boolean; readonly tabId: string }>;    /** 激活切换标签页 */
}

/** 底层传输层返回的原始实例元数据。 */
export interface AobbTransportInstanceRecord {
  readonly profileId: string;      /** 实例配置 ID */
  readonly name: string;           /** 实例显示名称 */
  readonly cdpPort: number;        /** 本机 CDP 端口 */
  readonly running: boolean;       /** 是否正在运行 */
}

/** AOBB 适配器构造入参（遵循 `#783` 规范）。 */
export interface AobbAtomicAdapterOptions {
  readonly baseUrl?: string;                              /** 可选 AOBB 控制基地址（默认 127.0.0.1:30098） */
  readonly requestTimeoutMs?: number;                     /** 单次本机 API 请求超时（默认 5000ms） */
  readonly defaultAllowedProfiles?: readonly string[];    /** 可选默认授权配置白名单 */
  readonly transport?: AobbTransport;                     /** 可选注入自定义传输桩（单测用） */
}

/** AOBB 适配器领域校验与权限异常。 */
export class AobbAdapterError extends Error {
  readonly statusCode: number;    /** 建议 HTTP 状态码 */
  readonly code: string;          /** 结构化错误编码 */

  /**
   * 构造 AOBB 适配器异常实例。
   * @param statusCode HTTP 状态码。
   * @param code 结构化错误编码。
   * @param message 中文错误说明。
   */
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'AobbAdapterError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** 单选项键字母表（支持 A..Z 最多 26 个紧凑选项）。 */
const OPTION_KEYS_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** 默认单次观测提取的原子选项上限。 */
const DEFAULT_MAX_OPTIONS = 12;

/** 硬性原子选项上限（对应 A..Z）。 */
const HARD_MAX_OPTIONS = 26;

/** 默认本机 AOBB 请求超时毫秒数。 */
const DEFAULT_AOBB_TIMEOUT_MS = 5_000;

/** 原始门禁文本扫描最大长度上限（防截断绕过与 ReDoS）。 */
const MAX_GATE_SCAN_CHARS = 8_192;

/** 默认滚动像素偏移量。 */
const DEFAULT_SCROLL_DELTA_Y = 560;

/** 默认等待动作持续时间（毫秒）。 */
const DEFAULT_WAIT_MS = 400;

/** 最大允许等待时间（毫秒）。 */
const MAX_WAIT_MS = 2_000;

/** 文本输入最大允许字符数。 */
const MAX_INPUT_VALUE_CHARS = 500;

/** S0 噪音角色集合（过滤脚本/样式/隐藏元素）。 */
const NOISE_ROLE_SET = new Set<string>(['none', 'presentation', 'hidden', 'script', 'style']);

/** S0 噪音标签集合。 */
const NOISE_TAG_SET = new Set<string>(['script', 'style', 'noscript', 'template', 'meta', 'link', 'head']);

/** 可交互操作控件角色（用于精准触发支付/高危门禁，避免误伤静态文章文本）。 */
const ACTION_CONTROL_ROLE_SET = new Set<string>([
  'button',
  'submit',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'textbox',
  'searchbox',
  'combobox',
  'spinbutton',
  'checkbox',
  'radio',
  'switch',
  'dialog',
  'alertdialog',
  'form',
]);

/** 可交互操作控件 HTML 标签集合。 */
const ACTION_CONTROL_TAG_SET = new Set<string>(['button', 'input', 'textarea', 'select', 'form', 'dialog']);

/** 允许接收文本输入的控件标签与角色集合。 */
const INPUTTABLE_TAG_SET = new Set<string>(['input', 'textarea', 'select']);
const INPUTTABLE_ROLE_SET = new Set<string>(['textbox', 'searchbox', 'combobox', 'spinbutton']);
const NON_TEXT_INPUT_TYPE_SET = new Set<string>([
  'button',
  'submit',
  'reset',
  'image',
  'checkbox',
  'radio',
  'file',
  'hidden',
]);

/** S0 门禁正则：CAPTCHA / 人机验证。 */
const CAPTCHA_URL_GATE_RE = new RegExp(
  '(?:\\/(?:captcha|challenge|verify-human|turnstile|recaptcha|hcaptcha|cdn-cgi\\/challenge-platform)(?:[/?#]|$)'
    + '|[?&](?:captcha|challenge|cf_chl)=)',
  'iu',
);
const CAPTCHA_TITLE_GATE_RE = new RegExp(
  '(?:verify\\s+you\\s+are\\s+human|are\\s+you\\s+human|i\\s+am\\s+not\\s+a\\s+robot|'
    + 'human\\s+verification|bot\\s+verification|just\\s+a\\s+moment.*cloudflare|'
    + 'attention\\s+required.*cloudflare|cloudflare.*(?:challenge|verify|security\\s+check)|'
    + 'captcha\\s+verification|人机验证|人机校验|安全验证|完成验证码|滑动拼图验证)',
  'iu',
);
const CAPTCHA_WIDGET_RE =
  /(?:cf-turnstile|g-recaptcha|h-captcha|turnstile|recaptcha|hcaptcha|geetest|funcaptcha|arkoselabs)/iu;
const CAPTCHA_GATE_RE = new RegExp(
  '(?:recaptcha|g-recaptcha|turnstile|cf-turnstile|hcaptcha|geetest|arkoselabs|funcaptcha|'
    + 'captcha|verify\\s+you\\s+are\\s+human|are\\s+you\\s+human|i\\s+am\\s+not\\s+a\\s+robot|'
    + 'human\\s+verification|bot\\s+verification|验证码|滑动拼图|滑块验证|图形验证|人机验证|人机校验|安全验证|点选验证)',
  'iu',
);

/** S0 门禁正则：Google Reauth / 二次身份确认专属特征。 */
const GOOGLE_REAUTH_URL_RE = new RegExp(
  '(?:accounts\\.google\\.com\\/(?:v3\\/signin|ServiceLogin|signin\\/v2\\/challenge|InteractiveLogin|AccountChooser)'
    + '|\\/reauth(?:[/?#]|$)|[?&](?:rapt|continue|reauth)=)',
  'iu',
);
const GOOGLE_REAUTH_TEXT_RE = new RegExp(
  '(?:verify\\s+it[\'’]?s\\s+you|confirm\\s+it[\'’]?s\\s+you|confirm\\s+your\\s+identity|'
    + 're-?authenticate|google\\s+reauth|请验证是您本人|验证您的身份|重新登录验证|再次验证您的账号)',
  'iu',
);

/** S0 门禁正则：通用登录与二次验证特征。 */
const LOGIN_URL_GATE_RE =
  /(?:\/(?:login|signin|sign-in|log-in|auth|oauth|sso|mfa|2fa|verify-otp)(?:[/?#]|$)|[?&](?:login|signin|auth)=)/iu;
const LOGIN_TEXT_GATE_RE = new RegExp(
  '(?:\\blog\\s*in\\b|\\bsign\\s*in\\b|\\btwo-factor\\b|\\bone-time\\s+password\\b|'
    + '\\b2fa\\b|\\bmfa\\b|登录|立即登录|账号登录|扫码登录|密码登录|短信验证|二次验证|双因素认证|手机验证码登录)',
  'iu',
);
const LOGIN_OTP_OR_PASSWORD_RE = new RegExp(
  '(?:\\botp\\b|\\b2fa\\b|\\bmfa\\b|one-time|passcode|verification\\s*code|\\bpassword\\b|'
    + '短信验证|手机验证码|动态口令|双因素|二次验证|密码)',
  'iu',
);
const LOGIN_ACCOUNT_INPUT_RE =
  /(?:\busername\b|\buser\s*name\b|\bemail\b|\bphone\b|\bmobile\b|\baccount\b|用户名|账号|手机号|邮箱)/iu;

/** S0 门禁正则：支付与结账特征。 */
const PAYMENT_URL_GATE_RE =
  /(?:\/(?:checkout|payment|payments|pay|cashier|billing\/pay|order\/pay)(?:[/?#]|$)|[?&](?:checkout|payment)=)/iu;
const PAYMENT_GATE_RE = new RegExp(
  '(?:\\bcheckout\\b|\\bpayment\\b|\\bpay\\s*now\\b|\\bplace\\s+order\\b|\\bconfirm\\s+payment\\b|'
    + '\\bcomplete\\s+purchase\\b|\\bsubmit\\s+payment\\b|\\bstripe\\b|\\bpaypal\\b|\\balipay\\b|'
    + '\\bwechat\\s*pay\\b|\\bwxpay\\b|\\bcredit\\s*card\\b|\\bcard\\s*number\\b|\\bcvv\\b|\\bcvc\\b|'
    + '收银台|立即支付|确认支付|确认付款|去付款|去结账|立即付款|支付宝|微信支付|银行卡支付|付款金额)',
  'iu',
);

/** S0 门禁正则：高危不可逆删除与转账特征。 */
const HIGH_RISK_GATE_RE = new RegExp(
  '(?:\\bdelete\\s+account\\b|\\bremove\\s+account\\b|\\bpermanently\\s+delete\\b|'
    + '\\bconfirm\\s+delete\\b|\\bdelete\\s+repository\\b|\\bdelete\\s+project\\b|'
    + '\\bdrop\\s+database\\b|\\bfactory\\s+reset\\b|\\bwire\\s+transfer\\b|'
    + '\\bbank\\s+transfer\\b|\\btransfer\\s+funds\\b|\\bwithdraw\\s+funds\\b|\\bsend\\s+money\\b|'
    + '永久删除|彻底删除|不可逆删除|确认删除|注销账号|删除账号|删除仓库|删除项目|清空数据|删除全部|清空全部|销毁|转账|立即转账|确认转账|汇款|提现)',
  'iu',
);

/** 只读模式写操作拦截正则（含提交/保存/发送/发布/编辑/删除/确认/继续/接受/审批/合并/购买/授权等动作词）。 */
const MUTATING_CONTROL_RE = new RegExp(
  '(?:\\bsubmit\\b|\\bsave\\b|\\bsend\\b|\\bpost\\b|\\bpublish\\b|\\bcreate\\b|\\bupdate\\b|'
    + '\\bedit\\b|\\bdelete\\b|\\bremove\\b|\\bconfirm\\b|\\bapply\\b|\\breply\\b|\\bcheckout\\b|'
    + '\\bpay\\b|\\blogin\\b|\\bsign\\s*in\\b|\\bcontinue\\b|\\baccept\\b|\\bagree\\b|\\ballow\\b|'
    + '\\bapprove\\b|\\bmerge\\b|\\bbuy\\b|\\bpurchase\\b|\\border\\b|\\bgrant\\b|\\bauthorize\\b|'
    + '\\brevoke\\b|\\barchive\\b|\\bsubscribe\\b|\\bunsubscribe\\b|\\bfollow\\b|\\bunfollow\\b|'
    + '\\breset\\b|\\bupload\\b|\\binstall\\b|\\buninstall\\b|\\benable\\b|\\bdisable\\b|'
    + '\\btoggle\\b|\\bok\\b|\\byes\\b|'
    + '提交|保存|发送|回复|发布|创建|新建|更新|修改|编辑|删除|移除|确认|下单|支付|付款|登录|'
    + '继续|接受|同意|允许|批准|审批|合并|购买|授权|撤销|归档|订阅|关注|取消关注|重置|上传|安装|卸载|启用|禁用)',
  'iu',
);

/** 只读模式下明确可放行的纯分页文案正则（仅用于非 submit 的分页控件白名单）。 */
const READONLY_PAGINATION_RE = new RegExp(
  '^(?:上一页|下一页|首页|末页|尾页|previous\\s+page|next\\s+page|prev\\s+page|'
    + 'first\\s+page|last\\s+page|go\\s+to\\s+page\\s+\\d+|page\\s+\\d+|第\\s*\\d+\\s*页)$',
  'iu',
);

/** 只读模式下允许直接判定为安全读导航的元素标签或 ARIA 角色集合。 */
const READONLY_NAV_TAG_SET = new Set<string>(['a']);
const READONLY_NAV_ROLE_SET = new Set<string>(['link', 'tab']);

/** 默认视为变更操作的控件标签与角色集合（含所有 button / menuitem / switch / 表单勾选控件）。 */
const DEFAULT_MUTATING_CLICK_TAG_SET = new Set<string>(['button', 'input', 'form', 'select', 'textarea']);
const DEFAULT_MUTATING_CLICK_ROLE_SET = new Set<string>([
  'button',
  'submit',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'switch',
  'checkbox',
  'radio',
  'option',
]);

/** 仅允许无危险伪协议的安全导航 href（允许 http/https 与相对站内路径）。 */
const UNSAFE_HREF_PROTOCOL_RE = /^(?:javascript|vbscript|data|file|blob):/iu;

/**
 * 计算自起始高精度时间戳以来的非负耗时毫秒数。
 * @param startedAt `perfHooks.performance.now()` 起始值。
 * @returns 毫秒耗时。
 */
function measureElapsedMs(startedAt: number): number {
  const delta = perfHooks.performance.now() - startedAt;
  if (!Number.isFinite(delta) || delta <= 0) return 0;

  return Number(delta.toFixed(3));
}

/**
 * 清洗并截断展示文本（脱敏行内凭据并折叠多余空白）。
 * @param rawText 原始文本。
 * @param maxChars 最大保留字符数。
 * @returns 安全单行字符串。
 */
function cleanLabelText(rawText: string | undefined, maxChars: number): string {
  if (typeof rawText !== 'string' || rawText.length === 0) return '';

  const masked = security.maskInlineSecrets(rawText)
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(/\s{2,}/gu, ' ')
    .trim();
  if (masked.length <= maxChars) return masked;

  return masked.slice(0, maxChars);
}

/**
 * 准备供 S0 门禁扫描的原始文本（做 8KB 防 ReDoS 上限，不做短截断绕过）。
 * @param rawText 原始文本。
 * @returns 清理后的待扫文本。
 */
function prepareGateScanText(rawText: string | undefined): string {
  if (typeof rawText !== 'string' || rawText.length === 0) return '';

  const trimmed = rawText.replace(/[\r\n\t]+/gu, ' ').trim();
  if (trimmed.length <= MAX_GATE_SCAN_CHARS) return trimmed;

  return trimmed.slice(0, MAX_GATE_SCAN_CHARS);
}

/**
 * 校验并归一化允许访问的 AOBB 配置名白名单集合（缺省为空集合，严守最小权限）。
 * @param allowedProfiles 调用方传入的配置名列表。
 * @returns 去重后的配置名匹配集合。
 */
function buildAllowedProfileSet(allowedProfiles: readonly string[] | undefined): Set<string> {
  const allowedSet = new Set<string>();
  if (!Array.isArray(allowedProfiles)) return allowedSet;

  for (const profileEntry of allowedProfiles) {
    if (typeof profileEntry !== 'string') {
      continue;
    }
    const clean = profileEntry.trim();
    if (clean.length > 0) {
      allowedSet.add(clean);
    }
  }
  return allowedSet;
}

/**
 * 将请求级白名单与默认配置上限求交集（当默认白名单非空时作为硬上限，严禁越界扩展）。
 * @param requestedProfiles 调用方传入的白名单。
 * @param ceilingProfiles 配置级硬上限白名单。
 * @returns 生效的白名单数组。
 */
function resolveAllowedProfilesWithCeiling(
  requestedProfiles: readonly string[] | undefined,
  ceilingProfiles: readonly string[],
): string[] {
  const ceilingSet = buildAllowedProfileSet(ceilingProfiles);
  if (ceilingSet.size === 0) return [...buildAllowedProfileSet(requestedProfiles)];
  if (requestedProfiles === undefined) return [...ceilingSet];

  const requestedSet = buildAllowedProfileSet(requestedProfiles);
  const intersected: string[] = [];
  for (const entry of requestedSet) {
    if (ceilingSet.has(entry)) {
      intersected.push(entry);
    }
  }
  return intersected;
}

/**
 * 核验目标 `profileId` 是否属于显式授权的 AOBB 配置白名单（受默认白名单硬上限约束）。
 * @param profileId 待操作实例 ID。
 * @param allowedProfiles 授权配置列表。
 * @param ceilingProfiles 可选配置级硬上限白名单。
 */
function assertProfileAllowed(
  profileId: string,
  allowedProfiles: readonly string[],
  ceilingProfiles: readonly string[] = [],
): void {
  const cleanId = profileId.trim();
  if (cleanId.length === 0) {
    throw new AobbAdapterError(400, 'BAD_INPUT', 'profileId 必须为非空字符串');
  }

  const effectiveProfiles = resolveAllowedProfilesWithCeiling(allowedProfiles, ceilingProfiles);
  const allowedSet = buildAllowedProfileSet(effectiveProfiles);
  if (allowedSet.size === 0 || !allowedSet.has(cleanId)) {
    throw new AobbAdapterError(
      403,
      'PROFILE_NOT_ALLOWED',
      `AOBB 实例 ${cleanId} 不在允许的配置文件白名单内，已拒绝访问`,
    );
  }
}

/**
 * 判断网页元素是否属于可接收文本输入的表单控件。
 * @param element AOBB 快照元素。
 * @returns 可输入返回 true。
 */
function isInputtableElement(element: AobbRawElement): boolean {
  const tag = (element.tag ?? '').trim().toLowerCase();
  const role = (element.role ?? '').trim().toLowerCase();
  const inputType = (element.inputType ?? '').trim().toLowerCase();

  if (tag === 'input') {
    if (inputType.length > 0 && NON_TEXT_INPUT_TYPE_SET.has(inputType)) return false;

    return true;
  }
  if (tag.length > 0 && INPUTTABLE_TAG_SET.has(tag)) return true;

  return INPUTTABLE_ROLE_SET.has(role);
}

/**
 * 判断元素或原子选项是否命中敏感安全特征（登录/支付/验证码/不可逆高危动作）。
 * @param signals 待检测的特征拼接文本。
 * @returns 属于敏感控制返回 true。
 */
function isSensitiveSignalText(signals: string): boolean {
  return (
    CAPTCHA_GATE_RE.test(signals)
    || CAPTCHA_WIDGET_RE.test(signals)
    || GOOGLE_REAUTH_TEXT_RE.test(signals)
    || PAYMENT_GATE_RE.test(signals)
    || HIGH_RISK_GATE_RE.test(signals)
    || LOGIN_OTP_OR_PASSWORD_RE.test(signals)
  );
}

/**
 * 判断候选链接 href 是否属于安全只读跳转地址（拦截 javascript / data / vbscript 等伪协议）。
 * @param rawHref 元素可选 href 属性值。
 * @returns 安全只读地址返回 true。
 */
function isSafeNavigationHref(rawHref: string | undefined): boolean {
  if (rawHref === undefined) return true;

  const trimmed = rawHref.trim();
  if (trimmed.length === 0 || UNSAFE_HREF_PROTOCOL_RE.test(trimmed)) return false;
  if (/^https?:/iu.test(trimmed)) return true;

  return (
    trimmed.startsWith('/')
    || trimmed.startsWith('./')
    || trimmed.startsWith('../')
    || trimmed.startsWith('#')
  );
}

/**
 * 判断原子选项是否属于写/变更/敏感操作（供 `readonly` 安全锁二次兜底）。
 * @param option 原子动作选项。
 * @returns 属于写操作或敏感操作返回 true。
 */
function isMutatingOrSensitiveOption(option: AobbAtomicOption): boolean {
  if (option.action === 'input') return true;
  if (option.riskLevel === 'mutating' || option.riskLevel === 'sensitive') return true;

  if (option.action === 'scroll' || option.action === 'wait' || option.action === 'switch_tab') {
    return false;
  }

  const signalText = `${option.label} ${option.targetText ?? ''} ${option.targetUrl ?? ''}`.trim();
  if (isSensitiveSignalText(signalText)) return true;

  if (option.action === 'click') {
    if (MUTATING_CONTROL_RE.test(signalText)) return true;

    const cleanTarget = (option.targetText ?? '').trim();
    const isButtonLabel = /^\[(?:button|submit|menuitem\w*|switch|checkbox|radio|input|form|select)\]/iu.test(
      option.label.trim(),
    );
    if (isButtonLabel && !READONLY_PAGINATION_RE.test(cleanTarget)) return true;
  }

  return false;
}

/**
 * 执行 S0 确定性页面人工门禁检测（< 5ms，零模型调用，覆盖 CAPTCHA / Google Reauth / 登录 / 支付 / 高危操作）。
 * @param snapshot 原始 AOBB 页面快照。
 * @returns 命中门禁时返回原因与说明，未命中返回 undefined。
 */
export function detectAobbS0HumanGate(snapshot: AobbRawSnapshotResponse): AobbHumanGateMatch | undefined {
  const rawUrl = prepareGateScanText(snapshot.url);
  const rawTitle = prepareGateScanText(snapshot.title);

  const hasGoogleReauthUrl = GOOGLE_REAUTH_URL_RE.test(rawUrl);
  let hasGoogleReauth = hasGoogleReauthUrl || GOOGLE_REAUTH_TEXT_RE.test(rawTitle);
  let hasCaptcha =
    (!hasGoogleReauthUrl && CAPTCHA_URL_GATE_RE.test(rawUrl))
    || CAPTCHA_TITLE_GATE_RE.test(rawTitle);
  let hasPayment = PAYMENT_URL_GATE_RE.test(rawUrl);
  let hasLogin = LOGIN_URL_GATE_RE.test(rawUrl);
  let hasHighRisk = false;
  let hasAccountInput = false;
  let hasLoginSubmitButton = false;

  for (const elem of snapshot.elements) {
    const cleanRole = (elem.role ?? elem.tag ?? '').trim().toLowerCase();
    const cleanTag = (elem.tag ?? '').trim().toLowerCase();
    const cleanInputType = (elem.inputType ?? '').trim().toLowerCase();
    if (NOISE_ROLE_SET.has(cleanRole) || NOISE_TAG_SET.has(cleanTag)) {
      continue;
    }

    const elemSignals = [
      prepareGateScanText(elem.ref),
      prepareGateScanText(elem.text),
      prepareGateScanText(elem.ariaLabel),
      prepareGateScanText(elem.placeholder),
    ]
      .filter((part) => part.length > 0)
      .join(' ');
    const tagAndRef = `${cleanTag} ${elem.ref}`.trim();
    const isActionControl = ACTION_CONTROL_ROLE_SET.has(cleanRole) || ACTION_CONTROL_TAG_SET.has(cleanTag);
    const isCaptchaHost = isActionControl || cleanRole === 'iframe' || cleanTag === 'iframe' || cleanRole === 'region';

    if (!hasCaptcha) {
      if (CAPTCHA_WIDGET_RE.test(tagAndRef)) {
        hasCaptcha = true;
      }
      if (isCaptchaHost && CAPTCHA_GATE_RE.test(`${tagAndRef} ${elemSignals} ${prepareGateScanText(elem.href)}`)) {
        hasCaptcha = true;
      }
    }

    if (!hasGoogleReauth && GOOGLE_REAUTH_TEXT_RE.test(elemSignals)) {
      hasGoogleReauth = true;
    }

    if (cleanInputType === 'password') {
      hasLogin = true;
    }
    if (isInputtableElement(elem)) {
      if (LOGIN_OTP_OR_PASSWORD_RE.test(elemSignals)) {
        hasLogin = true;
      }
      if (LOGIN_ACCOUNT_INPUT_RE.test(elemSignals)) {
        hasAccountInput = true;
      }
    }
    if (cleanRole === 'dialog' || cleanRole === 'alertdialog' || cleanRole === 'form' || cleanTag === 'form') {
      if (LOGIN_TEXT_GATE_RE.test(elemSignals)) {
        hasLogin = true;
      }
    }
    if (cleanRole === 'button' || cleanRole === 'submit' || cleanTag === 'button' || cleanInputType === 'submit') {
      if (LOGIN_TEXT_GATE_RE.test(elemSignals)) {
        hasLoginSubmitButton = true;
      }
    }

    if (isActionControl) {
      if (!hasPayment && PAYMENT_GATE_RE.test(elemSignals)) {
        hasPayment = true;
      }
      if (!hasHighRisk && HIGH_RISK_GATE_RE.test(elemSignals)) {
        hasHighRisk = true;
      }
    }
  }

  if (hasAccountInput && hasLoginSubmitButton) {
    hasLogin = true;
  }

  if (hasCaptcha) {
    return {
      gateReason: 'captcha_verification',
      reason: '检测到人机验证或 CAPTCHA 拦截页，立即暂停并交由人工处理',
    };
  }
  if (hasGoogleReauth) {
    return {
      gateReason: 'google_reauth',
      reason: '检测到 Google 二次身份验证或重认证页面，立即暂停并交由人工处理',
    };
  }
  if (hasPayment) {
    return {
      gateReason: 'payment_checkout',
      reason: '检测到支付或收银台页面，立即暂停并交由人工处理',
    };
  }
  if (hasLogin) {
    return {
      gateReason: 'login_authentication',
      reason: '检测到登录认证或密码/验证码表单，立即暂停并交由人工处理',
    };
  }
  if (hasHighRisk) {
    return {
      gateReason: 'high_risk_irreversible_action',
      reason: '检测到高危不可逆删除或资金转账操作，立即暂停并交由人工处理',
    };
  }
  return undefined;
}

/**
 * 推导单个 AOBB 快照元素的原子动作类型与风险级别（button/submit/动作词默认 mutating，仅纯只读导航/分页/tab 为 safe）。
 * @param elem AOBB 原始元素。
 * @returns 动作类型、风险级别与展示标签。
 */
function classifyElementOption(elem: AobbRawElement): {
  readonly action: 'click' | 'input';     /** 原子动作类型 */
  readonly riskLevel: ChoiceRiskLevel;    /** 风险级别 */
  readonly label: string;                 /** 紧凑描述标签 */
  readonly targetText: string;            /** 原始特征文本 */
} {
  const cleanTag = (elem.tag ?? 'elem').trim().toLowerCase();
  const cleanRole = (elem.role ?? cleanTag).trim().toLowerCase();
  const cleanInputType = (elem.inputType ?? '').trim().toLowerCase();
  const displayPart = cleanLabelText(
    elem.text || elem.ariaLabel || elem.placeholder || elem.href || elem.ref,
    100,
  );
  const visibleLabel = [elem.text, elem.ariaLabel]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
    .trim();
  const targetText = [elem.text, elem.ariaLabel, elem.placeholder, elem.href].filter(Boolean).join(' ');

  if (isInputtableElement(elem)) {
    let riskLevel: ChoiceRiskLevel = 'mutating';
    if (isSensitiveSignalText(targetText) || cleanInputType === 'password') {
      riskLevel = 'sensitive';
    }
    return {
      action: 'input',
      riskLevel,
      label: `[${cleanTag}] ${displayPart || elem.ref}`,
      targetText,
    };
  }

  let riskLevel: ChoiceRiskLevel = 'mutating';
  if (isSensitiveSignalText(targetText)) {
    riskLevel = 'sensitive';
  }
  const isButtonControl =
    DEFAULT_MUTATING_CLICK_TAG_SET.has(cleanTag)
    || DEFAULT_MUTATING_CLICK_ROLE_SET.has(cleanRole)
    || cleanInputType === 'submit'
    || cleanInputType === 'button'
    || cleanInputType === 'reset'
    || cleanInputType === 'image';
  const isClearPagination =
    cleanInputType !== 'submit'
    && visibleLabel.length > 0
    && READONLY_PAGINATION_RE.test(visibleLabel)
    && !MUTATING_CONTROL_RE.test(targetText);
  const isClearReadonlyNavOrTab =
    !isButtonControl
    && (READONLY_NAV_TAG_SET.has(cleanTag) || READONLY_NAV_ROLE_SET.has(cleanRole))
    && visibleLabel.length > 0
    && isSafeNavigationHref(elem.href)
    && !MUTATING_CONTROL_RE.test(targetText);

  if (riskLevel !== 'sensitive' && (isClearPagination || isClearReadonlyNavOrTab)) {
    riskLevel = 'safe';
  }

  return {
    action: 'click',
    riskLevel,
    label: `[${cleanRole}] ${displayPart || elem.ref}`,
    targetText,
  };
}

/**
 * 从未知值安全读取非空字符串或回落默认值（避免对象隐式 stringify 为 `[object Object]`）。
 * @param primary 首选未知值。
 * @param secondary 可选次选未知值。
 * @param fallback 默认回落字符串。
 * @returns 字符串取值。
 */
function pickOptionalString(primary: unknown, secondary?: unknown, fallback = ''): string {
  if (typeof primary === 'string') return primary;
  if (typeof secondary === 'string') return secondary;

  return fallback;
}

/**
 * 基于已校验的本机 AOBB 控制面构造默认 HTTP + CDP 传输实现（强制走 `fetchLoopbackDirect` 绕过系统代理）。
 * @param baseUrl 已通过 SEC-05 校验的 AOBB 控制地址。
 * @param timeoutMs 单次请求超时毫秒数。
 * @returns 默认 `AobbTransport` 实例。
 */
function createHttpAobbTransport(baseUrl: string, timeoutMs: number): AobbTransport {
  const instancePortCache = new Map<string, number>();

  /** 发起带超时与中止控制的本机回环直连 JSON 请求。 */
  const requestJson = async (
    routePath: string,
    method: 'GET' | 'POST',
    bodyObj: unknown,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> => {
    const targetUrl = `${baseUrl}${routePath}`;
    security.validateProbeTarget(targetUrl, { allowQuery: true });

    const controller = new AbortController();
    const onParentAbort = (): void => {
      controller.abort();
    };
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    timer.unref();
    signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
      const headers: Record<string, string> = {};
      let encodedBody: string | undefined;
      if (bodyObj !== undefined) {
        headers['content-type'] = 'application/json';
        encodedBody = JSON.stringify(bodyObj);
      }
      const response = await netProxy.fetchLoopbackDirect(targetUrl, {
        method,
        headers,
        body: encodedBody,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new AobbAdapterError(502, 'AOBB_HTTP_ERROR', `AOBB 控制接口返回异常状态：HTTP ${String(response.status)}`);
      }
      const parsed: unknown = await response.json();
      if (!checks.isRecord(parsed)) {
        throw new AobbAdapterError(502, 'AOBB_BAD_PAYLOAD', 'AOBB 控制接口返回了非对象 JSON 响应');
      }
      return parsed;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  };

  return {
    /** 查询 AOBB 全部实例元信息并缓存本地 CDP 端口。 */
    async listInstances(input) {
      const payload = await requestJson('/api/v1/ai/instances', 'GET', undefined, input.signal);
      const rawList = payload.instances;
      if (!Array.isArray(rawList)) return [];

      const parsedInstances: AobbTransportInstanceRecord[] = [];
      for (const rawEntry of rawList) {
        if (!checks.isRecord(rawEntry)) {
          continue;
        }
        const profileId = pickOptionalString(rawEntry.id, rawEntry.profileId).trim();
        if (profileId.length === 0) {
          continue;
        }
        const name = pickOptionalString(rawEntry.name, undefined, profileId).trim();
        let cdpPort = 0;
        if (typeof rawEntry.cdpPort === 'number' && Number.isInteger(rawEntry.cdpPort) && rawEntry.cdpPort > 0) {
          cdpPort = rawEntry.cdpPort;
        }
        const running = rawEntry.running === true || rawEntry.status === 'running' || cdpPort > 0;
        if (cdpPort > 0) {
          instancePortCache.set(profileId, cdpPort);
        }
        parsedInstances.push({ profileId, name, cdpPort, running });
      }
      return parsedInstances;
    },

    /** 查询指定 AOBB 实例打开的所有普通标签页。 */
    async listPages(input) {
      const encodedId = encodeURIComponent(input.profileId);
      const payload = await requestJson(`/api/v1/ai/instances/${encodedId}/pages`, 'GET', undefined, input.signal);
      const rawPages = payload.pages ?? payload.tabs;
      if (!Array.isArray(rawPages)) return [];

      const tabs: AobbTabSummary[] = [];
      for (const rawPage of rawPages) {
        if (!checks.isRecord(rawPage)) {
          continue;
        }
        const tabId = pickOptionalString(rawPage.pageId, rawPage.id).trim();
        if (tabId.length === 0) {
          continue;
        }
        tabs.push({
          tabId,
          title: cleanLabelText(pickOptionalString(rawPage.title), 80),
          url: cleanLabelText(pickOptionalString(rawPage.url), 160),
          active: rawPage.active === true || rawPage.isOwnTab === true,
        });
      }
      return tabs;
    },

    /** 采集指定标签页的紧凑 DOM 骨架快照。 */
    async snapshotPage(input) {
      const encodedId = encodeURIComponent(input.profileId);
      const payload = await requestJson(
        `/api/v1/ai/instances/${encodedId}/snapshot`,
        'POST',
        {
          ...(input.tabId !== undefined && { pageId: input.tabId }),
          maxElements: input.maxElements,
          maxTextChars: input.maxTextChars,
        },
        input.signal,
      );
      let rawElements: unknown[] = [];
      if (Array.isArray(payload.elements)) {
        rawElements = payload.elements;
      }
      const elements: AobbRawElement[] = [];
      for (const rawElem of rawElements) {
        if (!checks.isRecord(rawElem) || typeof rawElem.ref !== 'string' || rawElem.ref.trim().length === 0) {
          continue;
        }
        elements.push({
          ref: rawElem.ref.trim(),
          ...(typeof rawElem.tag === 'string' && { tag: rawElem.tag }),
          ...(typeof rawElem.role === 'string' && { role: rawElem.role }),
          ...(typeof rawElem.text === 'string' && { text: rawElem.text }),
          ...(typeof rawElem.placeholder === 'string' && { placeholder: rawElem.placeholder }),
          ...(typeof rawElem.ariaLabel === 'string' && { ariaLabel: rawElem.ariaLabel }),
          ...(typeof rawElem.href === 'string' && { href: rawElem.href }),
          ...(typeof rawElem.inputType === 'string' && { inputType: rawElem.inputType }),
          ...(rawElem.disabled === true && { disabled: true }),
        });
      }
      return {
        pageId: pickOptionalString(payload.pageId, input.tabId, 'active'),
        url: pickOptionalString(payload.url),
        title: pickOptionalString(payload.title),
        ...(typeof payload.text === 'string' && { text: payload.text }),
        elements,
      };
    },

    /** 向 AOBB 实例发送原子动作执行请求（click / type / scroll）。 */
    async act(input) {
      const encodedId = encodeURIComponent(input.profileId);
      const payload = await requestJson(
        `/api/v1/ai/instances/${encodedId}/act`,
        'POST',
        {
          pageId: input.tabId,
          action: input.action,
          ...(input.ref !== undefined && { ref: input.ref }),
          ...(input.text !== undefined && { text: input.text }),
          ...(input.deltaY !== undefined && { deltaY: input.deltaY }),
        },
        input.signal,
      );
      let detailText: string | undefined;
      if (typeof payload.detail === 'string') {
        detailText = payload.detail;
      }
      let nextPageId = input.tabId;
      if (typeof payload.pageId === 'string') {
        nextPageId = payload.pageId;
      }
      return {
        ok: payload.ok !== false,
        ...(detailText !== undefined && { detail: detailText }),
        pageId: nextPageId,
      };
    },

    /** 导航至安全 URL（严格传 reuseOwnTab: true，绝不劫持用户标签页）。 */
    async navigate(input) {
      const encodedId = encodeURIComponent(input.profileId);
      const payload = await requestJson(
        `/api/v1/ai/instances/${encodedId}/navigate`,
        'POST',
        {
          url: input.url,
          reuseOwnTab: true,
          ...(input.tabId !== undefined && { pageId: input.tabId }),
        },
        input.signal,
      );
      let navPageId = input.tabId;
      if (typeof payload.pageId === 'string') {
        navPageId = payload.pageId;
      }
      let navUrl = input.url;
      if (typeof payload.url === 'string') {
        navUrl = payload.url;
      }
      let navTitle: string | undefined;
      if (typeof payload.title === 'string') {
        navTitle = payload.title;
      }
      return {
        ok: payload.ok !== false,
        ...(navPageId !== undefined && { pageId: navPageId }),
        url: navUrl,
        ...(navTitle !== undefined && { title: navTitle }),
      };
    },

    /** 通过实例本机 CDP 端口激活指定标签页。 */
    async activateTab(input) {
      const cdpPort = input.cdpPort ?? instancePortCache.get(input.profileId) ?? 0;
      if (cdpPort <= 0) return { ok: true, tabId: input.tabId };

      const activateUrl = `http://127.0.0.1:${String(cdpPort)}/json/activate/${encodeURIComponent(input.tabId)}`;
      security.validateProbeTarget(activateUrl, { allowQuery: false });
      const response = await netProxy.fetchLoopbackDirect(activateUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: input.signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return { ok: response.ok, tabId: input.tabId };
    },
  };
}

/**
 * Layer 2 纯原子 AOBB 浏览器适配器（零 AI 逻辑，严格执行配置白名单与只读锁）。
 */
export class AobbAtomicAdapter {
  private readonly baseUrl: string;                              /** 已校验的 AOBB 本机控制地址 */
  private readonly defaultAllowedProfiles: readonly string[];    /** 可选默认配置白名单 */
  private transport: AobbTransport;                              /** 底层 AOBB HTTP/CDP 传输实现 */

  /**
   * 构造纯原子 AOBB 浏览器适配器。
   * @param options 可选本机地址、超时、默认白名单与自定义传输桩。
   */
  constructor(options: AobbAtomicAdapterOptions = {}) {
    const rawBaseUrl = (options.baseUrl ?? DEFAULT_AOBB_BASE_URL).trim().replace(/\/+$/u, '');
    security.validateProbeTarget(rawBaseUrl, { allowQuery: false });
    this.baseUrl = rawBaseUrl;
    this.defaultAllowedProfiles = [...(options.defaultAllowedProfiles ?? [])];

    const timeoutMs = options.requestTimeoutMs ?? DEFAULT_AOBB_TIMEOUT_MS;
    this.transport = options.transport ?? createHttpAobbTransport(this.baseUrl, timeoutMs);
  }

  /**
   * 注入或替换底层 AOBB 传输层实现（供 0-network 确定性单测隔离使用）。
   * @param transport 自定义传输实现。
   */
  setTransport(transport: AobbTransport): void {
    this.transport = transport;
  }

  /**
   * 原子原语 1：列出当前处于运行态且在授权白名单内的 AOBB 浏览器实例与打开标签页（省 Token 紧凑格式）。
   * 严禁调用 `/ensure` 拉起未运行的实例。
   * @param input 可选配置白名单与中止信号（`#783` 单对象入参）。
   * @returns 实例/标签页列表与紧凑摘要文本。
   */
  async listInstancesAndTabs(input: ListAobbInstancesInput = {}): Promise<AobbInstancesSnapshot> {
    const effectiveAllowed = resolveAllowedProfilesWithCeiling(input.allowedProfiles, this.defaultAllowedProfiles);
    const allowedSet = buildAllowedProfileSet(effectiveAllowed);
    if (allowedSet.size === 0) {
      return {
        instances: [],
        compactText: '[AOBB] 当前未授权任何可访问的 AOBB 配置白名单',
        totalTabs: 0,
      };
    }

    const rawInstances = await this.transport.listInstances({ signal: input.signal });
    const runningAllowed = rawInstances.filter(
      (inst) => inst.running && (allowedSet.has(inst.profileId) || allowedSet.has(inst.name)),
    );

    const summaries: AobbInstanceSummary[] = [];
    const textLines: string[] = [];
    let totalTabs = 0;

    for (const inst of runningAllowed) {
      const rawTabs = await this.transport.listPages({
        profileId: inst.profileId,
        signal: input.signal,
      });
      const cleanTabs: AobbTabSummary[] = rawTabs.map((tab) => ({
        tabId: tab.tabId,
        title: cleanLabelText(tab.title, 70),
        url: cleanLabelText(tab.url, 140),
        active: tab.active,
      }));
      totalTabs += cleanTabs.length;

      summaries.push({
        profileId: inst.profileId,
        name: cleanLabelText(inst.name, 60),
        cdpPort: inst.cdpPort,
        running: true,
        tabs: cleanTabs,
      });

      const tabFragments = cleanTabs.map((tab) => {
        let activeMark = '';
        if (tab.active) {
          activeMark = '*';
        }
        return `${tab.tabId}${activeMark}("${tab.title || 'untitled'}" ${tab.url})`;
      });
      textLines.push(
        `[browser id=${inst.profileId} name="${cleanLabelText(inst.name, 40)}" cdp=${String(inst.cdpPort)}] `
          + `tabs(${String(cleanTabs.length)}): ${tabFragments.join(' | ')}`,
      );
    }

    let compactText = '[AOBB] 当前没有处于运行态的授权浏览器实例';
    if (textLines.length > 0) {
      compactText = textLines.join('\n');
    }
    return {
      instances: summaries,
      compactText,
      totalTabs,
    };
  }

  /**
   * 原子原语 2：观测指定实例与标签页，执行 DOM 蒸馏、S0 人工门禁检测，并提取带字母键的原子交互选项。
   * @param input 目标实例 ID、可选标签页 ID、选项上限与白名单（`#783` 单对象入参）。
   * @returns 脱敏蒸馏后的页面观测与原子选项清单。
   */
  async observeActivePage(input: ObserveAobbPageInput): Promise<AobbPageObservation> {
    assertProfileAllowed(input.profileId, input.allowedProfiles, this.defaultAllowedProfiles);

    let maxOptions = DEFAULT_MAX_OPTIONS;
    if (typeof input.maxOptions === 'number' && Number.isFinite(input.maxOptions) && input.maxOptions > 0) {
      maxOptions = Math.min(HARD_MAX_OPTIONS, Math.floor(input.maxOptions));
    }

    const rawSnapshot = await this.transport.snapshotPage({
      profileId: input.profileId.trim(),
      tabId: input.tabId,
      maxElements: fastDecisionMod.MAX_DISTILL_NODES,
      maxTextChars: fastDecisionMod.MAX_SNAPSHOT_CHARS,
      signal: input.signal,
    });

    const compactNodes: fastDecisionMod.CompactDomNode[] = rawSnapshot.elements.map((elem) => ({
      id: elem.ref,
      role: elem.role || elem.tag || 'element',
      ...(elem.tag !== undefined && { tag: elem.tag }),
      ...(elem.text !== undefined && { text: elem.text }),
      ...(elem.ariaLabel !== undefined && { ariaLabel: elem.ariaLabel }),
      ...(elem.href !== undefined && { href: elem.href }),
      ...(elem.disabled === true && { disabled: true }),
      ...(elem.inputType !== undefined && { inputType: elem.inputType }),
    }));

    const distilled = fastDecisionMod.distillCompactDomSnapshot({
      url: rawSnapshot.url,
      title: rawSnapshot.title,
      nodes: compactNodes,
    });

    //G S0 确定性人工门禁检查（基于未短截断的原始快照，零 LLM 消耗）。
    const humanGate = detectAobbS0HumanGate(rawSnapshot);

    const atomicOptions: AobbAtomicOption[] = [];
    const retainedElementByRef = new Map<string, AobbRawElement>();
    for (const rawElem of rawSnapshot.elements) {
      retainedElementByRef.set(rawElem.ref, rawElem);
    }

    const includeUtility = input.includeUtilityOptions !== false;
    let elementSlotBudget = maxOptions;
    if (includeUtility && maxOptions >= 4) {
      elementSlotBudget = maxOptions - 1;
    }

    for (const node of distilled.nodes) {
      if (node.disabled === true) {
        continue;
      }
      if (atomicOptions.length >= elementSlotBudget) {
        break;
      }

      const keyChar = OPTION_KEYS_ALPHABET[atomicOptions.length];
      if (keyChar === undefined) {
        break;
      }

      const rawElem = retainedElementByRef.get(node.id) ?? {
        ref: node.id,
        tag: node.tag,
        role: node.role,
        text: node.text,
        ariaLabel: node.ariaLabel,
        href: node.href,
        inputType: node.inputType,
      };
      const classified = classifyElementOption(rawElem);
      atomicOptions.push({
        key: keyChar,
        action: classified.action,
        label: classified.label,
        riskLevel: classified.riskLevel,
        targetRef: node.id,
        targetText: cleanLabelText(classified.targetText, 120),
      });
    }

    const hadInteractiveOptions = atomicOptions.length > 0;
    if (includeUtility && atomicOptions.length < maxOptions) {
      const nextKey = OPTION_KEYS_ALPHABET[atomicOptions.length];
      if (nextKey !== undefined) {
        if (!hadInteractiveOptions) {
          atomicOptions.push({
            key: nextKey,
            action: 'wait',
            label: '[wait] 页面暂无可交互元素，短暂等待渲染',
            riskLevel: 'safe',
            waitMs: DEFAULT_WAIT_MS,
          });
        }
        if (hadInteractiveOptions) {
          atomicOptions.push({
            key: nextKey,
            action: 'scroll',
            label: '[scroll] 向下滚动查看更多内容',
            riskLevel: 'safe',
            scrollDeltaY: DEFAULT_SCROLL_DELTA_Y,
          });
        }
      }
    }

    return {
      profileId: input.profileId.trim(),
      tabId: rawSnapshot.pageId,
      url: distilled.url,
      title: distilled.title,
      domHash: distilled.domHash,
      compactText: distilled.compactText,
      ...(humanGate !== undefined && { humanGate }),
      options: atomicOptions,
      distilled,
    };
  }

  /**
   * 原子原语 3：执行单步原子浏览器动作（严格校验白名单、S0 敏感门禁与 `readonly` 硬阻断）。
   * @param input 目标实例、标签页、原子选项、执行模式与授权白名单（`#783` 单对象入参）。
   * @returns 结构化动作执行或拦截结果。
   */
  async executeAtomicAction(input: ExecuteAobbActionInput): Promise<AobbActionExecutionResult> {
    const startedAt = perfHooks.performance.now();
    assertProfileAllowed(input.profileId, input.allowedProfiles, this.defaultAllowedProfiles);

    const profileId = input.profileId.trim();
    const tabId = input.tabId.trim();
    if (tabId.length === 0) {
      throw new AobbAdapterError(400, 'BAD_INPUT', 'tabId 必须为非空字符串');
    }
    if (input.mode !== 'readonly' && input.mode !== 'interactive') {
      throw new AobbAdapterError(400, 'BAD_INPUT', 'mode 必须为 readonly 或 interactive');
    }

    const option = input.option;
    const combinedSignals = `${option.label} ${option.targetText ?? ''}`.trim();

    //G 1. 敏感安全操作硬拦截：无论模式为何，严禁自动提交支付/登录/验证码/高危删除转账。
    if (option.riskLevel === 'sensitive' || isSensitiveSignalText(combinedSignals)) {
      return {
        ok: false,
        executed: false,
        blocked: true,
        blockReason: 'SENSITIVE_GATE_BLOCKED',
        action: option.action,
        profileId,
        tabId,
        detail: `已拦截敏感动作（${option.label}），必须交由人工介入确认`,
        latencyMs: measureElapsedMs(startedAt),
      };
    }

    //G 2. 只读模式硬安全锁：硬拦截所有 input、mutating 选项或命中写特征词的交互。
    if (input.mode === 'readonly' && isMutatingOrSensitiveOption(option)) {
      return {
        ok: false,
        executed: false,
        blocked: true,
        blockReason: 'READONLY_MUTATION_BLOCKED',
        action: option.action,
        profileId,
        tabId,
        detail: `只读模式（readonly）硬拦截写或变更动作：${option.action} ${option.label}`,
        latencyMs: measureElapsedMs(startedAt),
      };
    }

    //M 3. 按原子动作类型通过查表分派执行（严守 JM003 零 switch）。
    const dispatchTable: Readonly<Record<AobbAtomicActionType, () => Promise<AobbActionExecutionResult>>> = {
      click: async () => {
        const ref = option.targetRef?.trim() ?? '';
        if (ref.length === 0) {
          return {
            ok: false,
            executed: false,
            blocked: true,
            blockReason: 'MISSING_TARGET_REF',
            action: 'click',
            profileId,
            tabId,
            detail: 'click 动作缺少目标元素引用 targetRef',
            latencyMs: measureElapsedMs(startedAt),
          };
        }
        const actOutcome = await this.transport.act({
          profileId,
          tabId,
          action: 'click',
          ref,
          signal: input.signal,
        });
        return {
          ok: actOutcome.ok,
          executed: true,
          blocked: false,
          action: 'click',
          profileId,
          tabId: actOutcome.pageId ?? tabId,
          detail: actOutcome.detail ?? `已点击元素 ${ref}`,
          latencyMs: measureElapsedMs(startedAt),
        };
      },

      input: async () => {
        const ref = option.targetRef?.trim() ?? '';
        if (ref.length === 0) {
          return {
            ok: false,
            executed: false,
            blocked: true,
            blockReason: 'MISSING_TARGET_REF',
            action: 'input',
            profileId,
            tabId,
            detail: 'input 动作缺少目标元素引用 targetRef',
            latencyMs: measureElapsedMs(startedAt),
          };
        }
        const rawText = input.inputValue ?? '';
        const cleanedText = cleanLabelText(rawText, MAX_INPUT_VALUE_CHARS);
        if (cleanedText.length === 0) {
          return {
            ok: false,
            executed: false,
            blocked: true,
            blockReason: 'MISSING_INPUT_VALUE',
            action: 'input',
            profileId,
            tabId,
            detail: 'input 动作缺少有效输入文本 inputValue',
            latencyMs: measureElapsedMs(startedAt),
          };
        }
        const actOutcome = await this.transport.act({
          profileId,
          tabId,
          action: 'type',
          ref,
          text: cleanedText,
          signal: input.signal,
        });
        return {
          ok: actOutcome.ok,
          executed: true,
          blocked: false,
          action: 'input',
          profileId,
          tabId: actOutcome.pageId ?? tabId,
          detail: actOutcome.detail ?? `已向元素 ${ref} 输入文本`,
          latencyMs: measureElapsedMs(startedAt),
        };
      },

      scroll: async () => {
        const deltaY = option.scrollDeltaY ?? DEFAULT_SCROLL_DELTA_Y;
        const actOutcome = await this.transport.act({
          profileId,
          tabId,
          action: 'scroll',
          deltaY,
          signal: input.signal,
        });
        return {
          ok: actOutcome.ok,
          executed: true,
          blocked: false,
          action: 'scroll',
          profileId,
          tabId: actOutcome.pageId ?? tabId,
          detail: actOutcome.detail ?? `已滚动页面 deltaY=${String(deltaY)}`,
          latencyMs: measureElapsedMs(startedAt),
        };
      },

      switch_tab: async () => {
        const nextTabId = (option.targetTabId ?? tabId).trim();
        if (this.transport.activateTab !== undefined) {
          const tabOutcome = await this.transport.activateTab({
            profileId,
            tabId: nextTabId,
            signal: input.signal,
          });
          return {
            ok: tabOutcome.ok,
            executed: true,
            blocked: false,
            action: 'switch_tab',
            profileId,
            tabId: tabOutcome.tabId,
            detail: `已切换至标签页 ${tabOutcome.tabId}`,
            latencyMs: measureElapsedMs(startedAt),
          };
        }
        return {
          ok: true,
          executed: true,
          blocked: false,
          action: 'switch_tab',
          profileId,
          tabId: nextTabId,
          detail: `已选择标签页 ${nextTabId}`,
          latencyMs: measureElapsedMs(startedAt),
        };
      },

      navigate: async () => {
        const candidateUrl = (option.targetUrl ?? '').trim();
        let validatedUrl: URL;
        try {
          validatedUrl = security.validateOutboundUrl(candidateUrl, { allowQuery: true });
        } catch (err: unknown) {
          let errDetail = String(err);
          if (err instanceof Error) {
            errDetail = err.message;
          }
          return {
            ok: false,
            executed: false,
            blocked: true,
            blockReason: 'UNSAFE_NAVIGATION_URL',
            action: 'navigate',
            profileId,
            tabId,
            detail: `导航 URL 未通过 SEC-05 校验（${errDetail}）`,
            latencyMs: measureElapsedMs(startedAt),
          };
        }
        const navOutcome = await this.transport.navigate({
          profileId,
          tabId,
          url: validatedUrl.toString(),
          signal: input.signal,
        });
        return {
          ok: navOutcome.ok,
          executed: true,
          blocked: false,
          action: 'navigate',
          profileId,
          tabId: navOutcome.pageId ?? tabId,
          detail: `已安全导航至 ${cleanLabelText(navOutcome.url ?? validatedUrl.toString(), 140)}`,
          latencyMs: measureElapsedMs(startedAt),
        };
      },

      wait: async () => {
        const boundedWaitMs = Math.max(50, Math.min(MAX_WAIT_MS, Math.floor(option.waitMs ?? DEFAULT_WAIT_MS)));
        await new Promise<void>((resolve) => {
          if (input.signal?.aborted === true) {
            resolve();
            return;
          }
          const onAbort = (): void => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            input.signal?.removeEventListener('abort', onAbort);
            resolve();
          }, boundedWaitMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
          input.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return {
          ok: true,
          executed: true,
          blocked: false,
          action: 'wait',
          profileId,
          tabId,
          detail: `已等待页面稳定 ${String(boundedWaitMs)}ms`,
          latencyMs: measureElapsedMs(startedAt),
        };
      },
    };

    if (!Object.hasOwn(dispatchTable, option.action)) {
      throw new AobbAdapterError(400, 'BAD_INPUT', `不支持的原子动作：${String(option.action)}`);
    }
    const handler = dispatchTable[option.action];
    return handler();
  }
}
