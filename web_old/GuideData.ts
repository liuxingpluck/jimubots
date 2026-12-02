/**
 * JimuBots v0.8.006 交互式引导中心（Interactive Guided Tour Hub）数据与纯函数模块：
 * 定义 7 大可选专题 × 34 个可定位实操步骤、localStorage 掌握进度持久化，以及按关键词与当前页面模式置顶排序检索。
 */
import type * as types from './Types.ts';

/** 浏览器 localStorage 保存已完成专题 ID 集合的键名。 */
export const COMPLETED_GUIDES_STORAGE_KEY = 'jimubots.web.completedGuides.v1';

/** 引导气泡首选弹出方位枚举（对齐 AntD Tour Placement）。 */
export type GuideStepPlacement =
  | 'top'
  | 'bottom'
  | 'left'
  | 'right'
  | 'topLeft'
  | 'topRight'
  | 'bottomLeft'
  | 'bottomRight'
  | 'center';

/** 架构教程页子视角枚举（供引导步骤自动切换）。 */
export type GuideTutorialTabKey = 'overview' | 'pipeline' | 'layers';

/** 工作区手机端页签枚举（供引导步骤自动切换）。 */
export type GuideWorkspaceTabKey = 'tree' | 'preview';

/** 单条可定位交互式引导步骤规格。 */
export interface GuideStepSpec {
  readonly id: string;                                       /** 步骤全局唯一标识 */
  readonly title: string;                                    /** 步骤中文标题 */
  readonly anchorId?: string;                                /** 对应真实 DOM 的 data-tour 锚点（缺省则居中展示） */
  readonly mode: types.PrimaryConsoleMode;                   /** 该步骤所属主工作模式 */
  readonly summary: string;                                  /** 大白话主说明（是什么、解决什么痛点） */
  readonly actions: readonly string[];                       /** 具体点击路径、输入语法与快捷键要点 */
  readonly tip: string;                                      /** 设计原理或高频避坑提示 */
  readonly keywords?: readonly string[];                     /** 辅助关键词（增强引导中心搜索命中率） */
  readonly placement?: GuideStepPlacement;                   /** 聚光灯气泡首选方位 */
  readonly openSettings?: boolean;                           /** 进入此步前是否需打开统一设置抽屉 */
  readonly tasksPaneFocus?: 'list' | 'detail';               /** 工作清单模式前置视图聚焦（清单页 / 详情页） */
  readonly workspaceMobileTab?: GuideWorkspaceTabKey;        /** 工作区模式移动端自动切换的页签 */
  readonly tutorialTab?: GuideTutorialTabKey;                /** 架构教程模式前置切换的认知视角 */
}

/** 单个可选学习专题规格。 */
export interface GuideTopicSpec {
  readonly id: string;                                       /** 专题全局唯一 ID */
  readonly title: string;                                    /** 专题中文标题（含图标） */
  readonly subtitle: string;                                 /** 一句话核心定位 */
  readonly category: string;                                 /** 所属功能分组标签 */
  readonly mode: types.PrimaryConsoleMode;                   /** 专题主归属页面模式 */
  readonly estimatedSec: number;                             /** 预计实地体验耗时（秒） */
  readonly badge: string;                                    /** 紧凑徽标文案（如 推荐必看 / 高频提效） */
  readonly steps: readonly GuideStepSpec[];                  /** 专题包含的有序步骤列表 */
}

/** 专题检索过滤结果（含当前页面推荐标记与命中的具体步骤 ID）。 */
export interface GuideTopicFilterResult {
  readonly topic: GuideTopicSpec;                            /** 命中的专题完整对象 */
  readonly isRecommendedForMode: boolean;                    /** 是否匹配当前所在页面模式 */
  readonly matchedStepIds: readonly string[];                /** 关键词直接命中的步骤 ID 列表 */
}

