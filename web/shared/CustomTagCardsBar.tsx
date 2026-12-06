/**
 * 积木 AI 公共「自定义标签筛选卡片栏」组件（CustomTagCardsBar）：
 * 1. 支持「全部」、智能预设卡片与用户自建多标签/分类组合卡片；
 * 2. 点击卡片立即应用或反选筛选；通过 localStorage 缓存 + GET/PATCH ./api/auth/preferences 持久化。
 * 挂载方：KnowledgeBoard.tsx、ChecklistBoard.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as react from 'react';
import * as httpBase from '../core/HttpBase.ts';
import * as errorUtils from '../utils/ErrorUtils.ts';
import * as formatUtils from '../utils/FormatUtils.ts';
import * as storageUtils from '../utils/StorageUtils.ts';

/** 标签组合筛选逻辑模式（同时包含全部 AND / 包含任一 OR）。 */
export type CustomTagMatchMode = 'and' | 'or';

/** 单条自定义标签筛选卡片数据结构。 */
export interface CustomTagCard {
  readonly id: string;                 /** 卡片唯一标识符 */
  readonly name: string;               /** 卡片展示名称 */
  readonly tags: readonly string[];    /** 绑定的 #标签 列表（不含井号） */
  readonly tagMode?: CustomTagMatchMode; /** 多标签组合筛选逻辑（默认 'and'） */
  readonly category?: string;          /** 可选绑定的知识库分类名称 */
}

/** 自定义标签筛选卡片栏组件属性契约。 */
export interface CustomTagCardsBarProps {
  readonly prefKey: 'kbCustomCards' | 'checklistCustomCards'; /** 偏好持久化键名 */
  readonly activeTags: readonly string[];                     /** 当前激活筛选的标签列表 */
  readonly activeTagMode?: CustomTagMatchMode;                /** 当前激活的标签组合逻辑 */
  readonly activeCategory?: string;                           /** 可选当前激活筛选的分类名称 */
  readonly availableTags: readonly string[];                  /** 候选可用标签列表 */
  readonly availableCategories?: readonly string[];           /** 可选候选分类列表 */
  readonly onApplyFilter: (input: {                          /** 点击卡片应用或取消筛选回调 */
    readonly tags: readonly string[];
    readonly tagMode?: CustomTagMatchMode;
    readonly category?: string;
  }) => void;
}

const CACHE_PREFIX = 'jb:custom-tag-cards:';

/** 规范化任意未知值为合法 CustomTagCard 数组。 */
function normalizeCustomCards(raw: unknown): readonly CustomTagCard[] {
  if (!Array.isArray(raw)) return [];

  const result: CustomTagCard[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    let id = '';
    if (typeof rec.id === 'string') { id = rec.id.trim(); }
    let name = '';
    if (typeof rec.name === 'string') { name = rec.name.trim(); }
    const tags = formatUtils.normalizeTagList({ raw: rec.tags });
    let tagMode: CustomTagMatchMode | undefined;
    if (rec.tagMode === 'and') { tagMode = 'and'; }
    if (rec.tagMode === 'or') { tagMode = 'or'; }
    let category: string | undefined;
    if (typeof rec.category === 'string' && rec.category.trim().length > 0) { category = rec.category.trim(); }
    if (id.length === 0 || name.length === 0 || seenIds.has(id) || (tags.length === 0 && category === undefined)) {
      continue;
    }
    seenIds.add(id);
    result.push({ id, name, tags, tagMode, category });
  }
  return result;
}

/** 读取本地缓存的自定义标签卡片数组。 */
function readCachedCards(prefKey: string): readonly CustomTagCard[] {
  const raw = storageUtils.readStorageString({ key: `${CACHE_PREFIX}${prefKey}` });
  if (raw.trim().length === 0) return [];

  try {
    return normalizeCustomCards(JSON.parse(raw));
  } catch {
    return [];
  }
}

/** 构建未自建卡片时的智能默认推荐卡片列表。 */
function buildSmartPresets(input: {
  readonly prefKey: 'kbCustomCards' | 'checklistCustomCards';
  readonly availableTags: readonly string[];
}): readonly CustomTagCard[] {
  if (input.availableTags.length > 0) {
    return input.availableTags.slice(0, 4).map((tag) => ({ id: `preset::${tag}`, name: `#${tag}`, tags: [tag] }));
  }
  if (input.prefKey === 'kbCustomCards') {
    return [
      { id: 'preset::biz', name: '商业变现', tags: ['商业变现'] },
      { id: 'preset::spec', name: '核心规范', tags: ['核心规范'] },
      { id: 'preset::pending', name: '待拍板', tags: ['待拍板'] },
    ];
  }
  return [
    { id: 'preset::core', name: '核心推进', tags: ['核心'] },
    { id: 'preset::arch', name: '架构设计', tags: ['架构'] },
    { id: 'preset::pending', name: '待拍板', tags: ['待拍板'] },
  ];
}

