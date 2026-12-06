/**
 * 积木 AI TipTap 富文本编辑器工具栏组件（RichTextToolbar）：
 * 1. 集成 H1/H2/H3、加粗/斜体/删除/行内代码、无序/有序列表、引用、代码块、分割线、链接、
 *    上传图片（📷）、挂载文件附件（📎）、撤销/重做以及「源码 / 可视化」一键切换；
 * 2. 支持 compact 紧凑模式，供进展记录块与聊天富文本切换模式轻量嵌入；
 * 3. 调用方：web/shared/RichTextEditor.tsx。
 */
import * as antdIcons from '@ant-design/icons';
import * as antd from 'antd';
import * as tiptapReact from '@tiptap/react';
import * as react from 'react';

/** 工具栏当前格式激活态快照结构。 */
interface ToolbarActiveState {
  /** 是否处于一级标题。 */
  readonly h1: boolean;
  /** 是否处于二级标题。 */
  readonly h2: boolean;
  /** 是否处于三级标题。 */
  readonly h3: boolean;
  /** 是否处于加粗。 */
  readonly bold: boolean;
  /** 是否处于斜体。 */
  readonly italic: boolean;
  /** 是否处于删除线。 */
  readonly strike: boolean;
  /** 是否处于行内代码。 */
  readonly code: boolean;
  /** 是否处于无序列表。 */
  readonly bulletList: boolean;
  /** 是否处于有序列表。 */
  readonly orderedList: boolean;
  /** 是否处于引用块。 */
  readonly blockquote: boolean;
  /** 是否处于代码块。 */
  readonly codeBlock: boolean;
  /** 是否处于链接选区。 */
  readonly link: boolean;
  /** 当前是否允许撤销。 */
  readonly canUndo: boolean;
  /** 当前是否允许重做。 */
  readonly canRedo: boolean;
}

/** 富文本工具栏组件属性契约。 */
export interface RichTextToolbarProps {
  /** 当前 TipTap 编辑器实例。 */
  readonly editor: tiptapReact.Editor | null;
  /** 当前展示模式（所见即所得 wysiwyg / Markdown 源码 source）。 */
  readonly mode: 'wysiwyg' | 'source';
  /** 是否启用紧凑工具栏（用于记录块与聊天输入区）。 */
  readonly compact?: boolean;
  /** 编辑器是否处于禁用只读态。 */
  readonly disabled?: boolean;
  /** 是否正在上传附件或图片。 */
  readonly uploading?: boolean;
  /** 切换「所见即所得 / 源码」模式回调。 */
  readonly onToggleMode: () => void;
  /** 选择本地图片或通用文件后触发上传回调。 */
  readonly onPickFiles: (files: readonly File[]) => void;
}

/** 默认未就绪状态下的格式状态快照。 */
const EMPTY_TOOLBAR_STATE: ToolbarActiveState = {
  h1: false,
  h2: false,
  h3: false,
  bold: false,
  italic: false,
  strike: false,
  code: false,
  bulletList: false,
  orderedList: false,
  blockquote: false,
  codeBlock: false,
  link: false,
  canUndo: false,
  canRedo: false,
};

/**
 * 渲染单枚富文本工具栏图标按钮。
 * @param props 按钮标题、激活态、禁用态、点击回调与内容。
 * @returns 工具栏按钮 JSX 元素。
 */
function ToolbarBtn(props: {
  /** 鼠标悬停中文提示标题。 */
  readonly title: string;
  /** 当前格式是否激活高亮。 */
  readonly active?: boolean;
  /** 按钮是否禁用。 */
  readonly disabled?: boolean;
  /** 点击触发格式指令回调。 */
  readonly onClick: () => void;
  /** 按钮内图标或短标签。 */
  readonly children: react.ReactNode;
}): react.JSX.Element {
  return (
    <antd.Tooltip title={props.title}>
      <button
        type="button"
        className="jb-rt-tool-btn"
        data-active={props.active === true}
        disabled={props.disabled === true}
        aria-label={props.title}
        onMouseDown={(ev) => ev.preventDefault()}
        onClick={props.onClick}
      >
        {props.children}
      </button>
    </antd.Tooltip>
  );
}