/** 7 大交互式引导专题与 34 个可定位步骤全集。 */
export const GUIDE_TOPICS: readonly GuideTopicSpec[] = [
  //=== 专题 1：1 分钟全景上手（5 步） ===
  {
    id: 'overview',
    title: '🚀 1 分钟全景上手',
    subtitle: '快速认识 4 大主模式、后台自动无损升级、深浅主题与桌面/手机双端布局。',
    category: '入门导览',
    mode: 'bots',
    estimatedSec: 60,
    badge: '新手必看',
    steps: [
      {
        id: 'nav-modes',
        title: '4 大主模式一键切换',
        anchorId: 'nav-modes',
        mode: 'bots',
        placement: 'right',
        summary:
          '桌面最左侧固定 56px 图标轨（手机端自动变为底部 4 格 TabBar），集中承接对话、工作清单、工作区与架构教程。',
        actions: [
          '点击「对话」与机器人实时聊天、调度后台蜂群、查看工具轨迹与审批。',
          '点击「清单」进入滴答清单风格三栏任务台，管待办、写方案、记知识。',
          '点击「空间」只读浏览授权工作区代码、观测蜂群写锁与检索长期记忆。',
          '点击「教程」随时重温 v0.8 架构 4~6 组块与 7 张原图。',
        ],
        tip: '最近一次打开的模式会自动记在浏览器本地；若从 /workbench/ 独立工作台入口进入，则默认直达工作清单。',
        keywords: ['导航', '图标轨', '底栏', 'tabbar', '切换模式'],
      },
      {
        id: 'health-autoreload',
        title: '服务健康绿点与 15 秒无损自动升级',
        anchorId: 'health-autoreload',
        mode: 'bots',
        placement: 'right',
        summary:
          '左上角状态点实时展示后端健康态，并每 15 秒静默轮询一次内核版本号，服务热更新后无需手工猜刷新时机。',
        actions: [
          '绿点表示在线，红点表示断连；鼠标悬停可看当前端口、内核版本与桌面壳版本。',
          '若检测到后台版本升级且当前页面空闲，1.5 秒后自动无感刷新到最新版前端。',
          '若你正在编辑任务正文或发送对话，顶部会弹出黄色提示条，等你保存完毕再刷。',
        ],
        tip: '严防丢字设计：编辑中绝不会强行刷新打断输入；也可点提示条里的「立即保存并刷新」一键 flush 后升级。',
        keywords: ['健康', '绿点', '版本', '热更新', '自动刷新', '升级'],
      },
      {
        id: 'theme-and-settings',
        title: '深浅主题切换与统一设置中心',
        anchorId: 'theme-and-settings',
        mode: 'bots',
        placement: 'right',
        summary:
          '底部工具区（手机端在右上角）集中提供深/浅双主题即时切换，以及账号、配置热重载、令牌与托管程序统一抽屉。',
        actions: [
          '点击月亮/太阳图标可在深色与浅色主题间秒切，所有 AntD 组件与输入框同步变色。',
          '点击齿轮图标打开统一设置抽屉：管理登录账号、团队成员权限、重读 config.yaml。',
          '点击刷新图标可主动执行整页真刷新，出现小红点代表后端已有新版本待拉取。',
        ],
        tip: '深色主题已专门覆写浏览器自动填充样式，彻底消除账号密码框刺眼白条问题。',
        keywords: ['深色', '浅色', '暗黑', '主题', '设置', 'config.yaml'],
      },
      {
        id: 'guide-entry',
        title: '随时呼出「? 交互引导中心」按需单点查学',
        anchorId: 'guide-entry',
        mode: 'bots',
        placement: 'right',
        summary:
          '任何页面忘记某个语法或按钮作用时，点一下「?」就能按关键词搜索专题，并直接跳到某一步聚光灯实地演示。',
        actions: [
          '点击桌面左轨底部或手机右上角的「?」按钮打开交互引导目录抽屉。',
          '在目录顶部搜索框输入“自动保存”“拖拽”“用户管理”“停止”等词，立刻定位具体步骤。',
          '点任意步骤右侧「🎯 定位这一步」，系统自动切页并用聚光灯精准高亮真实控件。',
        ],
        tip: '引导目录会自动把当前所在页面的相关专题置顶并标为「📍 当前页推荐」，不用在一堆文档里翻找。',
        keywords: ['帮助', '引导', '说明书', '问号', '聚光灯'],
      },
      {
        id: 'mobile-adaptive',
        title: '桌面三栏 vs 手机单手自适应布局',
        mode: 'bots',
        placement: 'center',
        summary:
          '界面原生面向桌面宽屏与 375~430px 手机单手场景双轨设计：桌面大视野并行，手机零横向溢出、不自动缩放页面。',
        actions: [
          '视口 < 768px 时，左侧 56px 图标轨自动切为顶部 44px 状态栏 + 底部 56px App TabBar。',
          '任务清单点进单条详情时自动全屏沉浸阅读并隐藏底栏，给正文编辑与跟帖留满空间。',
          '所有移动端输入框字号锁定 16px，彻底杜绝 iOS Safari 聚焦时画面乱放大。',
        ],
        tip: '如果在手机上想切机器人、任务筛选器或工作区列表，点左上角小菜单/漏斗图标即可唤出抽屉。',
        keywords: ['手机', '移动端', '自适应', '响应式', 'ios', '单手'],
      },
    ],
  },

  //=== 专题 2：工作清单极简流（6 步） ===
  {
    id: 'tasks-flow',
    title: '📋 工作清单极简流（滴答清单式）',
    subtitle: '掌握统一搜索栏 AND 叠加、单行回车快建、极简列表、三栏拖拽调宽与一键 JSON 备份。',
    category: '任务与知识',
    mode: 'tasks',
    estimatedSec: 90,
    badge: '高频提效',
    steps: [
      {
        id: 'tasks-unified-search',
        title: '顶部宽大统一搜索栏（关键词 + #标签严格 AND）',
        anchorId: 'tasks-unified-search',
        mode: 'tasks',
        placement: 'bottom',
        tasksPaneFocus: 'list',
        summary:
          '把文字模糊搜和标签筛选合二为一：标题与正文全文模糊匹配，所有关键词与标签默认严格 AND 同时满足。',
        actions: [
          '直接输入多个词并用空格隔开（如 `登录 样式`），同时命中的任务才会留下来。',
          '输入 `#标签` 后敲空格或回车，自动转为框内 `#标签 ×` 胶囊；空输入按 Backspace 退删上一个胶囊。',
          '聚焦搜索框或点击右侧 `#` 按钮，弹出分组标签快选浮层，点选枚举组或高频标签即刻叠加。',
        ],
        tip: '防误填提示：该搜索框已显式关闭浏览器 autoComplete，不会误把登录用户名填进搜索栏。',
        keywords: ['搜索', '模糊匹配', 'and', '胶囊', 'backspace', '筛选'],
      },
      {
        id: 'tasks-quick-add',
        title: '中栏顶部单行回车 1 秒快建任务',
        anchorId: 'tasks-quick-add',
        mode: 'tasks',
        placement: 'bottom',
        tasksPaneFocus: 'list',
        summary:
          '复刻滴答清单的极速录入体验：想到什么直接敲一行标题按回车立刻建卡，无需填写冗长弹窗表单。',
        actions: [
          '在中栏顶部输入框直接输入标题后按 Enter，新任务立刻出现在清单顶部并自动选中。',
          '支持行内直接附带标签与属性，例如：`修暗色边框 #优先级.P1 #前端 #中控.主控`。',
          '系统会自动把行内 `#标签` 从标题抽离为规范标签，并同步写入优先级、中控等底层属性。',
        ],
        tip: '如果只想随手记一条灵感或知识卡，直接写标题加 `#知识` 或 `#备忘` 即可，后续再补正文。',
        keywords: ['快建', '新建', '回车', 'enter', '滴答清单', '行内标签'],
      },
      {
        id: 'tasks-single-rows',
        title: '单行极简任务列表（一屏扫 15~20 条）',
        anchorId: 'tasks-single-rows',
        mode: 'tasks',
        placement: 'right',
        tasksPaneFocus: 'list',
        summary:
          '每条任务压缩为 38~42px 清爽单行：左圈勾选完成、置顶常驻带 📌、右侧仅保留 1~2 个最高优短标，绝不花哨堆砌。',
        actions: [
          '点击行首圆圈一键勾选完成（或再次点击恢复待办），同步更新 `#状态.已完成`。',
          '常驻置顶入口（如主控与协作节点总控卡）带 📌 图标并自动固定在列表最上方。',
          '右侧仅展示 P0/P1 高优标与进行中/待拍板/中控短标，点击整行即可在右侧展开完整详情。',
        ],
        tip: '列表底层采用 react-virtuoso 虚拟滚动，就算积累几千条任务与知识卡也能丝滑滚动零卡顿。',
        keywords: ['列表', '勾选', '完成', '置顶', '单行', '虚拟滚动'],
      },
      {
        id: 'tasks-split-resize',
        title: '左 / 中 / 右三栏鼠标平滑拖拽调宽',
        anchorId: 'tasks-split-resize',
        mode: 'tasks',
        placement: 'right',
        tasksPaneFocus: 'list',
        summary:
          '桌面端三栏之间配有隐形灵敏拖拽分隔线，按屏幕大小自由分配清单与正文视野，松手自动记住你的专属比例。',
        actions: [
          '将鼠标移到左栏与中栏之间、或中栏与右栏之间的细缝，光标变为左右拉伸箭头。',
          '按住左键左右拖拽：左栏范围 160~280px，中栏范围 240~560px，右侧详情始终保底宽敞视野。',
          '调整后的宽度会自动写入 localStorage，下次刷新或重开浏览器原样恢复。',
        ],
        tip: '手机端（< 768px）自动隐藏分隔线并切为清单/详情单栏全屏流转，单手滑动更顺手。',
        keywords: ['拖拽', '分栏', '宽度', '分隔线', '三栏', '持久化'],
      },
      {
        id: 'tasks-left-views',
        title: '左侧 3 分区清爽筛选与动态组合视图',
        anchorId: 'tasks-left-views',
        mode: 'tasks',
        placement: 'right',
        tasksPaneFocus: 'list',
        summary:
          '左侧分「核心视图」「动态筛选器」「核心标签速览」三大块，把常用组合条件一键存成固定入口。',
        actions: [
          '核心视图一键切「全部任务 / 常驻入口 / 待办进行中 / 已完成」，右侧实时显示条目计数。',
          '点击「+ 新建」可保存 AND/OR/NOT 组合动态筛选器；鼠标悬停条目才浮现编辑与删除图标，视觉零噪音。',
          '下方点击任意高频 `#标签`，会直接把该标签推入顶部搜索栏胶囊，与其他条件继续 AND 叠加。',
        ],
        tip: '配合 `#状态.待拍板` 或 `#中控.主控` 保存成动态筛选器，每天早上一秒聚焦最关键事项。',
        keywords: ['视图', '左侧', '筛选器', '常驻入口', '组合筛选', '高频标签'],
      },
      {
        id: 'tasks-backup',
        title: '一键「本地备份」导出全量干净 JSON 快照',
        anchorId: 'tasks-backup',
        mode: 'tasks',
        placement: 'bottomRight',
        tasksPaneFocus: 'list',
        summary:
          '随时把全量任务、正文、标签与全部协同跟帖打包成带时间戳的纯 JSON 文件下载到本机留底，数据永远掌握在自己手里。',
        actions: [
          '点击工作清单右上角的下载图标，调用 `GET /api/tasks/export` 拉取全库最新快照。',
          '浏览器立即下载形如 `jimubots-tasks-YYYYMMDD-HHmm.json` 的干净备份文件。',
          '旁边刷新图标可随时手动同步远端或 AI 刚更新的最新任务进展。',
        ],
        tip: '重大版本升级或做离线数据库迁移前，顺手点一下本地备份是最安心的习惯。',
        keywords: ['备份', '导出', 'json', '快照', 'export', '下载'],
      },
    ],
  },

  //=== 专题 3：#属性.值 枚举下拉标签与协同详情（5 步） ===
  {
    id: 'tasks-enum-tags',
    title: '🏷️ #属性.值 枚举下拉标签与协同详情',
    subtitle: '彻底告别死板固定下拉框，用自由扩展的枚举标签、3 秒自动保存正文与原子跟帖高效协同。',
    category: '任务与知识',
    mode: 'tasks',
    estimatedSec: 80,
    badge: '核心设计',
    steps: [
      {
        id: 'tasks-enum-bar',
        title: '右侧顶部 `#属性.值` 枚举下拉胶囊栏',
        anchorId: 'tasks-enum-bar',
        mode: 'tasks',
        placement: 'bottom',
        tasksPaneFocus: 'detail',
        summary:
          '所有属性统一收进这一行轻巧胶囊：表面是清爽下拉菜单，底层存成标准 `#属性.值` 标签并双向同步状态与优先级字段。',
        actions: [
          '点击「状态」「优先级」「类型」「中控」任意胶囊，即可在轻菜单里单选切换或一键清除。',
          '切换「状态 · 已完成」或「优先级 · P0」时，自动同步底层 status/priority 字段并替换同组旧标签。',
          '任何枚举标签都能直接用于顶部搜索栏（如 `#状态.进行中`）和左侧动态筛选器。',
        ],
        tip: '同属一个属性组的标签天然互斥：从 `#优先级.P1` 改为 `P0` 时会自动替掉旧值，绝不会出现冲突双标。',
        keywords: ['枚举', '下拉', '属性', '状态', '优先级', '中控', '胶囊'],
      },
      {
        id: 'tasks-enum-settings',
        title: '「⚙️ 标签属性设置」自由扩展自定义枚举组',
        anchorId: 'tasks-enum-settings',
        mode: 'tasks',
        placement: 'bottomRight',
        tasksPaneFocus: 'detail',
        summary:
          '不写死任何业务维度！点开齿轮图标即可自由新建任意自定义枚举组，实时生效到详情下拉与搜索快选。',
        actions: [
          '点击胶囊栏末端的 ⚙️ 按钮（或顶栏右上角设置齿轮）打开「标签属性设置」弹窗。',
          '在底部输入新组名（如 `项目`）与选项（如 `v0.8, 知识库, 官网`）并选好主题色标，点添加后保存。',
          '随时可删改已有选项或点「恢复默认 4 组」回到出厂配置，删除组定义不会误删任务已有标签。',
        ],
        tip: '强烈建议按你的工作流加 1~2 组常用维度（如 `项目`、`季度`），立刻把任务台升级成个人知识库。',
        keywords: ['自定义', '枚举组', '属性设置', '项目', '选项', '齿轮'],
      },
      {
        id: 'tasks-free-tags',
        title: '普通自由 `#标签` 与「任务即知识」组织法',
        anchorId: 'tasks-free-tags',
        mode: 'tasks',
        placement: 'bottom',
        tasksPaneFocus: 'detail',
        summary:
          '除了结构化枚举胶囊，右侧同行支持随手加减任意自由 `#标签`，让每张卡片既能当待办任务、也能当长期笔记和项目记忆。',
        actions: [
          '在 `+ #标签` 输入框敲入任意主题词（自动去掉多余前导 `#`）按回车即刻挂标。',
          '点击已有 `#标签` 文本本身，直接将其加入顶部搜索栏快速查看同主题全集；点 `×` 移出该标。',
          '支持自由标签与 `#属性.值` 混用，比如一张卡同时挂 `#类型.长期知识` + `#前端` + `#架构`。',
        ],
        tip: '保持标签简短高频，配合顶部搜索框的 AND 组合，比传统多层嵌套文件夹更易检索且零重复。',
        keywords: ['自由标签', '知识库', '记忆', '笔记', '打标'],
      },
      {
        id: 'tasks-autosave-body',
        title: '标题与 Markdown 正文停手 3 秒自动保存',
        anchorId: 'tasks-autosave-body',
        mode: 'tasks',
        placement: 'top',
        tasksPaneFocus: 'detail',
        summary:
          '基于 Tiptap 富文本/Markdown 编辑器，支持写大段方案、代码块与直达链接，停手 3 秒静默自动落库，彻底省去忘点保存的焦虑。',
        actions: [
          '编辑标题或正文时，标题旁徽标会依次显示「3 秒自动保存 → 保存中… → 已自动保存 HH:mm」。',
          '想立刻落盘可直接按 `Ctrl/Cmd + Enter` 或点击绿色「保存」按钮；支持点「收起」腾出跟帖空间。',
          '需要附网页或文档地址时，直接在正文粘贴链接即可点击，告别繁琐的独立网址表单。',
        ],
        tip: '防串写保护：如果刚改完正文还没满 3 秒就点切另一张任务卡，系统会自动先把旧卡 flush 保存再切卡。',
        keywords: ['自动保存', '3秒', 'markdown', 'tiptap', '正文', 'flush', '快捷键'],
      },
      {
        id: 'tasks-atomic-replies',
        title: '底部多轮协同跟帖（单事务原子追加 + 草稿防丢）',
        anchorId: 'tasks-atomic-replies',
        mode: 'tasks',
        placement: 'top',
        tasksPaneFocus: 'detail',
        summary:
          '管理员审批、团队反馈与 AI 中控汇报统一按时间线接力沉淀在底部，人机并发回复绝不互相覆盖。',
        actions: [
          '左下角可切换发布身份（如管理员 / 人工协同 / 指定机器人），输入内容按 Enter 提交、Shift+Enter 换行。',
          '提交时走服务端单事务原子接口 `POST /api/tasks/:id/replies`，即使 AI 同秒也在写入也零覆写。',
          '写长批示中途停手 3 秒会自动暂存到浏览器本地草稿，手滑刷新页面重新点回该任务内容还在。',
        ],
        tip: '正文中放「最新定版方案与验收标准」，跟帖里放「过程推进、批示与变更记录」，信息层次最清晰。',
        keywords: ['跟帖', '回复', '协同', '原子追加', '草稿', '并发'],
      },
    ],
  },

  //=== 专题 4：Bots 对话、停止与轨迹观测（6 步） ===
  {
    id: 'bots-chat',
    title: '💬 Bots 对话、停止与轨迹观测',
    subtitle: '掌握跨端合并会话、实时状态顶栏、红色一键停止级联中止、上下文轨迹与人工审批。',
    category: 'AI 协同对话',
    mode: 'bots',
    estimatedSec: 95,
    badge: 'AI 中枢',
    steps: [
      {
        id: 'bots-selector',
        title: '机器人列表、外部渠道导入与按 Bot 隔离会话',
        anchorId: 'bots-selector',
        mode: 'bots',
        placement: 'right',
        summary:
          '左栏清爽聚焦展示全部机器人并内置「导入」外部渠道入口；每个机器人各自的历史与后台会话严格隔离在右侧「会话」页签与顶部一键切换器中。',
        actions: [
          '点击左栏任意机器人即可切换对话目标并自动回到上次查看的会话，右侧图标显示其未读或运行状态。',
          '点击机器人区块头「导入」按钮粘贴好友限时邀请链接，1 步安全接入外部渠道 Bot。',
          '在右侧「会话」页签或顶部标题一键切换器（`Ctrl/⌘+K`）中新建、搜索、按 `ses_xxxx` 定位或隐藏当前机器人的会话。',
        ],
        tip: '手机端窄屏下首屏直接展示机器人清单，进入聊天后点击顶部标题即可从底部抽屉快速切换当前机器人的会话。',
        keywords: ['机器人', '会话', '导入', '跨端', '飞书', '历史', '新会话', '分叉'],
      },
      {
        id: 'bots-context-bar',
        title: '当前会话实时上下文顶栏',
        anchorId: 'bots-context-bar',
        mode: 'bots',
        placement: 'bottom',
        summary:
          '一眼看清当前机器人、使用模型、授权工作区、会话 ID、前后台身份与实时运行中的工具步骤胶囊。',
        actions: [
          '点击 `ses_xxxx` 胶囊一键复制会话 ID，方便排障或贴到任务卡片里溯源。',
          '运行时顶栏会出现旋转的实时步骤胶囊（经 SSE 增量推流），即时告知正在跑哪个工具。',
          '若是分叉自其他会话或绑定了任务，点击「分叉自…」或 `task: xxx` 胶囊可直接跳转溯源。',
        ],
        tip: '会话结束前若发生网络抖动，前端会自动凭 `?afterSeq=` 断点续传 SSE 轨迹，不会漏掉中间步骤。',
        keywords: ['顶栏', '上下文', 'sessionid', 'sse', '状态', '模型'],
      },
      {
        id: 'bots-composer-stop',
        title: '富文本对话输入与红色「停止生成」按钮',
        anchorId: 'bots-composer-stop',
        mode: 'bots',
        placement: 'top',
        summary:
          '底部 Tiptap 输入栏支持 Markdown、代码块、停手 3 秒自动存草稿与无限连续发问；本地模型推理期间显示红色「停止生成」按钮。',
        actions: [
          '按 `Enter` 发送消息，`Shift + Enter` 换行；长段提示词停手 3 秒自动存草稿防刷新丢字。',
          '当本地机器人推理跑偏或耗时过长时，点击红色「停止生成」按钮立刻调用 `POST /api/sessions/:id/stop` 中断本地生成。',
          '发往外部 AI 的消息采用非阻塞异步派发，可随时继续发问或切换其他会话；已派发外部 AI 的消息不会通过本地停止键撤回。',
        ],
        tip: '发复杂需求时可以先说清目标与约束，若发现本地推理方向不对立刻点红按钮叫停并补充纠偏指令，最省 Token。',
        keywords: ['发送', '停止', '停止生成', '中止', 'stop', '草稿', '输入框', '级联'],
      },
      {
        id: 'bots-trace-drawer',
        title: '右侧「事件轨迹」全量观测与去重快照抽屉',
        anchorId: 'bots-trace-drawer',
        mode: 'bots',
        placement: 'bottomRight',
        summary:
          '白盒透视 AI 每一轮干了什么：查看单调递增 `seq` 事件流、模型入参、工具输出、关键变量变化与 MD5 缓存命中。',
        actions: [
          '点击顶栏右侧「事件轨迹」按钮展开观测抽屉，可切换「全部事件」或「仅关键变量变化」。',
          '带快照哈希的事件支持按需点击展开查看脱敏后的完整 Prompt 或工具输出，且前端自动内存缓存。',
          '配合工具折叠卡片，开发调试或核查模型为何做出某决策时一目了然。',
        ],
        tip: '所有轨迹快照在服务端已强制经过密钥脱敏，api_key 与密码绝不会明文出现在轨迹里。',
        keywords: ['轨迹', 'trace', '快照', 'blob', 'token', '缓存', '调试'],
      },
      {
        id: 'bots-approval-drawer',
        title: '右侧「人工审批」高危操作闸门',
        anchorId: 'bots-approval-drawer',
        mode: 'bots',
        placement: 'bottomRight',
        summary:
          '涉及高危命令、越界写入或关键修改时强制拦截等待人工拍板，未决工单会在导航栏与按钮上实时亮小红点提醒。',
        actions: [
          '点击顶栏「审批」按钮打开队列，先看低思考决策模型给出的风险等级、安全评分与大白话理由。',
          '核对工单详情与涉及工作区后，可填一句审批备注，再点击「批准」或「拒绝」。',
          '顶部支持按「待审批 / 已批准 / 已拒绝 / 全部」快速筛选历史留痕。',
        ],
        tip: '安全防线：低思考预审模型永远只做评分参考，绝不会绕过人工自动放行，杜绝自审批风险。',
        keywords: ['审批', '人工核验', '批准', '拒绝', '红点', '安全', '高危'],
      },
      {
        id: 'bots-front-bg-principle',
        title: '前台 `<= medium` 秒回 vs 后台蜂群异步执行理念',
        mode: 'bots',
        placement: 'center',
        summary:
          'JimuBots 把「即时聊天体验」和「重型代码/调研执行」解耦：前台聊得快，重活交给后台蜂群并行干。',
        actions: [
          '前台会话（`front`）思考上限锁定 `<= medium`，保证几秒内迅速响应、讨论方案不卡顿。',
          '遇到改多文件、跑全量测试或深度调研时，系统按 `turnNodeId` 节点分叉出后台蜂群（`background`）。',
          '后台干活期间你完全可以继续前台聊别的事、或去工作清单写任务，进度会自动沉淀回会话与跟帖。',
        ],
        tip: '如果发现一个会话标签显示「后台」和「分叉」，点击顶栏「分叉自…」即可一键跳回当初发起的源对话。',
        keywords: ['前台', '后台', '蜂群', 'medium', '异步', '分叉', '理念'],
      },
    ],
  },

  //=== 专题 5：工作区文件、蜂群锁与记忆检索（4 步） ===
  {
    id: 'workspace-ops',
    title: '📁 工作区文件、蜂群锁与记忆检索',
    subtitle: '安全浏览授权工作区目录与文件、实时观测后台蜂群写锁，并检索长期语义记忆。',
    category: '工作区与记忆',
    mode: 'workspace',
    estimatedSec: 65,
    badge: '白盒观测',
    steps: [
      {
        id: 'ws-selector-tree',
        title: '授权工作区切换与安全目录树',
        anchorId: 'ws-selector-tree',
        mode: 'workspace',
        placement: 'right',
        workspaceMobileTab: 'tree',
        summary:
          '左侧切换已授权的工作区，中间虚拟滚动浏览目录树并支持文件名快筛，后端强制执行路径沙箱与 `realpath` 核验。',
        actions: [
          '在最左侧点击工作区名切换上下文（手机端点左上角数据库图标打开抽屉切换）。',
          '点击目录进入下级，点顶部面包屑或「上级」快速回退；输入关键词可即时过滤当前目录文件。',
          '点击任意文本或代码文件，立刻在右侧加载只读预览。',
        ],
        tip: '路径安全防线：任何 `..` 路径穿越、软链逃逸或未授权盘符访问都会被服务端直接拦截，绝不越界读文件。',
        keywords: ['工作区', '目录树', '文件', '路径边界', '沙箱', '面包屑'],
      },
      {
        id: 'ws-file-preview',
        title: '只读文件内容即时预览与防乱序保护',
        anchorId: 'ws-file-preview',
        mode: 'workspace',
        placement: 'left',
        workspaceMobileTab: 'preview',
        summary:
          '内置代码/文本只读预览器，支持 Markdown 源码与渲染切换、一键复制，并带请求序号防乱序与 64KB 截断保护。',
        actions: [
          '点击 `.md` 文件时，右上角会出现「Markdown 渲染 / 源码模式」切换按钮，阅读文档更舒服。',
          '快速连点多个大文件时，前端凭递增请求号自动丢弃过期慢响应，绝不会把旧文件内容串贴过来。',
          '点「复制」按钮可一键复制当前展示文本；二进制文件会自动提示大小而不乱码刷屏。',
        ],
        tip: '若文件超过 64KB 会温和展示「已截断」徽标，兼顾浏览器流畅度与即时排查效率。',
        keywords: ['预览', '代码', 'markdown', '截断', '复制', '二进制'],
      },
      {
        id: 'ws-swarm-locks',
        title: '后台蜂群工作区读写锁实时观测',
        anchorId: 'ws-swarm-locks',
        mode: 'workspace',
        placement: 'top',
        workspaceMobileTab: 'preview',
        summary:
          '多个后台子工人并发协作时，写锁保障同一工作区同一时间只有一个写入者，这里可以一眼看清当前持锁者。',
        actions: [
          '蓝色「只读 readonly」允许多个调研工人并行读代码；红色「独占写 write」会排他保护写入不撞车。',
          '勾选「仅当前工作区」可聚焦排查当前目录被哪个 `batchId` 与 `childSessionId` 占用。',
          '点击右上角刷新图标实时拉取 `GET /api/swarm/locks` 最新持锁状态。',
        ],
        tip: '如果发现某个后台任务等待较久，来这里扫一眼写锁列表就能立刻确认是不是在排队等前一个写锁释放。',
        keywords: ['写锁', '读写锁', '蜂群', 'swarm', '并发', '冲突'],
      },
      {
        id: 'ws-memory-search',
        title: '语义记忆检索栏（FTS5 保底 + VGR 图谱平滑演进）',
        anchorId: 'ws-memory-search',
        mode: 'workspace',
        placement: 'top',
        workspaceMobileTab: 'preview',
        summary:
          '输入关键词 300ms 防抖检索工作区或全局长期记忆，本地 SQLite FTS5 随时兜底，并平滑对接 `:30188` VGR 向量图谱。',
        actions: [
          '在检索框输入关键词（留空则拉取最近写入的记忆条目），支持勾选「限当前工作区」按 scope 隔离检索。',
          '每条命中卡片会清晰标出检索引擎来源（`fts5` / `like` / `vgr`）、作用域与关联 `#标签`。',
          '当外部 VGR 向量服务暂不可用时，会自动无缝降级到本地 FTS5 并给出温和提示，检索永不中断。',
        ],
        tip: '重要架构决策、踩坑复盘与偏好规范沉淀进记忆库后，机器人下次开新会话也能精准记起。',
        keywords: ['记忆', '语义检索', 'fts5', 'vgr', 'memory', '防抖'],
      },
    ],
  },

  //=== 专题 6：多账号登录、用户管理与权限隔离（4 步） ===
  {
    id: 'auth-friends',
    title: '👥 多账号登录、用户管理与权限隔离',
    subtitle: '了解账号密码登录与防暴破保护、管理员创建与停用成员账号、三档权限边界与令牌兼容。',
    category: '账号与安全',
    mode: 'bots',
    estimatedSec: 70,
    badge: '安全协作',
    steps: [
      {
        id: 'auth-current-account',
        title: '当前账号卡片、改密与 429 防暴破保护',
        anchorId: 'auth-current-account',
        mode: 'bots',
        placement: 'left',
        openSettings: true,
        summary:
          '顶部展示当前登录人昵称、`@用户名` 与角色徽章，支持 6+ 位密码登录、自助改密、切换账号与安全退出吊销会话。',
        actions: [
          '点击「修改密码」展开内联改密表单（新密码至少 6 位），提交后立即生效。',
          '点击「退出登录」会先吊销服务端会话再清空浏览器本地令牌，防止公共设备残留登录态。',
          '本机回环访问会标注「本机回环」蓝标；公网访问则受全屏干净登录门户保护。',
        ],
        tip: '内置防暴破防线：同一 IP + 账号连续输错 5 次密码会触发 HTTP 429 锁定冷却 5 分钟，界面会明确提示剩余秒数。',
        keywords: ['账号', '登录', '密码', '429', '防暴破', '退出', '改密'],
      },
      {
        id: 'auth-users-mgmt',
        title: '管理员专属「👥 用户与访客管理」',
        anchorId: 'auth-users-mgmt',
        mode: 'bots',
        placement: 'left',
        openSettings: true,
        summary:
          '仅站点管理员可见：无需手动改数据库，直接在网页里为团队成员或外部访客创建账号、调整角色、重置密码或一键停用。',
        actions: [
          '点击「+ 新建用户」，填入用户名、显示名、6+ 位初始密码，选择 `member`（成员）或 `guest`（访客）角色即刻建号。',
          '忘记密码时点卡片上的「重置密码」行内输入新密码提交，无需删号重建。',
          '临时收回权限点「停用」，该账号已有会话立刻失效踢下线；系统还会自动防止误删或误停最后一名管理员。',
        ],
        tip: '如果你当前是以普通成员或受限访客身份登录，本区块会自动隐藏，属于正常的权限隔离表现。',
        keywords: ['用户管理', '权限', '开号', '停用', '重置密码', '管理员'],
      },
      {
        id: 'auth-role-matrix',
        title: '三档权限隔离边界（管理员 / 成员 / 访客）',
        mode: 'bots',
        placement: 'center',
        openSettings: true,
        summary:
          '清晰的最小权限矩阵，既能让协作成员高效使用 AI 对话与工作流，又坚决守住系统全局配置、密钥与隐私边界。',
        actions: [
          '管理员：拥有全部对话、任务、工作区、配置重载、审批拍板与账号管理全权。',
          '成员（`member`）：可正常使用对话、任务清单与授权工作区，但禁止修改全局配置和管理其他账号。',
          '访客（`guest`）：仅限受控问答与只读体验，无法碰触敏感配置、私密任务与未授权工作区。',
        ],
        tip: '为外部体验人员授权时优先创建受限访客或限定工作区的成员账号，用完随时一键停用最稳妥。',
        keywords: ['权限', '角色', '管理员', 'member', 'guest', '隔离', '隐私'],
      },
      {
        id: 'auth-token-fallback',
        title: '远端访问令牌兼容入口（`server.token` / `worker_relay`）',
        anchorId: 'auth-token-fallback',
        mode: 'bots',
        placement: 'left',
        openSettings: true,
        summary:
          '在多账号体系之外，完整保留原有静态 `server.token` 与远端节点中继（`worker_relay`）Bearer 令牌登录兼容通道。',
        actions: [
          '点击「配置远端令牌」可直接切换至登录弹窗的「🔑 令牌登录」标签页填入静态 Token。',
          '自动化脚本、远端 Relay 节点或老客户端仍可继续通过 `Authorization: Bearer <token>` 无缝接入。',
          '下方所有配置快照里的 `api_key`、`token`、`password_scrypt` 均已强制脱敏为 `***`。',
        ],
        tip: '日常浏览器登录推荐优先使用「账号密码」方式，每个会话独立可随时单独吊销，比共享静态令牌更安全。',
        keywords: ['令牌', 'token', 'bearer', 'worker_relay', '密钥脱敏', '脱敏'],
      },
    ],
  },

  //=== 专题 7：平台架构 4~6 组块速通（4 步） ===
  {
    id: 'arch-tutorial',
    title: '🧭 平台架构 4~6 组块速通',
    subtitle: '用人类 4~6 工作记忆组块模型，3 分钟看透核心骨架边界、MD5 前缀缓存与 4 层同心圆依赖。',
    category: '架构原理',
    mode: 'tutorial',
    estimatedSec: 75,
    badge: '知其所以然',
    steps: [
      {
        id: 'tut-status-banner',
        title: '架构实况横幅与 7 张原图直达',
        anchorId: 'tut-status-banner',
        mode: 'tutorial',
        placement: 'bottom',
        tutorialTab: 'overview',
        summary:
          '顶部横幅同步展示真实内核版本、核心骨架代码规模绿区指标与在线机器人数量，并一键打开 `./arch/` 7 张高清架构原图。',
        actions: [
          '点击「🔦 交互式实地引导」随时呼出全站引导目录，或在下方快捷栏一键启动任意专题聚光灯。',
          '点击「🗺️ 打开原 7 张大图」在新标签页查看完整架构图谱，离线内置打包永不 404。',
          '点击「📋 回到工作清单」一秒跳回日常高频任务流。',
        ],
        tip: '所有教程内容均离线随 `dist/web/` 打包，不依赖任何外部 CDN，内网隔离环境也能完整浏览。',
        keywords: ['架构', '核心骨架', '600行', '原图', '横幅', '离线'],
      },
      {
        id: 'tut-view-tabs',
        title: '3 大认知视角切换（拒绝 20 页长文档轰炸）',
        anchorId: 'tut-view-tabs',
        mode: 'tutorial',
        placement: 'bottom',
        tutorialTab: 'overview',
        summary:
          '严格遵循认知心理学 4~6 组块容量限制，把全平台拆成「5 组块全景」「4 步主链路与缓存」「4 层同心圆」三个轻量视角。',
        actions: [
          '点「🗺️ 全景 5 组块」先建立 Session / Task / Memory / Tool / Event 五个最小原子概念。',
          '点「🧭 4 步主链路 & 缓存实演」动手切冷启动 / 96% 命中 / `<context-delta>` 模拟看省钱原理。',
          '点「🧅 4 层同心圆依赖 + 7 图下钻」点选圆环看懂单向依赖红线。',
        ],
        tip: '手机端会自动把页签文案内敛为「5 组块 / 主链路 / 同心圆」三等分均摊，保证单行不换行、不爆宽。',
        keywords: ['视角', '组块', '主链路', '缓存模拟器', '认知'],
      },
      {
        id: 'tut-five-chunks',
        title: '全景 5 组块排他展开与主链路缓存实演',
        anchorId: 'tut-five-chunks',
        mode: 'tutorial',
        placement: 'top',
        tutorialTab: 'overview',
        summary:
          '5 张大卡采用排他手风琴展开：默认一句大白话扫清全貌，点开单张再看核心文件路径、单对象契约与不可妥协的工程红线。',
        actions: [
          '逐一点击 ①~⑤ 组块卡片，当前只展开一张，始终把注意力聚焦在一个主题上。',
          '切换到「主链路」视角后，点击 MD5 缓存模拟器的 3 个场景按钮，直观观察头部冻结区如何保住 96% 缓存。',
          '记住黄金法则：头部永不塞抖动时间戳，变化量一律以 `<context-delta>` 追加在尾部。',
        ],
        tip: '这套「头部冻结 + 尾部增量」设计就是 JimuBots 多轮长对话依然秒回且大幅省 Token 费用的核心密码。',
        keywords: ['手风琴', '五组块', 'md5', '缓存', 'context-delta', '红线'],
      },
      {
        id: 'tut-onion-layers',
        title: '4 层同心圆依赖 SVG 与 7 图下钻',
        anchorId: 'tut-onion-layers',
        mode: 'tutorial',
        placement: 'top',
        tutorialTab: 'layers',
        summary:
          '直接点击交互式 SVG 同心圆的任意一环，立刻看清从外向内单向依赖规则：圆心核心骨架 0 反向依赖任何插件。',
        actions: [
          '点击圆心「1 核心骨架」查看 `Main / Resources / Sessions / Tools` 零插件依赖的边界原则。',
          '依次点击「2 底座」「3 编排安全」「4 渠道与壳」，看清每个插件挂在哪一层、只允许向哪一层调用。',
          '继续向下滚动即可逐张打开 7 张架构大图速查，按需下钻到任意技术细节。',
        ],
        tip: '因为外圈插件可插拔、圆心核心骨架零耦合，才能做到单仓极简、工程规范由自动化规则兜底不腐化。',
        keywords: ['同心圆', 'svg', '依赖', '边界', '插件', '洋葱'],
      },
    ],
  },
];