/** 判断指定卡片当前是否与激活筛选条件完全匹配。 */
function isCardMatched(input: {
  readonly card: CustomTagCard;
  readonly activeTags: readonly string[];
  readonly activeTagMode?: CustomTagMatchMode;
  readonly activeCategory?: string;
}): boolean {
  const { card, activeTags, activeTagMode, activeCategory } = input;
  if (card.tags.length !== activeTags.length) return false;

  for (const tag of card.tags) { if (!activeTags.includes(tag)) return false; }
  if (card.tags.length > 1 && activeTagMode !== undefined) {
    let cardMode: CustomTagMatchMode = 'and';
    if (card.tagMode === 'or') { cardMode = 'or'; }
    if (cardMode !== activeTagMode) return false;
  }
  let cleanActiveCat = '';
  if (activeCategory !== undefined) { cleanActiveCat = activeCategory.trim(); }
  let cleanCardCat = '';
  if (card.category !== undefined) { cleanCardCat = card.category.trim(); }
  return cleanActiveCat === cleanCardCat;
}

/**
 * 渲染横向自定义标签筛选卡片栏，支持智能预设、组合标签筛选与偏好持久化增删。
 * 挂载方：KnowledgeBoard.tsx、ChecklistBoard.tsx。
 * @param props 偏好键、当前激活标签/分类、候选标签与筛选回调。
 * @returns 自定义标签筛选卡片栏 JSX 元素。
 */