/**
 * 渲染 TipTap 富文本编辑器工具栏（支持完整版与紧凑版，内置链接弹窗与图片/附件上传按钮）。
 * 调用方：web/shared/RichTextEditor.tsx。
 * @param props 编辑器实例、模式状态、上传回调与紧凑开关。
 * @returns 工具栏 JSX 元素。
 */
export function RichTextToolbar(props: RichTextToolbarProps): react.JSX.Element {

  //==========================================================
  //  1. 订阅编辑器实时格式状态并初始化链接弹窗与隐藏文件选择器
  //==========================================================
  const editor = props.editor;
  const isSourceMode = props.mode === 'source';
  const formatDisabled = props.disabled === true || isSourceMode || editor === null;
  const uploadDisabled = props.disabled === true || props.uploading === true;
  const isCompact = props.compact === true;

  /** 插入/编辑超链接弹出框开关态。 */
  const [linkOpen, setLinkOpen] = react.useState<boolean>(false);
  /** 链接弹出框输入的 URL 草稿。 */
  const [linkUrlDraft, setLinkUrlDraft] = react.useState<string>('');
  /** 隐藏图片文件选择 input 引用。 */
  const imageInputRef = react.useRef<HTMLInputElement | null>(null);
  /** 隐藏通用附件文件选择 input 引用。 */
  const fileInputRef = react.useRef<HTMLInputElement | null>(null);

  const liveState = tiptapReact.useEditorState({
    editor,
    selector: (ctx): ToolbarActiveState => {
      const ed = ctx.editor;
      if (ed === null) return EMPTY_TOOLBAR_STATE;

      return {
        h1: ed.isActive('heading', { level: 1 }),
        h2: ed.isActive('heading', { level: 2 }),
        h3: ed.isActive('heading', { level: 3 }),
        bold: ed.isActive('bold'),
        italic: ed.isActive('italic'),
        strike: ed.isActive('strike'),
        code: ed.isActive('code'),
        bulletList: ed.isActive('bulletList'),
        orderedList: ed.isActive('orderedList'),
        blockquote: ed.isActive('blockquote'),
        codeBlock: ed.isActive('codeBlock'),
        link: ed.isActive('link'),
        canUndo: ed.can().chain().focus().undo().run(),
        canRedo: ed.can().chain().focus().redo().run(),
      };
    },
  });

  let state = EMPTY_TOOLBAR_STATE;
  if (liveState !== null) {
    state = liveState;
  }

  //==========================================================
  //  2. 处理链接设置、本地文件选区回调与格式命令分派
  //==========================================================
  const handleOpenLinkPopover = (nextOpen: boolean): void => {
    if (nextOpen && editor !== null) {
      const attrs = editor.getAttributes('link') as Record<string, unknown>;
      let existingHref = '';
      if (typeof attrs.href === 'string') {
        existingHref = attrs.href;
      }
      setLinkUrlDraft(existingHref);
    }
    setLinkOpen(nextOpen);
  };

  const handleApplyLink = (): void => {
    if (editor === null) return;

    const cleanUrl = linkUrlDraft.trim();
    if (cleanUrl.length === 0) {
      editor.chain().focus().unsetLink().run();
      setLinkOpen(false);
      return;
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href: cleanUrl }).run();
    setLinkOpen(false);
  };

  const handleFileInputChange = (ev: react.ChangeEvent<HTMLInputElement>): void => {
    const fileList = ev.target.files;
    if (fileList === null || fileList.length === 0) return;

    const picked: File[] = [];
    for (let idx = 0; idx < fileList.length; idx += 1) {
      const f = fileList.item(idx);
      if (f !== null) {
        picked.push(f);
      }
    }
    ev.target.value = '';
    if (picked.length > 0) {
      props.onPickFiles(picked);
    }
  };

  let modeLabel = '源码';
  let modeTitle = '切换为 Markdown 源码编辑';
  let modeIcon = <antdIcons.CodeOutlined />;
  if (isSourceMode) {
    modeLabel = '可视化';
    modeTitle = '切换回所见即所得富文本视图';
    modeIcon = <antdIcons.FormOutlined />;
  }

  //==========================================================
  //  3. 渲染分组格式按钮、图片/附件上传与「源码/可视化」开关
  //==========================================================
  return (
    <div className="jb-rt-toolbar" data-compact={isCompact} role="toolbar" aria-label="富文本格式工具栏">
      <input
        ref={imageInputRef}
        type="file"
        accept="image/*"
        multiple
        className="jb-rt-hidden-input"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFileInputChange}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="jb-rt-hidden-input"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFileInputChange}
      />

      <div className="jb-rt-toolbar__left">
        {!isCompact && (
          <div className="jb-rt-toolbar__group">
            <ToolbarBtn
              title="一级标题 (H1)"
              active={state.h1}
              disabled={formatDisabled}
              onClick={() => {
                if (editor !== null) {
                  editor.chain().focus().toggleHeading({ level: 1 }).run();
                }
              }}
            >
              <span className="jb-rt-tool-btn__txt">H1</span>
            </ToolbarBtn>
            <ToolbarBtn
              title="二级标题 (H2)"
              active={state.h2}
              disabled={formatDisabled}
              onClick={() => {
                if (editor !== null) {
                  editor.chain().focus().toggleHeading({ level: 2 }).run();
                }
              }}
            >
              <span className="jb-rt-tool-btn__txt">H2</span>
            </ToolbarBtn>
            <ToolbarBtn
              title="三级标题 (H3)"
              active={state.h3}
              disabled={formatDisabled}
              onClick={() => {
                if (editor !== null) {
                  editor.chain().focus().toggleHeading({ level: 3 }).run();
                }
              }}
            >
              <span className="jb-rt-tool-btn__txt">H3</span>
            </ToolbarBtn>
          </div>
        )}

        <div className="jb-rt-toolbar__group">
          <ToolbarBtn
            title="加粗"
            active={state.bold}
            disabled={formatDisabled}
            onClick={() => {
              if (editor !== null) {
                editor.chain().focus().toggleBold().run();
              }
            }}
          >
            <antdIcons.BoldOutlined />
          </ToolbarBtn>
          <ToolbarBtn
            title="斜体"
            active={state.italic}
            disabled={formatDisabled}
            onClick={() => {
              if (editor !== null) {
                editor.chain().focus().toggleItalic().run();
              }
            }}
          >
            <antdIcons.ItalicOutlined />
          </ToolbarBtn>
          {!isCompact && (
            <ToolbarBtn
              title="删除线"
              active={state.strike}
              disabled={formatDisabled}
              onClick={() => {
                if (editor !== null) {
                  editor.chain().focus().toggleStrike().run();
                }
              }}
            >
              <antdIcons.StrikethroughOutlined />
            </ToolbarBtn>
          )}
          <ToolbarBtn
            title="行内代码"
            active={state.code}
            disabled={formatDisabled}
            onClick={() => {
              if (editor !== null) {
                editor.chain().focus().toggleCode().run();
              }
            }}
          >
            <antdIcons.CodeOutlined />
          </ToolbarBtn>
        </div>

        <div className="jb-rt-toolbar__group">
          <ToolbarBtn
            title="无序列表"
            active={state.bulletList}
            disabled={formatDisabled}
            onClick={() => {
              if (editor !== null) {
                editor.chain().focus().toggleBulletList().run();
              }
            }}
          >
            <antdIcons.UnorderedListOutlined />
          </ToolbarBtn>
          {!isCompact && (
            <ToolbarBtn
              title="有序列表"
              active={state.orderedList}
              disabled={formatDisabled}
              onClick={() => {
                if (editor !== null) {
                  editor.chain().focus().toggleOrderedList().run();
                }
              }}
            >
              <antdIcons.OrderedListOutlined />
            </ToolbarBtn>
          )}
          {!isCompact && (
            <ToolbarBtn
              title="引用块"
              active={state.blockquote}
              disabled={formatDisabled}
              onClick={() => {
                if (editor !== null) {
                  editor.chain().focus().toggleBlockquote().run();
                }
              }}
            >
              <antdIcons.MenuUnfoldOutlined />
            </ToolbarBtn>
          )}
          <ToolbarBtn
            title="代码块"
            active={state.codeBlock}
            disabled={formatDisabled}
            onClick={() => {
              if (editor !== null) {
                editor.chain().focus().toggleCodeBlock().run();
              }
            }}
          >
            <antdIcons.FileTextOutlined />
          </ToolbarBtn>
          {!isCompact && (
            <ToolbarBtn
              title="分割线"
              disabled={formatDisabled}
              onClick={() => {
                if (editor !== null) {
                  editor.chain().focus().setHorizontalRule().run();
                }
              }}
            >
              <antdIcons.LineOutlined />
            </ToolbarBtn>
          )}
        </div>

        <div className="jb-rt-toolbar__group">
          <antd.Popover
            open={linkOpen}
            onOpenChange={handleOpenLinkPopover}
            trigger="click"
            title="插入或编辑超链接"
            content={
              <div className="jb-rt-link-pop">
                <antd.Input
                  size="small"
                  value={linkUrlDraft}
                  placeholder="https://..."
                  onChange={(ev) => setLinkUrlDraft(ev.target.value)}
                  onPressEnter={handleApplyLink}
                />
                <div className="jb-rt-link-pop__actions">
                  {state.link && (
                    <antd.Button
                      size="small"
                      danger
                      onClick={() => {
                        if (editor !== null) {
                          editor.chain().focus().unsetLink().run();
                        }
                        setLinkOpen(false);
                      }}
                    >
                      移除
                    </antd.Button>
                  )}
                  <antd.Button size="small" type="primary" onClick={handleApplyLink}>
                    确定
                  </antd.Button>
                </div>
              </div>
            }
          >
            <span>
              <ToolbarBtn title="插入链接" active={state.link} disabled={formatDisabled} onClick={() => undefined}>
                <antdIcons.LinkOutlined />
              </ToolbarBtn>
            </span>
          </antd.Popover>

          <ToolbarBtn
            title="上传图片（支持粘贴或拖拽）"
            disabled={uploadDisabled}
            onClick={() => {
              if (imageInputRef.current !== null) {
                imageInputRef.current.click();
              }
            }}
          >
            <antdIcons.PictureOutlined />
          </ToolbarBtn>

          <ToolbarBtn
            title="挂载文件附件（支持拖拽上传）"
            disabled={uploadDisabled}
            onClick={() => {
              if (fileInputRef.current !== null) {
                fileInputRef.current.click();
              }
            }}
          >
            <antdIcons.PaperClipOutlined />
          </ToolbarBtn>
        </div>

        <div className="jb-rt-toolbar__group">
          <ToolbarBtn
            title="撤销"
            disabled={formatDisabled || !state.canUndo}
            onClick={() => {
              if (editor !== null) {
                editor.chain().focus().undo().run();
              }
            }}
          >
            <antdIcons.UndoOutlined />
          </ToolbarBtn>
          <ToolbarBtn
            title="重做"
            disabled={formatDisabled || !state.canRedo}
            onClick={() => {
              if (editor !== null) {
                editor.chain().focus().redo().run();
              }
            }}
          >
            <antdIcons.RedoOutlined />
          </ToolbarBtn>
        </div>
      </div>

      <div className="jb-rt-toolbar__right">
        {props.uploading === true && (
          <span className="jb-rt-toolbar__uploading">
            <antd.Spin size="small" />
            <span>上传中…</span>
          </span>
        )}
        <antd.Tooltip title={modeTitle}>
          <button
            type="button"
            className="jb-rt-mode-btn"
            data-active={isSourceMode}
            disabled={props.disabled === true}
            onClick={props.onToggleMode}
          >
            {modeIcon}
            <span>{modeLabel}</span>
          </button>
        </antd.Tooltip>
      </div>
    </div>
  );
}