/**
 * 按专题 ID 查找完整引导专题定义。
 * @param topicId 目标专题 ID。
 * @returns 匹配的专题对象或 undefined。
 */
export function getGuideTopicById(topicId: string): GuideTopicSpec | undefined {
  return GUIDE_TOPICS.find((topicItem) => topicItem.id === topicId);
}

/**
 * 校验并规整未知来源（localStorage 或后端 preferences）的已完成专题 ID 数组。
 * @param rawValue 原始数组值（非数组或 undefined 时返回 undefined 以保留本地兜底）。
 * @returns 合法去重的专题 ID 数组或 undefined。
 */
export function normalizeCompletedGuideIds(rawValue: unknown): string[] | undefined {
  if (!Array.isArray(rawValue)) return undefined;

  const validTopicIds = new Set(GUIDE_TOPICS.map((topicItem) => topicItem.id));
  const uniqueIds: string[] = [];
  const seenIds = new Set<string>();
  for (const rawItem of rawValue) {
    if (typeof rawItem !== 'string') {
      continue;
    }
    const trimmedId = rawItem.trim();
    if (!validTopicIds.has(trimmedId) || seenIds.has(trimmedId)) {
      continue;
    }
    seenIds.add(trimmedId);
    uniqueIds.push(trimmedId);
  }
  return uniqueIds;
}