export function CustomTagCardsBar(props: CustomTagCardsBarProps): react.JSX.Element {
  const { message: antdMsg } = antd.App.useApp();
  const [customCards, setCustomCards] = react.useState<readonly CustomTagCard[]>(
    () => readCachedCards(props.prefKey),
  );
  const [modalOpen, setModalOpen] = react.useState<boolean>(false);
  const [nameDraft, setNameDraft] = react.useState<string>('');
  const [tagsDraft, setTagsDraft] = react.useState<readonly string[]>([]);
  const [tagModeDraft, setTagModeDraft] = react.useState<CustomTagMatchMode>('and');
  const [categoryDraft, setCategoryDraft] = react.useState<string>('');
  const [saving, setSaving] = react.useState<boolean>(false);

  react.useEffect(() => {
    setCustomCards(readCachedCards(props.prefKey));
    let cancelled = false;
    void httpBase.requestJson<{ readonly preferences?: Record<string, unknown> }>({
      path: './api/auth/preferences', reason: '读取自定义标签筛选卡片配置', silent: true,
    }).then((res) => {
      if (cancelled || res.preferences === undefined) return;

      const rawList = res.preferences[props.prefKey];
      if (!Array.isArray(rawList)) return;

      const normalized = normalizeCustomCards(rawList);
      setCustomCards(normalized);
      storageUtils.writeStorageJson({ key: `${CACHE_PREFIX}${props.prefKey}`, value: normalized });
    }, () => undefined);
    return () => { cancelled = true; };
  }, [props.prefKey]);

  const persistCards = async (nextCards: readonly CustomTagCard[]): Promise<void> => {
    setCustomCards(nextCards);
    storageUtils.writeStorageJson({ key: `${CACHE_PREFIX}${props.prefKey}`, value: nextCards });
    await httpBase.requestJson({
      path: './api/auth/preferences', method: 'PATCH', silent: true,
      body: { preferences: { [props.prefKey]: nextCards } }, reason: '持久化自定义标签筛选卡片配置',
    });
  };

  const handleSaveCard = async (): Promise<void> => {
    const cleanName = nameDraft.trim();
    const cleanTags = formatUtils.normalizeTagList({ raw: tagsDraft });
    const cleanCat = categoryDraft.trim();
    if (cleanName.length === 0 || (cleanTags.length === 0 && cleanCat.length === 0) || saving) { return; }

    let category: string | undefined;
    if (cleanCat.length > 0) { category = cleanCat; }
    const newCard: CustomTagCard = {
      id: `card_${String(Date.now())}`,
      name: cleanName,
      tags: cleanTags,
      tagMode: tagModeDraft,
      category,
    };
    setSaving(true);
    try {
      await persistCards([...customCards, newCard]);
      setModalOpen(false);
      setNameDraft('');
      setTagsDraft([]);
      setTagModeDraft('and');
      setCategoryDraft('');
      void antdMsg.success(`已添加筛选卡片「${cleanName}」`);
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '保存自定义标签卡片失败' }));
    } finally { setSaving(false); }
  };

  const handleRemoveCard = async (cardId: string): Promise<void> => {
    try {
      await persistCards(customCards.filter((c) => c.id !== cardId));
      void antdMsg.success('已移除自定义筛选卡片');
    } catch (err: unknown) {
      void antdMsg.error(errorUtils.extractErrorMessage({ err, fallback: '移除筛选卡片失败' }));
    }
  };

  const showPresets = customCards.length === 0;
  let visibleCards = customCards;
  if (showPresets) { visibleCards = buildSmartPresets({ prefKey: props.prefKey, availableTags: props.availableTags }); }
  const isAllActive = props.activeTags.length === 0 && (props.activeCategory ?? '').trim().length === 0;
  const tagSelectOpts = props.availableTags.map((t) => ({ value: t, label: `#${t}` }));
  const catAutoOpts = (props.availableCategories ?? []).map((c) => ({ value: c, label: c }));

  return (
    <div className="jb-custom-tag-cards" role="region" aria-label="自定义标签筛选卡片栏">
      <button type="button" className="jb-custom-tag-cards__item" data-active={isAllActive}
        onClick={() => props.onApplyFilter({ tags: [], category: '' })}>
        <span>全部</span>
      </button>
      {visibleCards.map((card) => {
        const active = isCardMatched({
          card,
          activeTags: props.activeTags,
          activeTagMode: props.activeTagMode,
          activeCategory: props.activeCategory,
        });
        let cardMode: CustomTagMatchMode = 'and';
        let modeBadgeLabel = '且';
        if (card.tagMode === 'or') {
          cardMode = 'or';
          modeBadgeLabel = '或';
        }
        return (
          <div key={card.id} className="jb-custom-tag-cards__chip" data-active={active} data-preset={showPresets}>
            <button type="button" className="jb-custom-tag-cards__chip-btn"
              title={`点击筛选（${modeBadgeLabel}）：${card.tags.map((t) => `#${t}`).join(' ')}`}
              onClick={() => {
                if (active) { props.onApplyFilter({ tags: [], category: '' }); return; }
                props.onApplyFilter({ tags: card.tags, tagMode: cardMode, category: card.category });
              }}>
              <span className="jb-custom-tag-cards__name">{card.name}</span>
              {card.tags.length > 1 && (
                <span className="jb-custom-tag-cards__mode" data-mode={cardMode}>{modeBadgeLabel}</span>
              )}
              {card.tags.length > 1 && <span className="jb-custom-tag-cards__badge">{String(card.tags.length)}</span>}
            </button>
            {!showPresets && (
              <button type="button" className="jb-custom-tag-cards__del" aria-label={`删除卡片 ${card.name}`}
                title="移除此筛选卡片" onClick={() => void handleRemoveCard(card.id)}>×</button>
            )}
          </div>
        );
      })}
      <button type="button" className="jb-custom-tag-cards__add" onClick={() => setModalOpen(true)}>
        <antdIcons.PlusOutlined /><span>自定义标签卡片</span>
      </button>
      <antd.Modal title="新建自定义标签筛选卡片" open={modalOpen} confirmLoading={saving} okText="保存卡片"
        cancelText="取消" onCancel={() => { if (!saving) { setModalOpen(false); } }}
        onOk={() => void handleSaveCard()}
        okButtonProps={{
          disabled: nameDraft.trim().length === 0 || (tagsDraft.length === 0 && categoryDraft.trim().length === 0),
        }}>
        <div className="jb-modal-form">
          <div className="jb-modal-field">
            <label className="jb-modal-label">卡片名称（如：商业变现 / 核心规范 / 待拍板）</label>
            <antd.Input maxLength={32} value={nameDraft} placeholder="输入快捷筛选卡片名称…"
              onChange={(ev) => setNameDraft(ev.target.value)} />
          </div>
          <div className="jb-modal-field">
            <label className="jb-modal-label">包含 #标签（可多选或输入新标签回车）</label>
            <antd.Select<string[]> mode="tags" className="jb-full-width" value={[...tagsDraft]}
              options={tagSelectOpts} placeholder="选择或输入 #标签…"
              onChange={(vals) => setTagsDraft(formatUtils.normalizeTagList({ raw: vals }))} />
          </div>
          <div className="jb-modal-field">
            <label className="jb-modal-label">标签组合逻辑</label>
            <antd.Radio.Group
              value={tagModeDraft}
              onChange={(ev) => {
                const rawVal: unknown = ev.target.value;
                if (rawVal === 'and' || rawVal === 'or') {
                  setTagModeDraft(rawVal);
                }
              }}
            >
              <antd.Radio value="and">同时包含全部标签（且 AND）</antd.Radio>
              <antd.Radio value="or">包含任一标签（或 OR）</antd.Radio>
            </antd.Radio.Group>
          </div>
          {props.availableCategories !== undefined && (
            <div className="jb-modal-field">
              <label className="jb-modal-label">可选绑定分类</label>
              <antd.AutoComplete allowClear className="jb-full-width" value={categoryDraft} options={catAutoOpts}
                placeholder="不限分类（或选择/输入自定义分类）…" onChange={(val) => setCategoryDraft(val)} />
            </div>
          )}
        </div>
      </antd.Modal>
    </div>
  );
}