/**
 * 将规整后的已完成专题 ID 列表覆盖写入浏览器 localStorage 本地缓存。
 * @param topicIds 已完成的专题 ID 列表。
 * @returns 规整后的最终 ID 列表。
 */
export function saveCompletedGuideIds(topicIds: readonly string[]): string[] {
  const normalizedIds = normalizeCompletedGuideIds(topicIds) ?? [];
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      window.localStorage.setItem(COMPLETED_GUIDES_STORAGE_KEY, JSON.stringify(normalizedIds));
    }
  } catch {
    return normalizedIds;
  }
  return normalizedIds;
}

/**
 * 读取浏览器 localStorage 中已完成的交互引导专题 ID 列表（异常或损坏数据安全降级为空数组）。
 * @returns 已完成且合法的专题 ID 数组（去重）。
 */
export function loadCompletedGuideIds(): string[] {
  try {
    if (typeof window === 'undefined' || window.localStorage === undefined) return [];

    const rawText = window.localStorage.getItem(COMPLETED_GUIDES_STORAGE_KEY);
    if (rawText === null || rawText.trim().length === 0) return [];

    const parsed: unknown = JSON.parse(rawText);
    return normalizeCompletedGuideIds(parsed) ?? [];
  } catch {
    return [];
  }
}

/**
 * 将指定专题标记为已完成并持久化到 localStorage。
 * @param topicId 已学完的专题 ID。
 * @returns 更新后的已完成专题 ID 列表。
 */
export function markGuideCompleted(topicId: string): string[] {
  const cleanId = topicId.trim();
  const existingIds = loadCompletedGuideIds();
  if (cleanId.length === 0 || getGuideTopicById(cleanId) === undefined) return existingIds;

  let nextIds = existingIds;
  if (!existingIds.includes(cleanId)) {
    nextIds = [...existingIds, cleanId];
  }
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      window.localStorage.setItem(COMPLETED_GUIDES_STORAGE_KEY, JSON.stringify(nextIds));
    }
  } catch {
    return nextIds;
  }
  return nextIds;
}

/**
 * 清空所有已完成的交互引导学习进度（重置 localStorage 键）。
 * @returns 重置后的空数组。
 */
export function resetCompletedGuides(): string[] {
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      window.localStorage.removeItem(COMPLETED_GUIDES_STORAGE_KEY);
    }
  } catch {
    return [];
  }
  return [];
}

/**
 * 拼接单条步骤用于关键词模糊检索的小写语料文本。
 * @param stepItem 引导步骤定义。
 * @returns 归一化小写检索文本。
 */
function buildStepSearchText(stepItem: GuideStepSpec): string {
  const parts = [
    stepItem.id,
    stepItem.title,
    stepItem.summary,
    stepItem.tip,
    ...stepItem.actions,
    ...(stepItem.keywords ?? []),
  ];
  return parts.join(' ').toLowerCase();
}

/**
 * 按关键词过滤交互引导专题并匹配具体步骤，同时将匹配当前页面 `preferredMode` 的专题置顶推荐。
 * @param query 用户输入的搜索词（空格分隔多个词按严格 AND 匹配）。
 * @param preferredMode 当前用户所在主页面模式（匹配该模式的专题排到首位）。
 * @returns 排序后的专题匹配结果列表。
 */
export function filterGuideTopics(
  query: string,
  preferredMode?: types.PrimaryConsoleMode,
): GuideTopicFilterResult[] {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter((tokenText) => tokenText.length > 0);

  const matchedResults: Array<{ readonly orderIdx: number; readonly result: GuideTopicFilterResult }> = [];

  for (let topicIdx = 0; topicIdx < GUIDE_TOPICS.length; topicIdx += 1) {
    const topicItem = GUIDE_TOPICS[topicIdx];
    if (topicItem === undefined) {
      continue;
    }

    const isRecommended = preferredMode !== undefined && topicItem.mode === preferredMode;
    if (tokens.length === 0) {
      matchedResults.push({
        orderIdx: topicIdx,
        result: {
          topic: topicItem,
          isRecommendedForMode: isRecommended,
          matchedStepIds: [],
        },
      });
      continue;
    }

    const topicHeaderText = [
      topicItem.id,
      topicItem.title,
      topicItem.subtitle,
      topicItem.category,
      topicItem.badge,
    ]
      .join(' ')
      .toLowerCase();

    const matchedStepIds: string[] = [];
    const allStepTexts: string[] = [];
    for (const stepItem of topicItem.steps) {
      const stepText = buildStepSearchText(stepItem);
      allStepTexts.push(stepText);
      const stepAndHeaderText = `${topicHeaderText} ${stepText}`;
      const stepDirectHit = tokens.every((tk) => stepText.includes(tk));
      const stepCrossHit = !tokens.every((tk) => topicHeaderText.includes(tk))
        && tokens.every((tk) => stepAndHeaderText.includes(tk));
      if (stepDirectHit || stepCrossHit) {
        matchedStepIds.push(stepItem.id);
      }
    }

    const fullTopicText = `${topicHeaderText} ${allStepTexts.join(' ')}`;
    const topicHit = tokens.every((tk) => fullTopicText.includes(tk));
    if (!topicHit) {
      continue;
    }

    matchedResults.push({
      orderIdx: topicIdx,
      result: {
        topic: topicItem,
        isRecommendedForMode: isRecommended,
        matchedStepIds,
      },
    });
  }

  //M 排序规则：命中当前页面模式的专题优先置顶，同组内维持原始阅读顺序。
  matchedResults.sort((leftEntry, rightEntry) => {
    if (leftEntry.result.isRecommendedForMode !== rightEntry.result.isRecommendedForMode) {
      if (leftEntry.result.isRecommendedForMode) return -1;

      return 1;
    }
    return leftEntry.orderIdx - rightEntry.orderIdx;
  });

  return matchedResults.map((entry) => entry.result);
}
